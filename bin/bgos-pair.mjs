#!/usr/bin/env node
/**
 * bgos-pair: pair a Claude Code session to HOAI with a one time code.
 *
 * Runs on the host, shown by the HOAI app (Add agent, Claude Code):
 *
 *   npx --yes --package github:BrandGrowthOS/bgos-claude-plugin bgos-pair BGOS-XXXX-XX
 *
 * or, after the plugin is installed from the marketplace, as the slash command
 * /hoai:pair BGOS-XXXX-XX, or via the always-on installer: bgos-agent pair CODE.
 *
 * The code can also arrive with no command line at all: in HOAI_CODE (what the
 * one click install from the HOAI site sets), or on standard input with
 * --code-stdin (what `hoai setup` and the bootstraps use to pass on a code they
 * read from HOAI_CODE). A code argument wins over HOAI_CODE, with one line that
 * says so. HOAI_CODE is taken out of this process's environment before anything
 * runs, so no child of a pairing inherits it (lib/pair-code-env.mjs).
 *
 * Flow (no raw account API key involved):
 *   1. POST <apiBase>/integrations/pair-exchange
 *      { code, deviceLabel, integration:"claude-code",
 *        agentCatalog:[{ agent_route:"claude", name:"Claude Code" }] }
 *      -> app-first (BGOS- code) returns { pairing_token, pairing_id, user_id }
 *   2. POST <apiBase>/integrations/pairings/<id>/agent-catalog  (X-BGOS-Pairing)
 *      { agents:[{ agent_route:"claude", name:"Claude Code" }] }  // fires pair_ready
 *   3. POST <apiBase>/integrations/pairings/<id>/assistants  (X-BGOS-Pairing)
 *      binds the single Claude agent (self bind; one agent, nothing to pick)
 *   4. poll GET <apiBase>/integrations/me until the bound assistant appears,
 *      then resolve WHICH assistant this session is (never guessed: an
 *      explicit --assistant-id must match what bound (an inherited
 *      BGOS_ASSISTANT_ID is ignored, board row 05893eed E), and
 *      several bound agents with no explicit choice is an error, not a pick)
 *   5. write ~/.bgos-agent/credentials-<assistantId>.json (dir 0700, file
 *      0600; BGOS_CREDENTIALS_PATH overrides; legacy credentials.json only
 *      when no assistant is bound yet) with
 *      { backendUrl, pairingToken, pairingId, userId, assistantId, pairedAt },
 *      dedupe the legacy single-slot file (a junk or stale same-agent
 *      credentials.json is deleted, another agent's live pairing is left
 *      alone), then verify the written file actually resolves for that
 *      assistant
 *
 * server.ts reads that file, sends X-BGOS-Pairing, and the session is live.
 *
 * Self-contained plain JavaScript: node >= 18 builtins only, no imports from
 * the TS plugin sources. The three local imports are all plain JS that obey the
 * same rule, so this file still runs under bare node: bin/bgos-install-method.mjs,
 * lib/claude-preseed.mjs and bin/hoai-core.mjs (imported for installHoaiCli;
 * its main() sits behind an isRunAsMain guard, so importing it runs nothing).
 * Import-safe: every helper is exported and main() only runs when the file is
 * executed directly, so tests can import the pure pieces.
 *
 * The pairing token is a device credential. It is never printed, logged, or
 * echoed; only the file path and non-secret status lines are shown.
 */

import { execFile } from 'node:child_process'
import { mkdir, writeFile, chmod, rm } from 'node:fs/promises'
import * as nodeFs from 'node:fs'
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join, dirname, resolve as resolvePath, win32 as win32Path } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

import {
  claudeConfigDir,
  detectInstallMethod,
  isEphemeralExecutionRoot,
} from './bgos-install-method.mjs'
import { installHoaiCli } from './hoai-core.mjs'
import { preseedClaudeTrust } from '../lib/claude-preseed.mjs'
import { cleanIdentityName, identityFilePath, identityFromMe, writeAgentIdentity } from '../lib/agent-identity.mjs'
import { agentStateDir } from '../lib/agent-inventory.mjs'
import {
  provisionSigningIdentity,
  readHostRecord,
  readPendingIdentities,
  removeLeftoverKeyFiles,
  takePendingIdentities,
  VAULT_HOST_FILE_NAME,
  VAULT_PENDING_FILE_NAME,
  vaultHostDir,
  vaultSecurityWithin,
  writePendingIdentities,
} from '../lib/vault-host.mjs'
import { setupLockPath, withSetupLock } from '../lib/vault-host-auto.mjs'
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto'
import { refreshInstalledPlugin, refreshReportLines } from '../lib/installed-plugin-refresh.mjs'
import { runClaudeCli } from '../lib/plugin-cli.mjs'
import { childLimit, pause as sleep, timeLimit, wholeMs } from '../lib/whole-ms.mjs'
import {
  BOTH_CODES_NOTE,
  FROM_ENV_NOTE,
  PAIR_CODE_ENV,
  PAIR_CODE_STDIN_FLAG,
  readFirstLine,
  takePairCodeFromEnv,
} from '../lib/pair-code-env.mjs'

export const DEFAULT_API_BASE = 'https://api.brandgrowthos.ai/api/v1'
export const CLAUDE_INTEGRATION = 'claude-code'
export const CLAUDE_AGENT_ROUTE = 'claude'
export const CLAUDE_AGENT_NAME = 'Claude Code'
/** credentials.json holds the pairing token; owner read/write only. */
export const CREDENTIALS_FILE_MODE = 0o600
export const CREDENTIALS_DIR_MODE = 0o700
export const PAIR_EXIT_CODES = Object.freeze({
  DONE: 0,
  UNEXPECTED_ERROR: 1,
  SERVER_REFUSED: 2,
  PIN_REQUIRED: 3,
  /** Refused before the exchange: pairing was run from $HOME or a filesystem
   *  root, which would have made that whole tree the agent folder. Its own
   *  code, never folded into UNEXPECTED_ERROR, because a caller (the app's
   *  one-click script, `hoai setup`) has to be able to tell "you are standing
   *  in the wrong folder, nothing was spent" apart from "something broke". */
  UNSAFE_FOLDER: 4,
})

// The plugin version, used as daemonVersion so the backend can flag stale bridges.
// Read lazily from package.json so it stays in lockstep without a build step.
export const PLUGIN_VERSION = readPluginVersion()

// ── Small pure helpers ───────────────────────────────────────────────────────

/** Ensure the API base always ends in exactly one /api/v1 (never doubled). */
export function normalizeApiBase(url) {
  let base = String(url ?? '').trim().replace(/\/+$/, '')
  if (!base) return DEFAULT_API_BASE
  if (!/\/api\/v1$/.test(base)) base = `${base}/api/v1`
  return base
}

/**
 * Pull a pair code out of raw input: a bare code, a pasted command that ends in
 * the code, or surrounding whitespace. Codes are uppercase letters, digits, and
 * dashes, 4..64 chars. Returns '' when nothing looks like a code.
 */
export function extractPairCode(raw) {
  const value = String(raw ?? '').trim()
  if (!value) return ''
  const tokens = value.split(/\s+/)
  // A bare, single token is trusted as the code when it is the right shape.
  if (tokens.length === 1) {
    const up = tokens[0].toUpperCase()
    return /^[A-Z0-9-]{4,64}$/.test(up) ? up : ''
  }
  // In a multi word paste (a full command line), only a token with a known
  // pair-code prefix is treated as the code, so trailing English words are
  // never mistaken for one. The code trails the command, and the command name
  // "bgos-pair" also carries the prefix, so take the LAST matching token.
  let found = ''
  for (const token of tokens) {
    const up = token.toUpperCase()
    if (/^(BGOS|OC)-[A-Z0-9]{2,}(-[A-Z0-9]+)+$/.test(up)) found = up
  }
  return found
}

/**
 * @param {readonly string[]} argv
 * @param {{ envCode?: string }} [opts] `envCode`: the text of HOAI_CODE, used as the
 *   code when argv names none. Its text never appears in an error or a note.
 * @returns {{ args: Record<string, any>, errors: string[], notes: string[] }}
 *   `args.codeSource` says where the code came from: 'argument', 'env',
 *   'stdin' (--code-stdin, read later by main) or '' (none).
 */
export function parsePairArgs(argv, { envCode = '' } = {}) {
  const args = {
    code: '',
    apiBase: DEFAULT_API_BASE,
    assistantId: '',
    help: false,
    allowUnpinned: false,
    noInstallCli: false,
    noPluginUpdate: false,
    allowHome: false,
    codeStdin: false,
    codeSource: '',
  }
  const errors = []
  const notes = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      args.help = true
    } else if (arg === PAIR_CODE_STDIN_FLAG) {
      // A parent that holds the code (hoai setup, the bootstraps) writes it to
      // standard input, so it is on no command line and in no environment.
      args.codeStdin = true
    } else if (arg === '--backend' || arg === '--api-base') {
      const value = argv[++i]
      if (!value) errors.push(`${arg} needs a value`)
      else args.apiBase = normalizeApiBase(value)
    } else if (arg === '--no-install-cli') {
      // For a caller that is NOT the owner at a terminal. The watcher's
      // create-agent job passes it: see the block above installCliOnce.
      args.noInstallCli = true
    } else if (arg === '--no-plugin-update') {
      // Leave an older marketplace install of hoai as it is (see
      // lib/installed-plugin-refresh.mjs). --no-install-cli implies it.
      args.noPluginUpdate = true
    } else if (arg === '--allow-unpinned') {
      // Escape hatch for a flow that sets BGOS_ASSISTANT_ID afterwards. It
      // suppresses the refusal, never the warning: the operator still gets
      // told exactly what the daemon would read.
      args.allowUnpinned = true
    } else if (arg === '--allow-home') {
      // Deliberate override for the folder guard, same contract as
      // --allow-unpinned above: it suppresses the refusal, never the warning,
      // so an operator who means it still reads what they chose.
      args.allowHome = true
    } else if (arg === '--assistant-id') {
      const value = argv[++i]
      if (!value) errors.push(`${arg} needs a value`)
      else args.assistantId = String(value).trim()
    } else if (arg.startsWith('-')) {
      errors.push(`unknown flag: ${arg}`)
    } else if (!args.code) {
      args.code = extractPairCode(arg)
      if (!args.code) errors.push(`that does not look like a pair code: ${arg}`)
    } else {
      errors.push(`unexpected extra argument: ${arg}`)
    }
  }
  const fromEnv = String(envCode ?? '').trim()
  if (args.code) {
    // The argument wins, as it always did. One line says HOAI_CODE was not used.
    args.codeSource = 'argument'
    if (fromEnv) notes.push(BOTH_CODES_NOTE)
  } else if (args.codeStdin) {
    args.codeSource = 'stdin'
  } else if (fromEnv && errors.length === 0) {
    args.code = extractPairCode(fromEnv)
    // Named, never quoted: what HOAI_CODE holds stays out of every message.
    if (args.code) {
      args.codeSource = 'env'
      notes.push(FROM_ENV_NOTE)
    } else errors.push(`${PAIR_CODE_ENV} does not hold a pair code`)
  }
  if (!args.help && !args.code && !args.codeStdin && errors.length === 0) {
    errors.push('missing pair code')
  }
  return { args, errors, notes }
}

/** The single catalog entry for a Claude Code session. */
export function claudeCatalogEntry() {
  return { agent_route: CLAUDE_AGENT_ROUTE, name: CLAUDE_AGENT_NAME }
}

/**
 * POST /integrations/pair-exchange body.
 *
 * `intendedAssistantId` is the identity the operator pinned (--assistant-id /
 * BGOS_ASSISTANT_ID, via resolveRequestedAssistantId). When it is a positive
 * integer id the body carries `intended_assistant_id` (number, snake_case:
 * part of the cross-repo exchange contract, pinned identically in the
 * backend's PairExchangeDto). The backend's mint-time overlap guard then
 * scopes its overlap unit to the pairing serving THAT assistant, instead of
 * the agent catalog, whose entry is identical across every Claude daemon and
 * therefore made every multi-agent account look like a conflict (the
 * 2026-08-04 fleet-wide pairing freeze). Omitted when nothing was pinned:
 * older backends ignore unknown fields such as the optional public key.
 *
 * @param {{
 *   code: string,
 *   deviceLabel: string,
 *   version?: string,
 *   intendedAssistantId?: string | number | null,
 *   signingPublicKey?: string,
 * }} input
 */
export function buildExchangeBody({ code, deviceLabel, version, intendedAssistantId, signingPublicKey }) {
  /** @type {{
   *   code: string,
   *   deviceLabel: string,
   *   integration: string,
   *   agentCatalog: Array<{ agent_route: string, name: string }>,
   *   daemonVersion: string,
   *   intended_assistant_id?: number,
   *   signing_public_key?: string,
   * }} */
  const body = {
    code,
    deviceLabel,
    integration: CLAUDE_INTEGRATION,
    agentCatalog: [claudeCatalogEntry()],
    daemonVersion: version ?? PLUGIN_VERSION,
  }
  const pinned = Number(String(intendedAssistantId ?? '').trim())
  if (Number.isInteger(pinned) && pinned > 0 && /^\d+$/.test(String(intendedAssistantId).trim())) {
    body.intended_assistant_id = pinned
  }
  // The PUBLIC half of this computer's identity for the agent (see
  // agentIdentityForPairing). An older backend strips the unknown field.
  if (typeof signingPublicKey === 'string' && signingPublicKey) body.signing_public_key = signingPublicKey
  return body
}

/**
 * THE AGENT'S SIGNING IDENTITY, MADE AT PAIRING. Connected apps
 * (and every route that wants a signed agent) refuse an agent with no Ed25519
 * identity the server knows, and a freshly paired agent used to have none.
 *
 * The identity is made HERE, on this computer, and never leaves it:
 *   1. before the exchange, when the agent is pinned (--assistant-id): the
 *      identity an earlier pairing offered and never got an answer for, else
 *      the one already in this agent's vault host file, so pairing again
 *      keeps the key the owner may have pinned; otherwise a new Ed25519 key,
 *      held in memory only;
 *   2. the exchange carries its PUBLIC half (signing_public_key), so the
 *      server records it with the one time code that makes this pairing;
 *   3. once the agent is known, installAgentIdentity writes the private half
 *      into an owner only file beside the agent's vault host file
 *      (lib/vault-host.mjs, ACL checked on Windows) and only then asks the
 *      server, with this pairing's own token, to install exactly that public
 *      key for the agent. Only a confirmed install replaces an existing
 *      identity. With no prior key, an uncertain answer can still leave
 *      this computer able to sign (see installAgentIdentity).
 * The private key is never printed, logged, sent or put in an environment
 * variable. Nothing here is ever fatal to pairing.
 *
 * @param {{ home: string, requestedId: unknown, security?: import('../lib/vault-host.mjs').VaultSecurity,
 *   makeKey?: () => any }} input
 * @returns {Promise<{ secret: string, identityPublic: string }>}
 */
export async function agentIdentityForPairing({ home, requestedId, security, makeKey = () => generateKeyPairSync('ed25519') }) {
  const id = validAssistantIdText(requestedId)
  if (id) {
    const dir = vaultHostDir(agentStateDir(home, id))
    // A file that cannot be used here makes a new identity, and
    // installAgentIdentity decides what may be replaced by it.
    const waiting = await readPendingIdentities(dir, id, undefined, security).catch(() => [])
    const record = await readHostRecord(dir, undefined, security).catch(() => null)
    const stored = record && String(record.assistantId) === id
      ? [{ secret: record.signingSecret, identityPublic: record.identityPublic }]
      : []
    const usable = [...waiting, ...stored].find(identityHalvesMatch)
    if (usable) return usable
  }
  const pair = makeKey()
  return {
    secret: pair.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
    identityPublic: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
  }
}

const validAssistantIdText = (value) => {
  const text = String(value ?? '').trim()
  return /^[1-9]\d*$/.test(text) ? text : null
}

/** How often one step is tried: a key file check that could not run, an install with no clear answer. */
const IDENTITY_TRIES = 3
/** The pause after the first of those tries; the second waits twice as long. */
const IDENTITY_PAUSE_MS = 300
const REQUEST_MS = 10_000

/**
 * How long each part of a pairing may take. The Helper stops a pairing after
 * 180 s and calls it failed (lib/watcher-core.mjs PAIR_TIMEOUT_MS), so every
 * step has a limit and the whole stays inside TOTAL_MS. A late exchange is the
 * one that does harm (the code is spent and the agent's old token is dead), so
 * it gets the longest, and the waits after it give way. At worst, in seconds:
 *
 *   one exchange    85 + catalog 10 + bind 10 + polls 34 + install 31 = 170
 *   two exchanges   39 + own pairing 20 + 30 + 10 + 10 + 30 + 31      = 170
 *   slow Windows    15 + 74 + 10 + 10 + 30 + 31                       = 170
 *
 * The 15 s are the access list checks before the exchange. Those of the key
 * step run in what is left, like its wait for the lock (keyLockWaitMs). On
 * Windows the command that protects the credentials file has what is left too;
 * with nothing left it still gets ACL_MIN_MS, which comes out of the 10 s
 * between TOTAL_MS and the Helper's limit (aclLimitMs).
 */
export const PAIR_LIMITS = Object.freeze({
  /** Windows access list checks before the exchange; with none in time, pairing offers a new key. */
  KEY_READ_MS: 15_000,
  /** The exchange spends the one time code. */
  EXCHANGE_MS: 85_000,
  /** A second exchange is tried only when it can have this much (mayExchangeAgain). */
  EXCHANGE_MIN_MS: 30_000,
  /** Every other request. */
  REQUEST_MS,
  /** Waiting for the agent to be bound, all polls together, and what stays of it after a slow exchange. */
  BIND_WAIT_MS: 60_000,
  BIND_WAIT_MIN_MS: 30_000,
  /** Longer than a lock lasts that a dead run left behind (lib/vault-host-auto.mjs), so pairing takes that one over. */
  KEY_LOCK_WAIT_MS: 65_000,
  /** Every try of the install, and the pauses between them. */
  INSTALL_MS: IDENTITY_TRIES * REQUEST_MS + IDENTITY_PAUSE_MS * (IDENTITY_TRIES * (IDENTITY_TRIES - 1)) / 2,
  TOTAL_MS: 170_000,
  /** One icacls run on the credentials file, and what it gets when the pairing has no time left. */
  ACL_MS: 15_000,
  ACL_MIN_MS: 5_000,
})

/** What has to fit after an exchange: the catalog, the bind, the shortest wait for the agent and the install. */
const AFTER_EXCHANGE_MS = 2 * REQUEST_MS + PAIR_LIMITS.BIND_WAIT_MIN_MS + PAIR_LIMITS.INSTALL_MS

// Each takes how long the pairing has run, which holds a part of a millisecond, and gives whole ones (lib/whole-ms.mjs).
// The floors are for a computer that slept in between.

/** The limit of an exchange that starts now. @param {number} elapsedMs */
export const exchangeLimitMs = (elapsedMs) => wholeMs(
  Math.max(PAIR_LIMITS.EXCHANGE_MIN_MS, Math.min(PAIR_LIMITS.EXCHANGE_MS, PAIR_LIMITS.TOTAL_MS - AFTER_EXCHANGE_MS - elapsedMs)))

/** Is there time to replace this computer's own pairing (two requests) and exchange the code again? @param {number} elapsedMs */
export const mayExchangeAgain = (elapsedMs) =>
  elapsedMs + 2 * REQUEST_MS + PAIR_LIMITS.EXCHANGE_MIN_MS + AFTER_EXCHANGE_MS <= PAIR_LIMITS.TOTAL_MS

/** How long to wait for the agent to be bound. @param {number} elapsedMs */
export const bindWaitMs = (elapsedMs) => wholeMs(
  Math.max(PAIR_LIMITS.BIND_WAIT_MIN_MS, Math.min(PAIR_LIMITS.BIND_WAIT_MS, PAIR_LIMITS.TOTAL_MS - PAIR_LIMITS.INSTALL_MS - elapsedMs)))

/** How long the command that protects the credentials file on Windows may take. @param {number} elapsedMs */
export const aclLimitMs = (elapsedMs) => wholeMs(
  Math.max(PAIR_LIMITS.ACL_MIN_MS, Math.min(PAIR_LIMITS.ACL_MS, PAIR_LIMITS.TOTAL_MS - PAIR_LIMITS.INSTALL_MS - elapsedMs)))

/** How long the key step may wait for its lock when the pairing has run for `elapsedMs`. @param {number} elapsedMs */
export const keyLockWaitMs = (elapsedMs) => wholeMs(
  Math.min(PAIR_LIMITS.KEY_LOCK_WAIT_MS, PAIR_LIMITS.TOTAL_MS - PAIR_LIMITS.INSTALL_MS - elapsedMs))

/**
 * A message of the server for the person's terminal, or null when it is not
 * one plain line of at most `max` characters. Invisible and direction
 * characters are dropped: they can make a line read as another one. A control
 * character or a line separator is no plain line.
 * @param {unknown} text
 * @param {number} [max]
 */
function plainServerText(text, max = 300) {
  if (typeof text !== 'string') return null
  const seen = text.replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '')
  return seen.trim() && seen.length <= max && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(seen) ? seen : null
}

/** The server's words for "the agent holds a key, and not the one you offered" (SIGNING_KEY_REFUSALS.agentHasKey). */
const AGENT_HAS_ANOTHER_KEY = /already has a signing key/i

const holdsIdentity = (record, identity) =>
  record?.identityPublic === identity.identityPublic && record?.signingSecret === identity.secret

/** Where the agent's keys live and how they are read: the disk and the access check the vault module uses. */
const keyStore = (dir, fs, security) => ({ dir, fs, security, win32: (security?.platform ?? process.platform) === 'win32' })

/** A link, or something that is no folder, where `path` should be one of our own; null when neither. */
function shapeProblem(path, kind, { fs }) {
  let st
  try { st = fs.lstatSync(path) } catch { return null }
  if (st.isSymbolicLink()) return `${path} is a link, not a ${kind} of its own`
  return kind === 'folder' && !st.isDirectory() ? `${path} is not a folder` : null
}

/**
 * What is wrong with the agent's key file or its folder, for the line pairing
 * prints: the path, then what is wrong with it. Read from the vault module's
 * error code and the path itself (lstat), never from the file's content.
 */
function keyProblem(store, error) {
  const { dir, fs, win32 } = store
  const file = join(dir, VAULT_HOST_FILE_NAME)
  for (const [path, kind] of [[dir, 'folder'], [file, 'file'], [join(dir, VAULT_PENDING_FILE_NAME), 'file']]) {
    const shape = shapeProblem(path, kind, store)
    if (shape) return shape
    if (win32) continue
    try { if ((fs.lstatSync(path).mode & 0o077) !== 0) return `${path} can be read by other users` } catch {}
  }
  const code = error?.code
  if (code === 'VAULT_HOST_KEY_EXPOSED') return `this computer could not confirm that ${file} is private to this account`
  if (code === 'VAULT_HOST_KEY_INVALID') return /another agent/.test(String(error.message)) ? `${file} holds another agent's key` : `${file} is damaged`
  if (code === 'VAULT_HOST_KEY_UNAVAILABLE') return `something at ${file} cannot be read as a key file`
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return `${dir} does not take writes`
  return typeof code === 'string' && /^E[A-Z0-9]+$/.test(code) ? `${dir} could not be written (${code})` : `${file} could not be written`
}

/** Why the set up lock was not to be had. */
function lockProblem(store) {
  const folder = dirname(store.dir)
  const shape = shapeProblem(folder, 'folder', store) ?? shapeProblem(setupLockPath(store.dir), 'file', store)
  if (shape) return shape
  try { store.fs.accessSync(folder, store.fs.constants.W_OK) } catch { return `${folder} does not take writes` }
  return 'another set up of this agent is using them'
}

/** Store the identity in the agent's vault host file and read it back; null when the file now holds it, else the problem. */
async function storeAgentIdentity(store, id, identity, pauseMs) {
  const { dir, fs, security } = store
  let problem = null
  for (let attempt = 1; attempt <= IDENTITY_TRIES; attempt++) {
    try {
      await provisionSigningIdentity(dir, id, identity.secret, fs, security)
      if (holdsIdentity(await readHostRecord(dir, fs, security), identity)) return null
      problem = `${join(dir, VAULT_HOST_FILE_NAME)} was changed by another program while the key was written`
    } catch (error) {
      problem = keyProblem(store, error)
    }
    if (attempt < IDENTITY_TRIES) await sleep(pauseMs * attempt)
  }
  return problem
}

/** True when the private half really is the public half's key, checked before anything is sent. */
function identityHalvesMatch(identity) {
  try {
    const key = createPrivateKey({ key: Buffer.from(identity.secret, 'base64url'), format: 'der', type: 'pkcs8' })
    if (key.asymmetricKeyType !== 'ed25519') return false
    return createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64url') === identity.identityPublic
  } catch {
    return false
  }
}

/**
 * An answer that does not say whether the key was installed: a busy or failing
 * server, or a body that is not JSON (a gateway's or a sign in page, an answer
 * cut off after its status). A 404 is an older server whatever its body says.
 */
const saysNothing = ({ status, body }) =>
  status >= 500 || [408, 425, 429].includes(status) || (body === null && status !== 404)

/**
 * Ask the server to install the key this pairing presented. 'unclear' is no
 * answer at all or one that says nothing (saysNothing). The server answers the
 * same key again with installed, so an unclear answer is asked again.
 *
 * `doubt` is true once the server may already hold this key: it waited here
 * from an earlier pairing, or an answer in this run was unclear. From then on
 * a 404, a 403 or most 409s prove nothing (an older server image, a pairing
 * that serves several agents: both are answered before the keys are compared),
 * and only "this agent already has another key" settles it.
 */
async function askInstall({ id, identity, apiBase, pairingId, pairingToken, fetchImpl, timeoutMs, pauseMs, doubt }) {
  for (let attempt = 1; ; attempt++) {
    let answer = null
    try {
      answer = await postJson(
        `${apiBase}/integrations/pairings/${encodeURIComponent(String(pairingId))}/signing-key`,
        { assistant_id: Number(id), signing_public_key: identity.identityPublic },
        { 'X-BGOS-Pairing': pairingToken },
        fetchImpl,
        timeoutMs,
      )
    } catch {}
    if (answer?.ok && answer.body?.installed === true) return { kind: 'installed' }
    const clear = answer !== null && !saysNothing(answer)
    // Printed on the person's terminal, so one plain line or none of it, and only words that are about the key.
    const message = (clear && plainServerText(answer.body?.message)) || (answer ? `HTTP ${answer.status}` : undefined)
    if (!clear) doubt = true
    else if (!doubt || (answer.status === 409 && AGENT_HAS_ANOTHER_KEY.test(message))) {
      return answer.status === 404 ? { kind: 'not_offered' } : { kind: 'refused', message }
    }
    if (attempt === IDENTITY_TRIES) return { kind: 'unclear', message }
    await sleep(pauseMs * attempt)
  }
}

/**
 * Step 3 of agentIdentityForPairing. Returns what happened, as one of:
 *   'installed'     the server and this computer hold the same key;
 *   'not_offered'   an older server without the route;
 *   'refused'       with the server's sentence;
 *   'unreachable'   no clear answer, so the key may or may not be installed;
 *   'store_failed'  this computer could not store the key (`installed: true`
 *                   when the server had already installed it);
 *   'unreadable'    the agent's key file is there and could not be used;
 *   'busy'          the lock was not to be had: another set up of this agent's
 *                   keys holds it, or the agent's folder takes no files.
 * `kept: true` means this computer still holds the identity it had before,
 * `waiting: true` that a key from an earlier pairing still waits for an answer,
 * and `problem` names the file or folder in the way and what is wrong with it.
 * `aside` beside any of them names a file of waiting keys that could not be
 * used and was moved out of the way (asideLine).
 *
 * The agent's vault host file may hold the key the server trusts and the owner
 * pinned, so a pairing alone never replaces it:
 *   - it is all done under the vault's own set up lock, so the daemon's zero
 *     setup or a second pairing never writes between the read and the store;
 *   - a file that is there and cannot be read (on Windows a slow PowerShell is
 *     enough) is not a missing one: after a few tries nothing is asked or
 *     written;
 *   - the new key waits in a file beside the record (readPendingIdentities)
 *     before the server is asked, and the record changes only after the server
 *     installed it. A 404 or a refusal drops the new key and leaves the
 *     record, its registration and its pin exactly as they were;
 *   - with no clear answer the new key stays waiting, and the next pairing with
 *     --assistant-id offers it again. It is dropped only when the server says
 *     the agent holds another key (askInstall, `doubt`). An agent with no
 *     earlier identity uses it at once: there is nothing to lose.
 *
 * @param {{ home: string, assistantId: unknown, identity: { secret: string, identityPublic: string },
 *   apiBase: string, pairingId: unknown, pairingToken: string, fetchImpl?: typeof fetch,
 *   fs?: typeof import('node:fs'), security?: import('../lib/vault-host.mjs').VaultSecurity,
 *   pauseMs?: number, timeoutMs?: number,
 *   lock?: { staleMs?: number, waitMs?: number, beatMs?: number },
 *   onAsk?: () => void }} input `fs` is another disk, for a test only. `onAsk` is called right before the server is asked.
 * @returns {Promise<{ kind: string, kept?: boolean, installed?: boolean, waiting?: boolean, message?: string, problem?: string,
 *   aside?: { from: string, to: string, problem: string, open?: boolean } }>}
 */
export async function installAgentIdentity({
  home, assistantId, identity, fs = nodeFs, security, pauseMs = IDENTITY_PAUSE_MS, lock, fetchImpl = fetch, onAsk = () => {}, ...server
}) {
  const id = validAssistantIdText(assistantId)
  if (!id || !identityHalvesMatch(identity)) return { kind: 'store_failed' }
  const dir = vaultHostDir(agentStateDir(home, id))
  const disk = keyStore(dir, fs, security)
  let aside
  // False while a file of waiting keys stands there that could not be read: it is not written over or removed.
  let mayWrite = false
  const waitOn = async (identities) => { if (mayWrite) await writePendingIdentities(dir, id, identities, fs, security) }

  const work = async () => {
    let existing
    for (let attempt = 1; ; attempt++) {
      try {
        existing = await readHostRecord(dir, fs, security)
        break
      } catch (error) {
        // A damaged file stays damaged; a check that could not run may work next time.
        if (error?.code !== 'VAULT_HOST_KEY_EXPOSED' || attempt === IDENTITY_TRIES) {
          return { kind: 'unreadable', problem: keyProblem(disk, error) }
        }
        await sleep(pauseMs * attempt)
      }
    }
    if (existing && String(existing.assistantId) !== id) {
      return { kind: 'unreadable', problem: `${join(dir, VAULT_HOST_FILE_NAME)} holds another agent's key` }
    }
    const kept = Boolean(existing?.signingSecret || existing?.identityPublic)
    const stored = holdsIdentity(existing, identity)

    let others = []
    let doubt = false
    try {
      const pending = await takePendingIdentities(dir, id, fs, security)
      aside = pending.aside
      mayWrite = true
      others = pending.identities.filter((i) => i.identityPublic !== identity.identityPublic)
      doubt = others.length < pending.identities.length
      if (!stored) await waitOn([...others, identity])
    } catch (error) {
      if (!stored) return { kind: 'store_failed', kept, problem: keyProblem(disk, error) }
    }
    const store = () => storeAgentIdentity(disk, id, identity, pauseMs)
    onAsk()
    const answer = await askInstall({ ...server, id, identity, fetchImpl, pauseMs, doubt })
    if (answer.kind === 'installed') {
      const problem = stored ? null : await store()
      if (problem) return { kind: 'store_failed', installed: true, problem }
      await waitOn([]).catch(() => {})
      return { kind: 'installed' }
    }
    if (answer.kind === 'unclear') {
      if (!kept && (await store()) === null) await waitOn(others).catch(() => {})
      return { kind: 'unreachable', kept, message: answer.message }
    }
    if (!stored) await waitOn(others).catch(() => {})
    return { ...answer, kept, waiting: others.length > 0 }
  }

  let result
  try {
    result = (await withSetupLock(dir, fs, work, { waitMs: PAIR_LIMITS.KEY_LOCK_WAIT_MS, ...lock })) ??
      { kind: 'busy', problem: lockProblem(disk) }
  } catch (error) {
    result = { kind: 'store_failed', problem: keyProblem(disk, error) }
  }
  return aside ? { ...result, aside } : result
}

/**
 * The line for a file of waiting keys that could not be used. It may hold the
 * only copy of a key HOAI installed, so it is kept, and named. The Helper
 * finds this line by its words (lib/watcher-core.mjs movedAsideNote).
 * @param {{ from: string, to: string, problem: string, open?: boolean }} aside
 * @param {string} assistantId
 */
export const asideLine = ({ from, to, problem, open }, assistantId) =>
  `note: ${from} ${problem}, so pairing did not use the keys in it and moved it to ${to}. ` +
  (open ? 'This computer could not make the moved file private, so other users may still read it. ' : '') +
  `If connected apps refuse agent ${assistantId}, ${OWNER_CHANGES_KEY}.`

/**
 * What helps an agent left without a working key. Not a pair again: once the
 * server holds a key for the agent a pair again is refused (agentHasKey), and
 * a plain code pinned to an existing agent installs no key (notNamedByCode).
 * The one exception is a key on this computer that the server may hold already
 * (agentIdentityLine). A key HOAI mints for the owner is shown once and has to
 * be stored here.
 */
const OWNER_CHANGES_KEY = 'ask the owner to change this agent\'s key in HOAI'

/**
 * The one line pairing prints for installAgentIdentity's result. Never a key.
 * What happened, the file or folder in the way when there is one, then the
 * advice, once: some of the server's own refusals already give it.
 *
 * A kept key the server refused is never followed by pair again advice.
 * Offering the kept key again installs only when the server already holds that
 * same key, so nothing needed doing;
 * after an owner rotation it is refused again (agentHasKey), and on a plain
 * code it is refused with notNamedByCode. Only the owner's key change helps.
 * Pairing again is named only where this computer holds a key the server may
 * have installed (no clear answer, installed but not stored here, or a key
 * still waiting from an earlier pairing): the server answers that same key
 * again with installed, whatever the code, so offering it again settles it. If
 * the server never got that key, only a code the owner made for this agent can
 * still install it, so that is the code the line asks for.
 *
 * @param {{ kind?: string, kept?: boolean, installed?: boolean, waiting?: boolean, message?: string, problem?: string } | null | undefined} result
 * @param {string} [assistantId]
 */
export function agentIdentityLine(result, assistantId = '<id>') {
  const keepNewKey = `store it here with \`hoai vault-host --assistant ${assistantId} --new-signing-key\``
  const owner = `${OWNER_CHANGES_KEY} (if HOAI shows a new key, ${keepNewKey})`
  const pairAgain = `pair again with --assistant-id ${assistantId} and a code the owner made for this agent in HOAI`
  const again = `${pairAgain}, or ${owner}`
  const keeps = 'so this computer keeps the agent\'s current signing key'
  const ifRefused = `If connected apps refuse this agent, ${result?.waiting ? again : owner}.`
  const problem = result?.problem ? ` (${result.problem})` : ''
  switch (result?.kind) {
    case 'installed':
      return 'this agent has its own signing key on this computer, so it can use connected apps.'
    case 'not_offered':
      return result.kept
        ? `note: this HOAI server does not take an agent key at pairing yet, ${keeps}.`
        : 'note: this HOAI server does not take an agent key at pairing yet, so connected apps wait for the vault set up.'
    case 'refused': {
      const advised = String(result.message).toLowerCase().includes(OWNER_CHANGES_KEY.toLowerCase())
      const advice = result.waiting ? (advised ? pairAgain : again) : (advised ? '' : owner)
      const line = result.kept
        ? `note: the server did not install a new signing key (${result.message}), ${keeps}.${advice && ` If connected apps refuse this agent, ${advice}.`}`
        : `note: the server did not install this agent's signing key (${result.message}), so connected apps will refuse this agent${advice && `; ${advice}`}.`
      return advised ? `${line} If HOAI shows a new key, ${keepNewKey}.` : line
    }
    case 'unreachable': {
      const said = result.message ?? 'no answer'
      return result.kept
        ? `note: could not confirm that the server installed a new signing key (${said}), ${keeps}. If connected apps refuse this agent, ${again}.`
        : `note: could not confirm that the server installed this agent's signing key (${said}), so connected apps may refuse this agent. If they do, ${again}.`
    }
    case 'unreadable':
      return `note: this computer could not use the agent's key file${problem}, so pairing left it as it is and installed no new signing key. ${ifRefused}`
    case 'busy':
      return `note: pairing could not start on this agent's keys${problem}, so it left them as they are. ${ifRefused}`
    default:
      if (result?.installed) {
        return `note: the server installed this agent's new signing key but this computer could not store it${problem}, so connected apps will refuse this agent; ${again}.`
      }
      return result?.kept
        ? `note: this computer could not store a new signing key${problem}, ${keeps}. ${ifRefused}`
        : `note: could not store this agent's signing key on this computer${problem}, so connected apps will refuse this agent; ${owner}.`
  }
}

/** POST /integrations/pairings/:id/agent-catalog body (fires pair_ready). */
export function buildCatalogBody() {
  return { agents: [claudeCatalogEntry()] }
}

/**
 * Classify a pair-exchange response. App-first BGOS- codes return a 2xx body
 * carrying pairing_token. Daemon-first OC- codes (tolerated for robustness)
 * return a 200 body with an RFC 8628 status field. Anything else is an error.
 */
export function classifyExchangeResponse(status, body) {
  const b = body && typeof body === 'object' ? body : {}
  if (typeof b.pairing_token === 'string' && b.pairing_token) {
    return {
      kind: 'ok',
      pairingToken: b.pairing_token,
      pairingId: b.pairing_id,
      userId: b.user_id,
    }
  }
  const rfc = typeof b.status === 'string' ? b.status : ''
  if (rfc === 'authorization_pending') return { kind: 'pending' }
  if (rfc === 'slow_down') return { kind: 'slow_down' }
  if (rfc === 'access_denied') return { kind: 'denied' }
  if (rfc === 'expired_token') return { kind: 'expired' }
  // Long enough for the refusal that names every live pairing of the agent (parseLivePairingRefusal).
  const message = plainServerText(String(b.message || b.code || ''), 2_000)
  return { kind: 'error', message: message ?? (status ? `HTTP ${status}` : 'pair exchange failed') }
}

/**
 * An exchange answer after which the code may be used: a gateway that stopped
 * waiting, a server that failed part way, or a success whose body never came
 * or holds no pairing. Any other answer is the server's own and settles it.
 * @param {number} status
 * @param {string} kind what classifyExchangeResponse made of it
 */
const exchangeInDoubt = (status, kind) => kind === 'error' && (status >= 500 || status === 408 || status < 300)

/** Failures that come before a request is sent: no address, no connection, or a certificate that is not accepted. */
const NEVER_SENT = /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EHOSTDOWN|ENETDOWN|EADDRNOTAVAIL|UND_ERR_CONNECT_TIMEOUT|CERT_\w+|ERR_TLS_CERT_\w+|UNABLE_TO_\w+|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT)$/

/** True only when it is certain that the server never got the request. @param {any} error what fetch threw */
function neverSent(error) {
  const cause = error?.cause ?? error
  return NEVER_SENT.test(String(cause?.code ?? '')) || cause?.syscall === 'connect' || cause?.syscall === 'getaddrinfo'
}

/**
 * An exchange with no clear answer may have worked. The server then moved the
 * agent to a pairing whose token never reached this computer, and the old
 * token is dead: the same code does not work again, and a fresh one repairs it
 * at once. After an exchange that did work the same is true of every pairing
 * that ends before its credentials are saved. The first line says so by
 * itself, because the Helper shows only the first error line.
 * @param {string} what one sentence part: what happened
 * @param {string} [next] what to do, when a fresh code alone does not help
 */
const codeUsedLines = (what, next = 'get a fresh code in HOAI and run the same line with the new code.') => [
  `${what}. The code may already be used, and the agent may be offline until it is paired again.`,
  next,
]

/** The unsubstituted plugin userConfig placeholder is not a real assistant id. */
const ASSISTANT_ID_PLACEHOLDER = '${user_config.assistant_id}'

/**
 * The assistant the operator asked for: the --assistant-id flag beats the
 * BGOS_ASSISTANT_ID env var; the unsubstituted placeholder is ignored.
 * Returns '' when nothing was requested.
 * @param {{ argAssistantId?: string, env?: Record<string, string | undefined> }} [opts]
 */
export function resolveRequestedAssistantId({ argAssistantId, env } = {}) {
  const fromArg = String(argAssistantId ?? '').trim()
  if (fromArg) return fromArg
  const fromEnv = String(env?.BGOS_ASSISTANT_ID ?? '').trim()
  if (fromEnv && fromEnv !== ASSISTANT_ID_PLACEHOLDER) return fromEnv
  return ''
}

// ── An agent id inherited from the shell (board row 05893eed, finding E) ─────
//
// KC's ~/.env exports BGOS_ASSISTANT_ID=888 and the one click Connect script
// runs in a login shell, so pairing inherited it while Connect named the agent
// with --assistant-id 1175 (2026-11-12). Every check after the exchange read
// the environment, judged the folder pin for 1175 not live safe because the
// environment named 888, and printed "NOT DONE ... not pinned". Without the
// flag the inherited value travelled as the agent to pair. Pairing therefore
// takes the agent ONLY from --assistant-id: main() removes BGOS_ASSISTANT_ID
// from the environment every later step reads, and says so. Every automated
// caller (the app's Connect script, hoai-bootstrap, the watcher's create-agent
// job) already passes the flag.

/**
 * The BGOS_ASSISTANT_ID this process inherited, trimmed; '' when there is none
 * or it is the unsubstituted plugin placeholder.
 * @param {Record<string, string | undefined> | undefined} env
 */
export function inheritedAssistantId(env) {
  const value = String(env?.BGOS_ASSISTANT_ID ?? '').trim()
  return value && value !== ASSISTANT_ID_PLACEHOLDER ? value : ''
}

/**
 * `env` without BGOS_ASSISTANT_ID (a copy; the input is never changed). The
 * same object back when it has no such key.
 * @param {Record<string, string | undefined>} env
 */
export function withoutInheritedAssistantId(env) {
  if (!env || !Object.prototype.hasOwnProperty.call(env, 'BGOS_ASSISTANT_ID')) return env
  const rest = { ...env }
  delete rest.BGOS_ASSISTANT_ID
  return rest
}

/**
 * What pairing says about an inherited id it ignored. Nothing when there is
 * none, or when it names the same agent as --assistant-id.
 * @param {{ inherited: string, flagId: string }} input
 * @returns {string[]}
 */
export function inheritedAssistantIdLines({ inherited, flagId }) {
  if (!inherited || inherited === flagId) return []
  if (flagId) {
    return [
      `ignored BGOS_ASSISTANT_ID=${inherited} from this shell's environment: --assistant-id ${flagId} names the agent.`,
      `note: a Claude Code session started from this shell would still run as ${inherited}; remove that line from your shell profile (for example ~/.env) if that is not what you want.`,
    ]
  }
  return [
    `ignored BGOS_ASSISTANT_ID=${inherited} from this shell's environment: pairing takes the agent only from --assistant-id.`,
    `to pair as agent ${inherited}, run this again with --assistant-id ${inherited}.`,
  ]
}

// ── Retry after a failed Connect (board row 05893eed, finding C) ─────────────
//
// Connect's first attempt paired the computer (pairing 283) and then failed
// at Verifying. Retry minted a new code and the backend refused it: "Helper
// Test Mac (agent 1175) is already served by live pairing 283 ... retry in ~10
// minutes". Pairing 283 was this computer's own, for the same agent, and its
// token was in credentials-1175.json. The backend lets a pairing revoke itself
// (DELETE /integrations/pairings/:id with its own X-BGOS-Pairing token), and a
// 409 rolls the code's claim back, so the code is still good. Pairing replaces
// its own pairing and exchanges the same code once more, only when every
// pairing the refusal names is the one in this computer's file for that agent
// and backend, and that token still answers for that agent.

/**
 * The live-pairing refusal of the backend's mint-time guard
 * (PairingService.guardOverlappingPairings, pinned identity form):
 *   "Pairing refused: <name> (agent <id>) is already served by live pairing[s]
 *    <id> (<label>)[, ...]. Revoke pairing <id>[, <id>] in BGOS ..."
 * The ids come from the closing "Revoke pairing <ids> in BGOS (...) before
 * pairing this machine." clause, matched at the END of the message: it holds
 * ids only and nothing follows it, so a device label (which comes before it)
 * cannot put an id in. The agent id is read from "(agent <id>) is already
 * served by live pairing[s] <first id> (": the agent's name comes before that
 * and is the owner's own text, so it is a hint, never the authority.
 * replaceOwnLivePairing compares it with --assistant-id when one was passed,
 * and revokes nothing unless this computer's own token for that agent still
 * answers for it (Data's review of bcfd4699, finding 5). null for anything
 * else, including the unpinned "agents on this catalog" form, which names no
 * agent.
 * @param {number} status
 * @param {unknown} body
 * @returns {{ agentId: string, pairingIds: number[] } | null}
 */
export function parseLivePairingRefusal(status, body) {
  if (status !== 409 || !body || typeof body !== 'object') return null
  const raw = /** @type {{ message?: unknown }} */ (body).message
  const message = typeof raw === 'string' ? raw : ''
  const ids = /Revoke pairing (\d+(?:, \d+)*) in BGOS \(or stop that daemon and retry in ~10 minutes\) before pairing this machine\.\s*$/.exec(message)
  if (!ids) return null
  const pairingIds = ids[1].split(/,\s*/).map(Number)
  const agent = new RegExp(`\\(agent (\\d+)\\) is already served by live pairings? ${pairingIds[0]} \\(`).exec(message)
  if (!agent) return null
  return { agentId: agent[1], pairingIds }
}

/**
 * This computer's own pairing for `assistantId` on `apiBase`: its
 * credentials-<id>.json, else the shared credentials.json when it is that
 * same agent's. null when neither holds one.
 * @param {{ home: string, assistantId: string, apiBase: string, read?: (path: string) => string | null }} input
 * @returns {{ path: string, pairingId: number, pairingToken: string } | null}
 */
export function readOwnPairing({ home, assistantId, apiBase, read = readTextOrNull }) {
  const id = String(assistantId ?? '').trim()
  if (!id) return null
  for (const path of [perAssistantCredentialsPath(home, id), credentialsPath(home)]) {
    let creds
    try {
      creds = JSON.parse(String(read(path) ?? ''))
    } catch {
      continue
    }
    if (!creds || typeof creds !== 'object') continue
    if (String(creds.assistantId ?? '').trim() !== id) continue
    const pairingId = Number(creds.pairingId)
    const pairingToken = typeof creds.pairingToken === 'string' ? creds.pairingToken : ''
    if (!Number.isInteger(pairingId) || pairingId <= 0 || !pairingToken) continue
    if (normalizeApiBase(String(creds.backendUrl ?? DEFAULT_API_BASE)) !== apiBase) continue
    return { path, pairingId, pairingToken }
  }
  return null
}

/**
 * This computer's own pairing, when it is the only one a live-pairing refusal
 * names and the refusal is about the agent that was asked for; else null.
 * @param {{ status: number, body: unknown, requestedId: string, home: string, apiBase: string }} input
 * @returns {{ agentId: string, path: string, pairingId: number, pairingToken: string } | null}
 */
function ownPairingInTheWay({ status, body, requestedId, home, apiBase }) {
  const refusal = parseLivePairingRefusal(status, body)
  if (!refusal || (requestedId && requestedId !== refusal.agentId)) return null
  const own = readOwnPairing({ home, assistantId: refusal.agentId, apiBase })
  if (!own || refusal.pairingIds.length === 0 || !refusal.pairingIds.every((id) => id === own.pairingId)) return null
  return { agentId: refusal.agentId, ...own }
}

/**
 * The line of a refused exchange. A refusal over a pairing the agent already
 * has gives the code back, so the same one still works once that pairing is
 * ended; a 409 whose words were lost is most likely this same one. The next
 * step stands before the server's long sentence: the Helper cuts the line
 * (lib/watcher-core.mjs PROGRESS_MAX_MESSAGE).
 * @param {string} message
 * @param {{ pairingId: number } | null} own this computer's own pairing, when the refusal names it
 */
function refusedLine(message, own) {
  const again = 'in HOAI and run the same line again: the same code still works'
  if (own) {
    return `pairing failed: this agent already has pairing ${own.pairingId}, which is this computer's own. ` +
      `To pair it again, end that one ${again}. HOAI said: ${message}`
  }
  return `pairing failed: ${message}` +
    (message === 'HTTP 409' ? `. If this agent has a pairing already, end that one ${again}.` : '')
}

/**
 * After a live-pairing refusal: when the pairing it names is this computer's
 * own for the same agent, revoke it with its own token. Never throws.
 * @param {{ status: number, body: unknown, requestedId: string, home: string, apiBase: string,
 *           fetchImpl: typeof fetch, timeoutMs?: number }} input
 * @returns {Promise<{ replaced: true, pairingId: number, agentId: string, path: string } | { replaced: false }>}
 */
export async function replaceOwnLivePairing({ status, body, requestedId, home, apiBase, fetchImpl, timeoutMs = PAIR_LIMITS.REQUEST_MS }) {
  const no = /** @type {{ replaced: false }} */ ({ replaced: false })
  const own = ownPairingInTheWay({ status, body, requestedId, home, apiBase })
  if (!own) return no
  try {
    // Proof, not a guess: the token on disk still answers as a pairing that
    // serves this agent. A dead or foreign token revokes nothing.
    const me = await getJson(`${apiBase}/integrations/me`, { 'X-BGOS-Pairing': own.pairingToken }, fetchImpl, timeoutMs)
    if (!me.ok || selectAssistantBinding(me.body, own.agentId).kind !== 'ok') return no
    const res = await fetchImpl(`${apiBase}/integrations/pairings/${encodeURIComponent(String(own.pairingId))}`, {
      method: 'DELETE',
      headers: { Accept: 'application/json', 'X-BGOS-Pairing': own.pairingToken },
      signal: timeLimit(timeoutMs),
    })
    if (!res.ok) return no
  } catch {
    return no
  }
  return { replaced: true, pairingId: own.pairingId, agentId: own.agentId, path: own.path }
}

/**
 * Resolve which bound assistant this pairing is for. NEVER guesses on a
 * many-agent account (guessing is how a pairing intended for one agent was
 * silently written for another):
 *   - requested id bound        -> { kind:'ok', assistantId }
 *   - requested id NOT bound    -> { kind:'mismatch', requestedId, boundIds }
 *   - no request, exactly one   -> { kind:'ok', assistantId }
 *   - no request, several bound -> { kind:'ambiguous', candidates } (listed,
 *                                  the operator must rerun with --assistant-id)
 *   - nothing bound             -> { kind:'none' }
 */
/** An assistant row's name when it is text, else '' (the rule identityFromMe
 *  in lib/agent-identity.mjs reads the daemon's copy with). */
function textName(row) {
  return typeof row?.name === 'string' ? row.name : ''
}

export function selectAssistantBinding(meResponse, requestedId = '') {
  const list = Array.isArray(meResponse?.assistants) ? meResponse.assistants : []
  const candidates = list.filter((a) => a && a.assistant_id != null)
  if (candidates.length === 0) return { kind: 'none' }
  const requested = String(requestedId ?? '').trim()
  if (requested) {
    const match = candidates.find((a) => String(a.assistant_id) === requested)
    if (match) return { kind: 'ok', assistantId: match.assistant_id, name: textName(match) }
    return {
      kind: 'mismatch',
      requestedId: requested,
      boundIds: candidates.map((a) => String(a.assistant_id)),
    }
  }
  if (candidates.length === 1) {
    return { kind: 'ok', assistantId: candidates[0].assistant_id, name: textName(candidates[0]) }
  }
  return {
    kind: 'ambiguous',
    candidates: candidates.map((a) => ({
      assistant_id: a.assistant_id,
      agent_route: a.agent_route ?? '',
      name: a.name ?? '',
    })),
  }
}

/**
 * The exact durable credentials shape server.ts reads.
 *
 * `homeDir` is the folder this pairing names as the agent's home: the folder
 * it pairs in, the same one bakeLaunchPin writes the folder pin into. It goes
 * in with homeSource 'pairing', which a daemon reads as a CONFIRMED home
 * (lib/agent-credentials.ts isHomeConfirmed). Before 0.65.0 pairing wrote no
 * home, so the first daemon to hold the channel for a minute by elimination
 * recorded its own folder, and on a one agent computer whose agent was down
 * that was any stray session (board fc75c7c3). Blank: no home is written.
 */
export function buildCredentials({
  backendUrl,
  pairingToken,
  pairingId,
  userId,
  assistantId,
  nowIso,
  homeDir = '',
}) {
  const home = String(homeDir ?? '').trim()
  return {
    backendUrl: String(backendUrl),
    pairingToken: String(pairingToken),
    pairingId,
    userId: String(userId),
    assistantId,
    pairedAt: nowIso,
    ...(home ? { homeDir: home, homeSource: 'pairing' } : {}),
  }
}

/** The legacy single-slot credentials file (pre-per-assistant fleet). */
export function credentialsPath(home = homedir()) {
  return join(home, '.bgos-agent', 'credentials.json')
}

/** The per-assistant credentials file next to the legacy one. */
export function perAssistantCredentialsPath(home, assistantId) {
  return join(home, '.bgos-agent', `credentials-${String(assistantId).trim()}.json`)
}

/**
 * Which OTHER agents already have a per-assistant credentials file here.
 *
 * This is how the host answers "am I a multi-agent machine" without asking an
 * operator to remember a flag. Returns [] when the directory is missing or
 * unreadable, so an unknown host is treated as single-agent and behaviour is
 * unchanged.
 */
export function otherPerAssistantIds(home, assistantId) {
  const id = String(assistantId ?? '').trim()
  let entries = []
  try {
    entries = readdirSync(join(home, '.bgos-agent'))
  } catch {
    return []
  }
  return entries
    .map((name) => /^credentials-(\d+)\.json$/.exec(name)?.[1])
    .filter((found) => found && found !== id)
}

/**
 * Where a NEW pairing is written. Per-assistant by default so N agents under
 * one OS user never overwrite each other's slot; BGOS_CREDENTIALS_PATH wins
 * outright when set; the legacy single file only when no assistant is bound
 * yet (the app finishes binding later).
 * @param {{ home?: string, assistantId?: string | number | null, env?: Record<string, string | undefined> }} [opts]
 */
export function credentialsWritePath({ home = homedir(), assistantId = null, env = {} } = {}) {
  const override = String(env?.BGOS_CREDENTIALS_PATH ?? '').trim()
  if (override) return override
  const id = String(assistantId ?? '').trim()
  if (id) return perAssistantCredentialsPath(home, id)
  return credentialsPath(home)
}

/**
 * Read-order mirror of lib/agent-credentials.ts resolveCredentialsPath, kept
 * in plain JS because bgos-pair must not import TS sources (it runs under
 * bare node via npx). A test pins the two against each other so they cannot
 * drift: BGOS_CREDENTIALS_PATH, else an existing credentials-<id>.json for
 * the configured BGOS_ASSISTANT_ID, else the legacy credentials.json when it
 * is that same agent's, else that agent's own (missing) file: a named agent
 * never reads another agent's pairing (helperwedge finding 4). With no
 * assistant configured, the legacy credentials.json.
 * @param {{ env?: Record<string, string | undefined>, home?: string, exists?: (path: string) => boolean,
 *   readText?: (path: string) => string | null }} [opts]
 */
export function resolveReadCredentialsPath({ env = {}, home = homedir(), exists = existsSync, readText = readTextOrNull } = {}) {
  const override = String(env?.BGOS_CREDENTIALS_PATH ?? '').trim()
  if (override) return override
  const id = String(env?.BGOS_ASSISTANT_ID ?? '').trim()
  if (id && id !== ASSISTANT_ID_PLACEHOLDER) {
    const perAssistant = perAssistantCredentialsPath(home, id)
    if (exists(perAssistant)) return perAssistant
    const legacy = credentialsPath(home)
    let legacyId = ''
    try {
      legacyId = exists(legacy) ? String(JSON.parse(String(readText(legacy) ?? ''))?.assistantId ?? '').trim() : ''
    } catch {
      legacyId = ''
    }
    return legacyId === id ? legacy : perAssistant
  }
  return credentialsPath(home)
}

/** @param {string} path */
function readTextOrNull(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

/**
 * Post-write verification: prove the file just written is the file the daemon
 * will actually read for the intended assistant, and that it carries that
 * assistant. Pairing may not exit 0 on an unverified write; a wrong-assistant
 * write once passed as success precisely because nothing validated it.
 * @param {{ path: string, expectedAssistantId?: string, home?: string,
 *           env?: Record<string, string | undefined>,
 *           read?: (path: string, encoding: string) => string,
 *           exists?: (path: string) => boolean }} opts
 */
export function verifyWrittenCredentials({
  path,
  expectedAssistantId = '',
  home = homedir(),
  env = {},
  read = readFileSync,
  exists = existsSync,
}) {
  const expected = String(expectedAssistantId ?? '').trim()
  /** @param {string} p */
  const readText = (p) => {
    try {
      return String(read(p, 'utf8'))
    } catch {
      return null
    }
  }
  const readEnv = { ...env }
  if (expected) readEnv.BGOS_ASSISTANT_ID = expected
  const resolved = resolveReadCredentialsPath({ env: readEnv, home, exists, readText })
  if (resolved !== path) {
    return {
      ok: false,
      reason:
        `the daemon would read ${resolved}, not the file just written at ${path}` +
        (readEnv.BGOS_CREDENTIALS_PATH ? ' (BGOS_CREDENTIALS_PATH points elsewhere)' : ''),
    }
  }
  let creds
  try {
    creds = JSON.parse(read(path, 'utf8'))
  } catch (err) {
    return { ok: false, reason: `could not read back ${path}: ${err?.message ?? err}` }
  }
  if (!creds || typeof creds !== 'object' || !creds.pairingToken) {
    return { ok: false, reason: `${path} has no pairingToken` }
  }
  if (expected && String(creds.assistantId ?? '') !== expected) {
    return {
      ok: false,
      reason:
        `${path} resolves to assistantId ${creds.assistantId ?? '<none>'}, ` +
        `not the intended ${expected}`,
    }
  }
  // Second probe with the REAL, uninjected env: would a daemon started with
  // exactly this environment (no BGOS_ASSISTANT_ID pin) still find this
  // pairing? If not, the operator MUST pin the env, and main() says so
  // unconditionally instead of the pairing quietly relying on an env var
  // nobody set.
  const realEnvPath = resolveReadCredentialsPath({ env, home, exists, readText })
  let needsEnvPin = !samePath(realEnvPath, path)
  if (needsEnvPin) {
    try {
      const other = JSON.parse(read(realEnvPath, 'utf8'))
      if (
        other &&
        other.pairingToken === creds.pairingToken &&
        String(other.assistantId ?? '') === String(creds.assistantId ?? '')
      ) {
        needsEnvPin = false
      }
    } catch {
      // unreadable or absent: the pin stays required.
    }
  }
  return { ok: true, needsEnvPin, realEnvPath }
}

/**
 * Did this pairing actually leave the daemon able to find it?
 *
 * "REQUIRED: set BGOS_ASSISTANT_ID" used to be prose in a stream of output
 * while the command still exited 0, so a pairing that CANNOT work reported
 * success and the operator discovered it at the next restart, when the daemon
 * resolved a different agent's file (Ava, 871, 2026-08-05).
 *
 * On a host where other agents already have credentials files, an unpinned
 * pairing is not a warning, it is a wrong answer waiting for a restart: the
 * daemon will read one of THEIR files. Exit 3 so a human or a script
 * cannot mistake it for done.
 *
 * A single-agent host keeps exit 0: there is no other file to resolve to, so
 * refusing would be theatre. And the refusal is escapable with
 * --allow-unpinned, for a flow that sets the environment afterwards; knowing
 * beats blocked.
 */
export function pairExitCode({ needsEnvPin, otherAgentCount, allowUnpinned, folderPinLiveSafe } = {}) {
  if (!needsEnvPin) return PAIR_EXIT_CODES.DONE
  if (allowUnpinned) return PAIR_EXIT_CODES.DONE
  // A VERIFIED launch-folder pin IS a pin (2026-08-23, MacBook-Air-2): on a
  // ten-agent host, one-click paired successfully server-side, the CLI exited
  // 3 anyway because this verdict only honored the ENV pin, the app read the
  // nonzero as pair-failed, and the retry then bounced off the mint guard's
  // 409 because the first pairing WAS live. The daemon's own resolver
  // (lib/agent-credentials.ts rule 3) resolves the folder pin with no env
  // var, so a pairing whose baked pin provably resolves from its launch
  // folder is live-safe and must say DONE.
  if (folderPinLiveSafe) return PAIR_EXIT_CODES.DONE
  return Number(otherAgentCount ?? 0) > 0
    ? PAIR_EXIT_CODES.PIN_REQUIRED
    : PAIR_EXIT_CODES.DONE
}

/** Path equality tolerant of symlinks and spelling differences. */
function samePath(a, b) {
  if (a === b) return true
  try {
    return realpathSync(a) === realpathSync(b)
  } catch {
    return false
  }
}

/** Best-effort JSON read; null when absent or unparsable. */
function loadJsonSafe(path, read = readFileSync) {
  try {
    const parsed = JSON.parse(read(path, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/**
 * After the per-assistant write, what happens to the legacy single-slot
 * credentials.json? -> 'delete' | 'keep'. The caller only consults this when a
 * legacy file actually exists, so a null legacyCreds here means unreadable or
 * unparsable, not absent.
 *
 * This REPLACES the legacy co-write (shouldCoWriteLegacy, removed 2026-08-22).
 * The co-write kept a daemon with an EMPTY env (packaged plugin, no
 * BGOS_ASSISTANT_ID configured) finding its pairing at the default path, as
 * 0.31.0 did, but it did so by maintaining a second live copy of the pairing
 * token, and that duplicate WAS the single-slot identity trap: on
 * KC-WINSAMSUNG (Mark, 888, 2026-08-06) the tool behaved four different ways
 * across four pairings, and deleting the file between pairings was exactly
 * the absence that made the next pairing rewrite it. The read side has since
 * grown the folder-aware boot resolver (lib/agent-credentials.ts
 * resolveCredentialsSelection, rule 4): a SOLE credentials-<id>.json with NO
 * legacy file next to it resolves for an empty env on its own. So the legacy
 * copy is no longer a safety net anywhere, and pairing now DEDUPES at write
 * time instead of co-writing:
 *
 *   - unbound write (no assistantId): 'keep'. The unbound flow writes the
 *     legacy slot itself and owns it; deleting here would eat its own write.
 *   - legacy unreadable / unparsable / tokenless junk: 'delete'. Junk at the
 *     default path shadows rule 4 (any legacy file, even garbage, disables
 *     the sole-per-assistant resolution), so it must go.
 *   - legacy holds THIS assistant: 'delete'. The per-assistant file just
 *     written is the single source of truth; a stale same-agent copy is the
 *     next wrong-token incident waiting for a restart.
 *   - legacy holds ANOTHER agent's live pairing: 'keep'. Not ours to remove;
 *     that agent's empty-env daemon may still be reading it.
 * @param {{ legacyCreds?: { pairingToken?: string, assistantId?: string | number | null } | null, assistantId?: string | number | null }} opts
 * @returns {'delete' | 'keep'}
 */
export function dedupeLegacyAfterWrite({ legacyCreds, assistantId } = {}) {
  const id = String(assistantId ?? '').trim()
  if (!id) return 'keep'
  if (!legacyCreds || !legacyCreds.pairingToken) return 'delete'
  return String(legacyCreds.assistantId ?? '') === id ? 'delete' : 'keep'
}

/**
 * True when an UNBOUND (assistantId null) pairing write would clobber a live
 * pairing that belongs to a bound assistant. Refusing is mandatory: this is
 * exactly how one agent's pairing silently transferred to another.
 * @param {{ pairingToken?: string, assistantId?: string | number | null } | null | undefined} existingCreds
 */
export function legacyWriteBlocked(existingCreds) {
  return Boolean(
    existingCreds &&
      existingCreds.pairingToken &&
      String(existingCreds.assistantId ?? '').trim() !== '',
  )
}

/**
 * The whole write step: pick the path, guard the legacy slot, write, DEDUPE
 * the legacy single-slot file (delete it when it is junk or this same agent's
 * stale copy, never when it is another agent's live pairing), and verify the
 * result resolves for the intended assistant. Composed here (not inline in
 * main) so tests can drive the real flow against a temp HOME.
 * @param {{ creds: { pairingToken: string, assistantId?: string | number | null },
 *           env?: Record<string, string | undefined>, home?: string, aclTimeoutMs?: number }} opts
 *   `aclTimeoutMs` is how long the Windows command that protects the file may take.
 */
export async function writeAndVerifyCredentials({ creds, env = {}, home = homedir(), aclTimeoutMs = PAIR_LIMITS.ACL_MS }) {
  const assistantId = creds.assistantId
  const boundId = String(assistantId ?? '').trim()
  const path = credentialsWritePath({ home, assistantId, env })

  if (!boundId) {
    const existing = loadJsonSafe(path)
    if (legacyWriteBlocked(existing)) {
      return {
        ok: false,
        path,
        legacyDeduped: null,
        legacyKeptForOtherAgent: null,
        reason:
          `refusing to overwrite ${path}: it holds a live pairing for ` +
          `assistant ${existing.assistantId}; name this agent with --assistant-id <id> ` +
          `or set BGOS_CREDENTIALS_PATH to a fresh file`,
      }
    }
  }

  const protection = await writeCredentialsFile(path, creds, { timeoutMs: aclTimeoutMs })

  // Dedupe the legacy single-slot file AFTER the per-assistant write landed
  // (never before: an early delete followed by a failed write would leave the
  // host with no credentials at all). Only a file that actually exists is
  // judged; recording a "removed" for a file that was never there would be a
  // false print.
  let legacyDeduped = null
  let legacyDedupedHeldSameAgent = false
  let legacyKeptForOtherAgent = null
  const override = String(env?.BGOS_CREDENTIALS_PATH ?? '').trim()
  const legacy = credentialsPath(home)
  if (boundId && !override && !samePath(legacy, path) && existsSync(legacy)) {
    const legacyCreds = loadJsonSafe(legacy)
    if (dedupeLegacyAfterWrite({ legacyCreds, assistantId }) === 'delete') {
      await rm(legacy, { force: true })
      legacyDeduped = legacy
      legacyDedupedHeldSameAgent = Boolean(legacyCreds && legacyCreds.pairingToken)
    } else {
      legacyKeptForOtherAgent = String(legacyCreds?.assistantId ?? '')
    }
  }

  const verified = verifyWrittenCredentials({
    path,
    expectedAssistantId: boundId,
    home,
    env,
  })
  if (!verified.ok)
    return {
      ok: false,
      path,
      legacyDeduped,
      legacyDedupedHeldSameAgent,
      legacyKeptForOtherAgent,
      reason: verified.reason,
    }

  // The needsEnvPin probe inside verifyWrittenCredentials mirrors the STRING
  // resolver, which for an empty env always answers the legacy path. The
  // daemon's real boot path is the folder-aware resolveCredentialsSelection
  // (lib/agent-credentials.ts), whose rule 4 resolves a SOLE
  // credentials-<id>.json on its own when NO legacy file exists, no env pin is
  // set, and no sibling per-assistant file competes. So after the dedupe above
  // (or on a fresh host that never had a legacy file) the probe reports a pin
  // the real daemon does not need; correct that here, and ONLY here. Any other
  // per-assistant file next door, a BGOS_CREDENTIALS_PATH override, or a
  // conflicting BGOS_ASSISTANT_ID already in the env keeps the pin requirement
  // exactly as the probe computed it: the multi-agent refusal is untouched.
  let needsEnvPin = verified.needsEnvPin
  if (needsEnvPin && boundId && !override) {
    const envId = String(env?.BGOS_ASSISTANT_ID ?? '').trim()
    const effectiveEnvId = envId && envId !== ASSISTANT_ID_PLACEHOLDER ? envId : ''
    if (
      !effectiveEnvId &&
      !existsSync(legacy) &&
      otherPerAssistantIds(home, assistantId).length === 0
    ) {
      needsEnvPin = false
    }
  }

  return {
    ok: true,
    path,
    legacyDeduped,
    legacyDedupedHeldSameAgent,
    legacyKeptForOtherAgent,
    protection,
    needsEnvPin,
    realEnvPath: verified.realEnvPath,
  }
}

// ── Launch-folder auto-pin (phase two) ───────────────────────────────────────

/** The launch-folder pin file server.ts reads to self-resolve an identity with
 *  no env var. The number inside IS the assistant id. */
export const FOLDER_PIN_FILE_NAME = '.bgos-agent-id'

/**
 * Set the bgos MCP server's env.BGOS_ASSISTANT_ID inside a parsed .mcp.json
 * object, WITHOUT touching any other key or server, and WITHOUT fabricating a
 * bgos server when the folder config has none (a command-less server entry
 * would be invalid and break the launch, so the folder pin carries the identity
 * for that topology instead). Pure: returns { changed, next }.
 * @param {Record<string, any> | null | undefined} current
 * @param {string | number} assistantId
 * @returns {{ changed: boolean, next: Record<string, any> }}
 */
export function bakeMcpPin(current, assistantId) {
  const id = String(assistantId ?? '').trim()
  const base = current && typeof current === 'object' ? current : {}
  const servers =
    base.mcpServers && typeof base.mcpServers === 'object' ? base.mcpServers : null
  const bgos = servers && servers.bgos && typeof servers.bgos === 'object' ? servers.bgos : null
  if (!id || !bgos) return { changed: false, next: base }
  const existingEnv = bgos.env && typeof bgos.env === 'object' ? bgos.env : {}
  if (String(existingEnv.BGOS_ASSISTANT_ID ?? '') === id) return { changed: false, next: base }
  const next = {
    ...base,
    mcpServers: {
      ...servers,
      bgos: { ...bgos, env: { ...existingEnv, BGOS_ASSISTANT_ID: id } },
    },
  }
  return { changed: true, next }
}

/**
 * Bake the launch-folder auto-pin after a verified pairing write: always drop a
 * <cwd>/.bgos-agent-id folder pin (the load-bearing anchor server.ts
 * self-resolves from with no env var), and, when the folder already has a bgos
 * MCP server configured, set its env.BGOS_ASSISTANT_ID too. Idempotent, and it
 * never clobbers unrelated .mcp.json keys or servers. Best effort: the caller
 * treats a failure as non-fatal because the credentials file is already
 * written.
 * @param {{ cwd?: string, assistantId?: string | number | null }} opts
 */
export async function bakeLaunchPin({ cwd, assistantId } = {}) {
  const id = String(assistantId ?? '').trim()
  const dir = String(cwd ?? '').trim() || process.cwd()
  const pinPath = join(dir, FOLDER_PIN_FILE_NAME)
  let folderPinWritten = false
  if (id) {
    await mkdir(dir, { recursive: true })
    await writeFile(pinPath, `${id}\n`)
    folderPinWritten = true
  }
  const mcpPath = join(dir, '.mcp.json')
  let mcpUpdated = false
  const current = loadJsonSafe(mcpPath)
  if (current) {
    const { changed, next } = bakeMcpPin(current, id)
    if (changed) {
      await writeFile(mcpPath, `${JSON.stringify(next, null, 2)}\n`)
      mcpUpdated = true
    }
  }
  return { folderPinPath: pinPath, folderPinWritten, mcpPath, mcpUpdated }
}

/**
 * Would a daemon launched from `cwd` with this real environment resolve the
 * pairing just written, via the launch-folder pin? This VERIFIES the baked
 * state on disk rather than trusting the bake's return value, mirroring the
 * daemon's own resolution order (lib/agent-credentials.ts
 * resolveCredentialsSelection): a BGOS_CREDENTIALS_PATH override outranks
 * everything; an explicit BGOS_ASSISTANT_ID outranks the pin (so a
 * CONFLICTING env id defeats it while a matching one is equally safe); with
 * no env pin, rule 3 reads <cwd>/.bgos-agent-id and resolves that agent's
 * credentials-<id>.json. When all of that holds, the pairing is live-safe
 * for an agent launched from this folder, which is exactly how one-click
 * and the hoai alias launch it.
 * @param {{ cwd: string, assistantId: string | number, env?: Record<string, string | undefined>,
 *           home?: string, exists?: (path: string) => boolean,
 *           read?: (path: string, encoding: string) => string }} opts
 */
export function launchFolderLiveSafe({
  cwd,
  assistantId,
  env = {},
  home = homedir(),
  exists = existsSync,
  read = readFileSync,
}) {
  const id = String(assistantId ?? '').trim()
  if (!id) return false
  if (String(env?.BGOS_CREDENTIALS_PATH ?? '').trim()) return false
  const envId = String(env?.BGOS_ASSISTANT_ID ?? '').trim()
  if (envId && envId !== ASSISTANT_ID_PLACEHOLDER && envId !== id) return false
  let pinned = ''
  try {
    pinned = String(read(join(String(cwd ?? ''), FOLDER_PIN_FILE_NAME), 'utf8')).trim()
  } catch {
    return false
  }
  if (pinned !== id) return false
  return exists(perAssistantCredentialsPath(home, id))
}

// ── Where the pairing is standing (2026-09-21) ───────────────────────────────
//
// Pairing from $HOME makes the ENTIRE home directory the agent folder.
// bakeLaunchPin writes <cwd>/.bgos-agent-id and that folder becomes the agent's
// identity anchor and workspace: `hoai` is launched there and runs the session
// with permissions skipped across everything under it. $HOME is exactly where a
// person is standing when they open a terminal and paste the line the app gave
// them, so this was not a rare mistake, it was the default one, and it handed a
// permission-skipped agent every key, document and repo on the machine.
//
// The guard therefore runs BEFORE the code exchange. A pair code is one time
// use and expires in ten minutes: refusing after spending it would leave the
// operator with a dead code and a lecture.

/** The folder agents are meant to live in, ~/hoai-agents/<name>. Mirror of
 *  lib/watcher-core.mjs AGENT_FOLDERS_DIR, which is where the watcher's own
 *  create-agent job puts them, so a hand-paired machine and a watcher-built one
 *  end up with the same shape. */
export const AGENT_FOLDERS_DIR = 'hoai-agents'

/** The folder name the refusal suggests when it has no agent name to use.
 *  Pairing has not exchanged the code yet, so it does not know one. */
export const DEFAULT_AGENT_FOLDER_NAME = 'my-agent'

/**
 * A path reduced to a comparable form: forward slashes, no repeated or trailing
 * separators, folded to lower case on win32 (where the filesystem is case
 * insensitive, so C:\Users\You and c:\users\you are one folder). A leading UNC
 * '//' survives the collapse, because it is what makes '//server/share' a root
 * rather than a folder called share.
 */
function comparablePairPath(value, win32) {
  let path = String(value ?? '').trim()
  if (!path) return ''
  path = path.replace(/\\/g, '/')
  const unc = path.startsWith('//')
  path = path.replace(/\/{2,}/g, '/')
  if (unc) path = `/${path}`
  if (path.length > 1) path = path.replace(/\/+$/, '') || '/'
  return win32 ? path.toLowerCase() : path
}

/** Is this comparable path a filesystem root? '/' everywhere; on win32 also a
 *  bare drive (C:, C:\, C:/) and a UNC root (//server or //server/share). */
function isFilesystemRootPath(path, win32) {
  if (!path) return false
  if (path === '/') return true
  if (!win32) return false
  if (/^[a-z]:$/i.test(path)) return true
  return /^\/\/[^/]+(?:\/[^/]+)?$/.test(path)
}

/**
 * Is this folder a safe place to bake an agent pin into?
 *
 * Refuses exactly two shapes and nothing else: the home directory ITSELF, and a
 * filesystem root. A folder inside the home directory is the normal, correct
 * case (~/hoai-agents/ava lives there) and must never be refused.
 *
 * TWO SPELLINGS OF THE SAME DIRECTORY, which is how this guard was first seen
 * to fail open. `process.cwd()` hands back a REALPATH, while `os.homedir()`
 * hands back $HOME verbatim, so on any machine where the home path runs
 * through a symlink the two describe one directory with different strings and
 * a plain compare says "not home". Reproduced on this Mac with HOME under
 * /tmp, whose realpath is /private/tmp: the guard waved the pairing straight
 * through. A guard that fails OPEN on the one case it exists to catch is worse
 * than no guard, because it also stops anyone looking. So both spellings are
 * compared, literal and resolved, and a match on EITHER refuses.
 *
 * The resolver is injected and defaults to a realpath that returns its input
 * on any error, which keeps this pure enough to unit test and keeps main able
 * to ask before it spends the pair code. A path that cannot be resolved (it
 * does not exist yet, or it is not readable) simply compares as itself.
 *
 * THAT TOLERANCE IS THE FUNCTION'S, NOT THE DEFAULT RESOLVER'S (2026-09-21).
 * Until this was fixed only defaultResolvePath carried the try/catch and the
 * call sites below were bare, so the contract held for exactly one resolver:
 * a caller injecting a plain `realpathSync` into this exported, documented
 * parameter got an ENOENT thrown at it instead of a verdict, in front of a
 * user holding a ten minute pair code. The guard now lives here, so EVERY
 * resolver is safe to pass and each spelling degrades to itself on its own.
 *
 * @param {{ cwd?: string, home?: string, platform?: string,
 *           resolvePath?: (path: string) => string }} [opts]
 * @returns {{ ok: boolean, case: 'home' | 'root' | 'ok' }}
 */
export function classifyPairCwd({ cwd, home, platform = process.platform, resolvePath = defaultResolvePath } = {}) {
  const win32 = String(platform ?? '') === 'win32'
  // Every resolver call goes through here, so an INJECTED resolver that throws
  // (a bare realpathSync on a path that does not exist or cannot be read)
  // degrades that one spelling to itself rather than taking out the whole
  // verdict. Per call site on purpose: an unresolvable cwd must not stop the
  // resolved $HOME from being compared, which is the symlinked-home case this
  // resolver exists for.
  const resolve = (path) => {
    const text = String(path ?? '')
    try {
      return String(resolvePath(text) ?? text)
    } catch {
      return text
    }
  }
  const here = comparablePairPath(cwd, win32)
  // An unreadable or empty cwd is not evidence of a bad one; refusing on a
  // string we never read would block pairings that are perfectly fine.
  if (!here) return { ok: true, case: 'ok' }
  const hereReal = comparablePairPath(resolve(cwd), win32)
  if (isFilesystemRootPath(here, win32) || isFilesystemRootPath(hereReal, win32)) {
    return { ok: false, case: 'root' }
  }
  const userHome = comparablePairPath(home, win32)
  const userHomeReal = comparablePairPath(resolve(home), win32)
  // Fail CLOSED: any spelling of cwd matching any spelling of home is home.
  for (const a of [here, hereReal]) {
    for (const b of [userHome, userHomeReal]) {
      if (a && b && a === b) return { ok: false, case: 'home' }
    }
  }
  return { ok: true, case: 'ok' }
}

/** realpath that never throws: an unresolvable path compares as itself. */
function defaultResolvePath(path) {
  try {
    return realpathSync(String(path ?? ''))
  } catch {
    return String(path ?? '')
  }
}

/** Wrap a path for a shell line only when it needs it (a space or a quote). */
function quoteForShell(value) {
  const text = String(value ?? '')
  return /[\s"']/.test(text) ? `"${text.replace(/"/g, '\\"')}"` : text
}

/**
 * The command that re-runs THIS pairing in another folder, reconstructed from
 * the real argv so the refusal can hand back the same command with the same
 * code rather than a form the operator then has to translate.
 *
 * The npx unpack directory is never printed back: npm deletes it the moment
 * this process exits, so `node /.../_npx/<hash>/.../bgos-pair.mjs` would fail
 * the instant it was pasted. That shape falls back to the documented npx line,
 * which is what the app hands out anyway.
 * @param {{ scriptPath?: string, argv?: readonly string[], env?: Record<string, string | undefined> }} [opts]
 */
export function pairRerunCommand({ scriptPath = '', argv = [], env = {} } = {}) {
  const args = (Array.isArray(argv) ? argv : [])
    .map((value) => String(value ?? '').trim())
    .filter(Boolean)
    .map(quoteForShell)
    .join(' ')
  const script = String(scriptPath ?? '').trim()
  const durable = Boolean(script) && !isEphemeralExecutionRoot(script, { env })
  const command = durable
    ? `node ${quoteForShell(script)}`
    : `npx --yes --package ${PLUGIN_PACKAGE_REF} bgos-pair`
  return args ? `${command} ${args}` : command
}

/**
 * What to print INSTEAD of pairing here: what was refused, why it matters, and
 * the exact lines that fix it.
 *
 * Actionable, not a scold. The operator is holding an unspent code with a ten
 * minute life, so the block names the folder to use and prints the commands
 * that create it and pair in it, ready to paste.
 *
 * bgos-pair is non interactive by design (there is no readline in this file: it
 * runs under npx, under `hoai setup`, and from the watcher's create-agent job),
 * so "offer a safe folder" can only mean printing the commands, never asking a
 * question with nothing there to answer it.
 * @param {{ verdict?: 'home' | 'root', cwd?: string, home?: string,
 *           command?: string, folderName?: string, platform?: string }} [opts]
 * @returns {string[]} lines, without the [bgos-pair] prefix
 */
export function pairCwdRefusalLines({
  verdict = 'home',
  cwd = '',
  home = '',
  command = '',
  folderName = DEFAULT_AGENT_FOLDER_NAME,
  platform = process.platform,
} = {}) {
  const win32 = String(platform ?? '') === 'win32'
  const where = String(cwd ?? '').trim() || 'this folder'
  const name = String(folderName ?? '').trim() || DEFAULT_AGENT_FOLDER_NAME
  const sep = win32 ? '\\' : '/'
  const base = String(home ?? '').trim().replace(/[\\/]+$/, '')
  const folder = base
    ? `${base}${sep}${AGENT_FOLDERS_DIR}${sep}${name}`
    : `~${sep}${AGENT_FOLDERS_DIR}${sep}${name}`
  const quoted = quoteForShell(folder)
  // PowerShell's mkdir is New-Item, which creates intermediate directories and
  // rejects -p outright; posix mkdir needs the -p. One wrong flag here is a red
  // error on the first line a Windows owner pastes.
  const makeDir = win32 ? `mkdir ${quoted}` : `mkdir -p ${quoted}`
  const lines =
    verdict === 'root'
      ? [
          `refusing to pair from ${where}: that is a filesystem root.`,
          'pairing bakes a .bgos-agent-id pin into the folder it runs in, and that folder BECOMES',
          'the agent folder: the agent is launched there and runs with permissions skipped across',
          'everything under it. A root is the whole disk.',
        ]
      : [
          `refusing to pair from ${where}: that is your home directory.`,
          'pairing bakes a .bgos-agent-id pin into the folder it runs in, and that folder BECOMES',
          'the agent folder: the agent is launched there and runs with permissions skipped across',
          'everything under it. Your home directory holds your keys, your documents and every',
          'other project on this machine.',
        ]
  lines.push(
    'nothing was written and your pair code was NOT spent: it is still good for 10 minutes.',
    'give the agent a folder of its own and pair in there:',
    `  ${makeDir}`,
    `  cd ${quoted}`,
  )
  if (String(command ?? '').trim()) lines.push(`  ${String(command).trim()}`)
  lines.push(
    `any folder works and the name is yours (${AGENT_FOLDERS_DIR}${sep}<name>); one folder per agent.`,
    'if you really do mean this folder, rerun with --allow-home and pairing will proceed.',
  )
  return lines
}

/**
 * The warning --allow-home does NOT suppress. Same contract as
 * --allow-unpinned: the flag removes the refusal, never the knowledge of what
 * was chosen, because the consequence outlives the terminal that chose it.
 * @param {{ verdict?: 'home' | 'root', cwd?: string, platform?: string }} [opts]
 * @returns {string[]} lines, without the [bgos-pair] prefix
 */
export function pairCwdWarningLines({ verdict = 'home', cwd = '', platform = process.platform } = {}) {
  const sep = String(platform ?? '') === 'win32' ? '\\' : '/'
  const where = String(cwd ?? '').trim() || 'this folder'
  return [
    `--allow-home: pairing from ${where}, which is ${
      verdict === 'root' ? 'a filesystem root' : 'your home directory'
    }.`,
    'that makes it the agent folder: the agent launches here and runs with permissions skipped',
    `across everything under it. Move this agent into ~${sep}${AGENT_FOLDERS_DIR}${sep}<name> when you can,`,
    'by pairing again from there.',
  ]
}

/** The npm package spec that lets a machine with no `hoai` on PATH bootstrap
 *  one. `hoai install-cli` resolves the plugin root from the RECORDED
 *  marketplace install, not from wherever npx unpacked it, so the shim it
 *  writes points somewhere durable. Never suggest `npx ... hoai` to LAUNCH:
 *  run that way, install-method detection sees the npx temp dir, calls it a
 *  clone, and hands a marketplace install the wrong channel spec. */
export const PLUGIN_PACKAGE_REF = 'github:BrandGrowthOS/bgos-claude-plugin'

/**
 * Restart guidance: one short instruction, the same one on every platform and
 * for every install shape.
 *
 * This used to print a raw `claude ... --dangerously-load-development-channels
 * <spec>` line, chosen from a detection result when one was in hand and
 * offered as BOTH forms when it was not. The spec matters enormously: on
 * 2026-08-21 a marketplace install launched with the clone spec (server:bgos)
 * dropped every inbound message with no error anywhere, so the both-forms
 * branch was a coin flip handed to an operator.
 *
 * `hoai` removes the choice instead of making it better. It re-detects the
 * install method on EVERY launch (bin/hoai-core.mjs buildRunPlan), so the
 * user has nothing to remember and nothing to get wrong, and pairing has
 * bakeLaunchPin'd this folder already, which is exactly what a bare `hoai`
 * needs to come back as this agent.
 *
 * The detection line is kept when we have one, as a diagnostic for an operator
 * reading the pairing output, not as something to type. An UNDETERMINED
 * detection gets its own line saying so, because pairing is very often reached
 * through npx and a silent omission there reads as "all fine".
 *
 * The PATH half is now a report, not a chore (2026-09-21). This block used to
 * end with a conditional footnote, "If your shell cannot find hoai, run this
 * once: npx ... hoai install-cli", printed under a line that had just declared
 * setup complete. Claude Code injects a plugin's bin/ into its OWN session
 * PATH, so `hoai` resolved inside Claude Code and answered command not found in
 * the user's terminal: the footnote was load bearing for every marketplace
 * install, and nobody reads a footnote after being told they are done. Pairing
 * now RUNS install-cli itself and this function states what happened, with the
 * npx line kept for the case where that genuinely failed.
 * @param {{ method?: 'marketplace' | 'clone' | 'unknown' } | null} [detection]
 * @param {{ ok?: boolean, binDir?: string } | null} [cliInstall] the outcome of
 *   the install-cli step, so this function stays pure and still reports it
 */
export function restartInstructions(detection = null, cliInstall = null) {
  const lines = [
    'restart your agent: type /exit in its Claude Code session, then run',
    '  hoai',
    'from this same folder. That is the whole instruction.',
  ]
  const method = detection?.method
  if (method === 'marketplace' || method === 'clone') {
    lines.push(
      method === 'marketplace'
        ? '  (detected: marketplace install, the plugin files live under the Claude config dir)'
        : '  (detected: local checkout, the plugin files live outside the Claude config dir)',
    )
  } else if (method === 'unknown') {
    // Reached when pairing ran through npx (`npx ... hoai setup <CODE>` ends
    // here) on a machine whose install could not be identified. Saying so is
    // the point: the old code silently claimed "local checkout", and the next
    // `hoai` on a marketplace machine came up deaf.
    lines.push(
      '  (the install method could NOT be determined from this command, most often because it',
      '   was reached through npx, whose temporary directory is not an install. hoai works the',
      '   channel out again when you run it from the agent folder; if it refuses there too, it',
      '   will print exactly what is missing.)',
    )
  }
  lines.push(
    '  hoai works out the right channel flag for this install every time it starts,',
    '  so there is no command line to remember. Do NOT put a hoai alias in your',
    '  shell profile: an alias freezes ONE channel spec into a string, and the wrong',
    '  spec connects nothing and drops every inbound message in silence.',
  )
  const binDir = String(cliInstall?.binDir ?? '').trim()
  if (cliInstall?.ok && binDir) {
    lines.push(
      `  the hoai command was just installed for you in ${binDir}, so there is nothing`,
      '  left for you to install. A shell reads its PATH once, at startup, so if THIS',
      '  terminal still cannot find hoai, open a new one.',
    )
  } else {
    // No outcome, or a failed one: keep the honest fallback. It must be
    // install-cli and never a launch, because run under npx the install-method
    // detection sees the npx temp dir and would hand a marketplace install the
    // clone spec.
    lines.push(
      '  the hoai command could NOT be put on your PATH just now, so this shell will not',
      '  find it yet. Run this once, then open a new terminal:',
      `    npx --yes --package ${PLUGIN_PACKAGE_REF} hoai install-cli`,
    )
  }
  return lines
}

export const USAGE = `bgos-pair: pair this Claude Code session to HOAI with a one time code

Usage:
  # A machine running several agents (the usual case on a fleet host):
  node ~/bgos-claude-plugin/bin/bgos-pair.mjs BGOS-XXXX-XX --assistant-id <id>

  # A machine running exactly one agent, with no local checkout:
  npx --yes --package github:BrandGrowthOS/bgos-claude-plugin bgos-pair BGOS-XXXX-XX

  # The code in the environment instead of on the command line (what the one
  # click install from the HOAI site does): leave the code out and set
  # ${PAIR_CODE_ENV}=BGOS-XXXX-XX for this command. A code argument wins over it.

Options:
  --backend <url>        backend base (default ${DEFAULT_API_BASE})
  --assistant-id <id>    the HOAI assistant this session pairs as; required on
                         accounts with several bound agents. The only way to
                         name it: a BGOS_ASSISTANT_ID inherited from the shell
                         is ignored (and said so), so pass --assistant-id
                         "$BGOS_ASSISTANT_ID" to use it. If the pairing would
                         resolve to a different assistant, nothing is written.
  --no-install-cli       do NOT put the hoai command on this machine's PATH,
                         and leave the installed hoai plugin as it is.
                         For a caller that is not the owner at a terminal (the
                         app's background create-agent job passes it). Pairing
                         also skips the PATH step on its own when no terminal is
                         attached, and prints the one line that does it by hand.
  --no-plugin-update     leave a marketplace install of hoai that is older than
                         this pairing command as it is. Without it, pairing
                         updates it (claude plugin marketplace update hoai, then
                         claude plugin update hoai@hoai), because the one click
                         setup's "plugin install" keeps an old install.
  --allow-unpinned       proceed even when the daemon would resolve a different
                         agent's credentials file. Without this, that case exits
                         3 on a host serving other agents, because the
                         pairing cannot work until the environment is pinned.
  --allow-home           proceed even when this command was started from your
                         home directory or a filesystem root. Without it that
                         case exits 4 BEFORE the code is spent, because pairing
                         makes the folder it runs in the agent folder, and the
                         agent runs with permissions skipped across all of it.
                         The warning is printed either way.
  ${PAIR_CODE_STDIN_FLAG}           read the code from standard input (one line)
                         instead of the command line; for a program that
                         holds the code and starts this one.
  -h, --help             show this help

Exit codes:
  0  done and live-safe
  1  unexpected error
  2  pairing refused by the server
  3  paired but NOT DONE; an environment pin is required
  4  refused BEFORE the code was spent: run from a home directory or a root
     (pair from a folder of the agent's own, or pass --allow-home)

Pair from a folder of the agent's own, not from your home directory:
  mkdir -p ~/hoai-agents/my-agent && cd ~/hoai-agents/my-agent

Get a code in the HOAI app: Add agent, then Claude Code. The code links this
computer to your account, works once, and expires in 10 minutes.

Credentials are written per assistant (~/.bgos-agent/credentials-<id>.json, or
BGOS_CREDENTIALS_PATH when set), so several agents can pair under one OS user.
`

// ── Effectful pieces (kept small; main() composes them) ──────────────────────

function readPluginVersion() {
  try {
    // package.json sits one level up from bin/.
    const url = new URL('../package.json', import.meta.url)
    return JSON.parse(readFileSync(url, 'utf8')).version || '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/** Write credentials.json with mode 600 (dir 700). writeFile mode is
 *  umask-affected, so an explicit chmod pins the exact bits. */
/**
 * What protection did this file ACTUALLY get?
 *
 * fs.chmod(0o600) is a no-op on win32 (the mode reads back 0o666), so the old
 * unconditional "(chmod 600)" line asserted a protection that had not
 * happened, on the one platform where it had not (Mark, 888, 2026-08-05).
 * A message that promises more than its write path delivers is the same
 * disease as last_seen and the .in_use markers.
 *
 * A FAILED lock says UNPROTECTED. The operator has to know to fix it by hand;
 * silence here would leave a pairing token readable and looking fine.
 */
export function describeFileProtection({ platform, aclApplied, aclError } = {}) {
  if (platform !== 'win32') return 'chmod 600'
  if (aclApplied) return 'locked to your Windows user'
  const message = 'UNPROTECTED, the Windows ACL could not be applied, restrict it by hand'
  const detail = String(aclError ?? '').trim()
  return detail ? `${message}: ${detail}` : message
}

/**
 * The icacls invocation that actually works on this platform.
 *
 * icacls is invoked DIRECTLY with an args array, never through a `cmd.exe /c
 * "<whole line>"` string. The string form broke in practice: node's execFile
 * quotes each array element for the Windows command line, cmd.exe then
 * re-parses the already-quoted line with its own rules, and the grant arrived
 * as `""karim:F""`, which icacls rejects with Invalid parameter, exit 87
 * (found live by the 2026-08-22 one-click E2E; the credentials file was left
 * world-readable and the output honestly said UNPROTECTED). The historic
 * cmd.exe indirection existed to dodge a PowerShell-invocation safety guard
 * (Mark's twelve-agent migration), which does not apply here: this runs via
 * node's execFile with no shell at all. The grant stays explicit to the
 * actual process principal: /inheritance:r removes inherited access, then
 * /grant:r gives that user full control. Returns null without a username
 * rather than granting to an empty principal.
 */
export function win32AclCommand(path, username, executable = 'icacls') {
  const user = String(username ?? '').trim()
  const file = String(executable ?? '').trim()
  if (!user || !file) return null
  return {
    file,
    args: [String(path), '/inheritance:r', '/grant:r', `${user}:F`],
  }
}

function commandFailure(command, error) {
  const message = String(error?.message ?? error ?? 'unknown error')
  const code = error?.code
  const codeDetail = code == null ? '' : ` (code ${code})`
  return `${command.file} failed: ${message}${codeDetail}`
}

function commandWasNotFound(error) {
  return error?.code === 'ENOENT' || error?.cause?.code === 'ENOENT'
}

/**
 * Write a credentials file: folder 0700, file 0600, and on Windows the ACL lock.
 * `opts.exclusive` creates the file only when it does not exist and rejects with
 * EEXIST otherwise: the daemon's restore of a lost file (lib/credentials-restore.ts)
 * uses it so a re-pair that lands meanwhile is never overwritten by an older copy.
 */
export async function writeCredentialsFile(path, creds, opts = {}) {
  const platform = opts.platform ?? process.platform
  await mkdir(dirname(path), { recursive: true, mode: CREDENTIALS_DIR_MODE })
  await chmod(dirname(path), CREDENTIALS_DIR_MODE).catch(() => {})
  await writeFile(path, `${JSON.stringify(creds, null, 2)}\n`, {
    mode: CREDENTIALS_FILE_MODE,
    flag: opts.exclusive ? 'wx' : 'w',
  })
  await chmod(path, CREDENTIALS_FILE_MODE)
  if (platform !== 'win32') return { platform, aclApplied: null }
  return lockFileToWindowsUser(path, opts)
}

/**
 * Lock one file to the current Windows user: remove inherited access, then grant that user
 * full control, with the System32 icacls as the fallback when icacls is not on PATH. Never
 * claims a lock that failed: the result says aclApplied false and why, for
 * describeFileProtection to report UNPROTECTED. Shared with bin/bgos-claim.mjs, whose .mcp.json
 * carries an API key the same way this file's credentials carry a pairing token.
 */
export async function lockFileToWindowsUser(path, opts = {}) {
  const platform = 'win32'
  // chmod did nothing here, so the file is world-readable until icacls runs.
  // Doing it in the tool rather than in an operator's runbook: the manual
  // step worked eleven times and would fail on the twelfth.
  const username = String(
    opts.username ?? process.env.USERNAME ?? process.env.USER ?? '',
  ).trim()
  const command = win32AclCommand(path, username)
  if (!command) {
    return {
      platform,
      aclApplied: false,
      aclError: 'Windows username is unavailable, so no explicit principal could be granted',
    }
  }
  const run = opts.run ?? defaultRunCommand
  // With no limit an icacls that hangs would hold the pairing, or the daemon's restore of the file, for good.
  const limits = { timeoutMs: opts.timeoutMs ?? PAIR_LIMITS.ACL_MS }
  try {
    await run(command.file, command.args, limits)
    return { platform, aclApplied: true }
  } catch (error) {
    const firstFailure = commandFailure(command, error)
    if (!commandWasNotFound(error)) {
      // icacls resolved, so an absolute path cannot repair this icacls exit.
      // Never claim a protection that failed; the caller reports UNPROTECTED.
      return { platform, aclApplied: false, aclError: firstFailure }
    }

    const systemRoot = String(
      opts.systemRoot ?? process.env.SystemRoot ?? process.env.SYSTEMROOT ?? '',
    ).trim()
    if (!systemRoot) {
      return {
        platform,
        aclApplied: false,
        aclError: `${firstFailure}; SystemRoot is unavailable, so the absolute icacls fallback could not be tried`,
      }
    }

    const fallback = win32AclCommand(
      path,
      username,
      win32Path.join(systemRoot, 'System32', 'icacls.exe'),
    )
    try {
      await run(fallback.file, fallback.args, limits)
      return { platform, aclApplied: true }
    } catch (fallbackError) {
      return {
        platform,
        aclApplied: false,
        aclError: `${firstFailure}; ${commandFailure(fallback, fallbackError)}`,
      }
    }
  }
}

/** @param {string} file @param {string[]} args @param {{ timeoutMs: number }} limits */
function defaultRunCommand(file, args, { timeoutMs }) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: childLimit(timeoutMs) }, (error) => {
      if (error?.killed) reject(new Error(`it did not finish in ${Math.round(timeoutMs / 1000)} s`))
      else if (error) reject(error)
      else resolve(undefined)
    })
  })
}

/** A request with no answer (its body included) inside `timeoutMs` fails like one with no connection. */
async function postJson(url, body, headers = {}, fetchImpl = fetch, timeoutMs = PAIR_LIMITS.REQUEST_MS) {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: timeLimit(timeoutMs),
  })
  return readBody(res)
}

async function getJson(url, headers = {}, fetchImpl = fetch, timeoutMs = PAIR_LIMITS.REQUEST_MS) {
  const res = await fetchImpl(url, {
    headers: { Accept: 'application/json', ...headers },
    signal: timeLimit(timeoutMs),
  })
  return readBody(res)
}

async function readBody(res) {
  const text = await res.text().catch(() => '')
  let body = null
  try {
    body = JSON.parse(text)
  } catch {}
  return { status: res.status, ok: res.ok, body }
}

/** This file's own path on disk, or '' when it cannot be expressed as one (a
 *  bundled or data: URL). Callers must treat '' as "unknown", never as cwd. */
function thisScriptPath() {
  try {
    return fileURLToPath(import.meta.url)
  } catch {
    return ''
  }
}

// ── main ─────────────────────────────────────────────────────────────────────

/**
 * @param {string[]} [argv]
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   cwd?: string,
 *   platform?: string,
 *   fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
 *   installCliImpl?: (opts: Record<string, unknown>) =>
 *     Promise<{ ok: boolean, binDir: string, kept?: unknown[] }>,
 *   isInteractive?: () => boolean,
 *   bindTimeoutMs?: number,
 *   requestTimeoutMs?: number,
 *   vaultSecurity?: (leftMs: () => number) => import('../lib/vault-host.mjs').VaultSecurity,
 *   claudeRunner?: (args: string[], opts: { timeoutMs: number, env: Record<string, string | undefined> }) => Promise<unknown>,
 * }} [opts]
 *   `claudeRunner` replaces the real claude CLI for the installed-plugin
 *   refresh (finding A), so a test never runs `claude plugin update`.
 *   `isInteractive` is the TTY check that keeps install-cli on the path where
 *   the owner is watching. Injected so a test can describe a non-interactive
 *   caller without one, rather than the behaviour resting on discipline.
 */
export async function main(argv = process.argv.slice(2), opts = {}) {
  const startedAt = performance.now()
  const elapsed = () => performance.now() - startedAt
  const vaultSecurity = opts.vaultSecurity ?? vaultSecurityWithin
  // The limits of PAIR_LIMITS, or one short one for every request of a test.
  const limit = (ms) => opts.requestTimeoutMs ?? ms
  // FIRST: the code in HOAI_CODE is taken out of the environment before
  // anything else runs, so no child of this pairing (the claude CLI, the PATH
  // step, icacls) inherits it. From here on only `envCode` holds it.
  const { code: envCode, env: shellEnv } = takePairCodeFromEnv(opts.env ?? process.env)
  // Finding E: an inherited BGOS_ASSISTANT_ID decides nothing here. Every step
  // below (the request, the write, the live-safe verdicts) reads this env.
  const inherited = inheritedAssistantId(shellEnv)
  const env = withoutInheritedAssistantId(shellEnv)
  const home = opts.home ?? homedir()
  const platform = opts.platform ?? process.platform
  const fetchImpl = opts.fetchImpl ?? fetch
  // Injected so no test depends on whether the runner gave it a tty. A pairing
  // with no terminal attached is not the owner watching it happen.
  const isInteractive = opts.isInteractive ?? (() => Boolean(process.stdout?.isTTY))
  const { args, errors, notes } = parsePairArgs(argv, { envCode })
  if (args.help) {
    process.stdout.write(USAGE)
    return PAIR_EXIT_CODES.DONE
  }
  if (errors.length > 0) {
    for (const error of errors) console.error(`[bgos-pair] ${error}`)
    process.stdout.write(USAGE)
    return PAIR_EXIT_CODES.UNEXPECTED_ERROR
  }
  for (const note of notes) console.log(`[bgos-pair] ${note}`)
  if (!args.code && args.codeStdin) {
    // The parent wrote the code to standard input. Its text is never printed,
    // not even when it is not a code.
    const line = await readFirstLine(opts.stdin ?? process.stdin)
    args.code = extractPairCode(line)
    if (!args.code) {
      console.error(`[bgos-pair] ${line
        ? `what arrived on standard input (${PAIR_CODE_STDIN_FLAG}) is not a pair code`
        : `no pair code arrived on standard input (${PAIR_CODE_STDIN_FLAG})`}`)
      process.stdout.write(USAGE)
      return PAIR_EXIT_CODES.UNEXPECTED_ERROR
    }
  }

  const apiBase = args.apiBase
  const allowUnpinned = args.allowUnpinned
  const deviceLabel = `${hostname()} (Claude Code)`
  const pairCwd = opts.cwd ?? process.cwd()

  // FIRST, before a single byte goes to the server. Pairing bakes the launch
  // pin into this folder and makes it the agent folder, so pairing from $HOME
  // hands a permissions-skipped agent the whole home directory. The code is one
  // time use and dies in ten minutes, so this refusal has to happen while the
  // code is still worth something: burning it and THEN refusing would be worse
  // than the defect it prevents.
  const cwdVerdict = classifyPairCwd({ cwd: pairCwd, home, platform })
  if (!cwdVerdict.ok) {
    if (!args.allowHome) {
      // A code that came from HOAI_CODE or standard input is not in argv, so
      // the line handed back holds no code; --code-stdin is dropped from it,
      // because pasted into a terminal it would wait for a line.
      const command = pairRerunCommand({
        scriptPath: thisScriptPath(),
        argv: argv.filter((arg) => arg !== PAIR_CODE_STDIN_FLAG),
        env,
      })
      for (const line of pairCwdRefusalLines({
        verdict: cwdVerdict.case,
        cwd: pairCwd,
        home,
        command,
        platform,
      })) {
        console.error(`[bgos-pair] ${line}`)
      }
      if (args.codeSource !== 'argument') {
        console.error(`[bgos-pair] the code is not shown in that line: set ${PAIR_CODE_ENV} to it for the command, or add it to the line.`)
      }
      return PAIR_EXIT_CODES.UNSAFE_FOLDER
    }
    for (const line of pairCwdWarningLines({ verdict: cwdVerdict.case, cwd: pairCwd, platform })) {
      console.log(`[bgos-pair] ${line}`)
    }
  }

  // Resolved BEFORE the exchange: the pinned identity travels IN the exchange
  // body (intended_assistant_id) so the backend's overlap guard judges the
  // pairing against the agent this machine actually serves, not against every
  // Claude pairing on the account.
  const requestedId = resolveRequestedAssistantId({
    argAssistantId: args.assistantId,
    env,
  })
  for (const line of inheritedAssistantIdLines({ inherited, flagId: requestedId })) {
    console.log(`[bgos-pair] ${line}`)
  }
  if (requestedId) {
    console.log(`[bgos-pair] pairing as assistant ${requestedId} (explicitly requested)`)
  }

  // The agent's own signing identity, made (or kept) on this computer before
  // the code is spent: its public half travels in the exchange.
  const security = vaultSecurity(() => PAIR_LIMITS.KEY_READ_MS - elapsed())
  const leftovers = await removeLeftoverKeyFiles(dirname(credentialsPath(home)), undefined, security)
  if (leftovers > 0) {
    console.log(`[bgos-pair] removed ${leftovers} old temporary key file(s) that a stopped run left behind.`)
  }
  const agentIdentity = await agentIdentityForPairing({ home, requestedId, security })

  console.log('[bgos-pair] pairing this computer with your HOAI account...')
  const exchangeOnce = async () => {
    const limitMs = limit(exchangeLimitMs(elapsed()))
    let answer
    try {
      answer = await postJson(
        `${apiBase}/integrations/pair-exchange`,
        buildExchangeBody({
          code: args.code,
          deviceLabel,
          intendedAssistantId: requestedId,
          signingPublicKey: agentIdentity.identityPublic,
        }),
        {},
        fetchImpl,
        limitMs,
      )
    } catch (err) {
      const message = err?.message ?? err
      if (neverSent(err)) return { kind: 'not_sent', message: `could not reach the backend: ${message}` }
      const why = err?.name === 'TimeoutError'
        ? `no answer in ${Math.round(limitMs / 1000)} seconds`
        : `the connection ended before its answer: ${err?.cause?.message ?? message}`
      return { kind: 'in_doubt', message: why }
    }
    const result = classifyExchangeResponse(answer.status, answer.body)
    if (exchangeInDoubt(answer.status, result.kind)) return { kind: 'in_doubt', message: `HTTP ${answer.status} and no usable answer` }
    return { ...result, answer }
  }
  let classified = await exchangeOnce()
  let earlierIsRevoked = false
  if (classified.kind === 'not_sent') {
    console.error(`[bgos-pair] ${classified.message}`)
    console.error('[bgos-pair] check this computer\'s internet connection and try again.')
    return PAIR_EXIT_CODES.UNEXPECTED_ERROR
  }
  if (classified.answer && classified.kind !== 'ok' && mayExchangeAgain(elapsed())) {
    // Finding C: a Retry refused by THIS computer's own pairing for the same
    // agent replaces it and tries the same code once more, never twice. Not
    // when the first answer took so long that the second could not be waited
    // for: the pairing it has still works, so it is not given up for that.
    const replaced = await replaceOwnLivePairing({
      status: classified.answer.status,
      body: classified.answer.body,
      requestedId,
      home,
      apiBase,
      fetchImpl,
      timeoutMs: limit(PAIR_LIMITS.REQUEST_MS),
    })
    if (replaced.replaced) {
      earlierIsRevoked = true
      console.log(
        `[bgos-pair] pairing ${replaced.pairingId} is this computer's own pairing for agent ${replaced.agentId} ` +
          `(from an earlier attempt, in ${replaced.path}); revoked it with its own token and trying the same code again.`,
      )
      // A daemon still running on the revoked pairing does not reload the new
      // credentials file; one click Connect restarts it in its next step
      // (hoai-agent install --always-on). Said for a pairing run by hand
      // (Data's review of bcfd4699, finding 6).
      console.log(
        `[bgos-pair] if agent ${replaced.agentId} is running on this computer, it stays cut off until it restarts ` +
          `(hoai-agent restart --assistant ${replaced.agentId}); one click Connect restarts it for you.`,
      )
      classified = await exchangeOnce()
      if (classified.kind !== 'ok' && classified.kind !== 'in_doubt') {
        console.error(
          `[bgos-pair] the earlier pairing ${replaced.pairingId} is revoked, and the new one was not made. Press Retry in the app for a fresh code.`,
        )
      }
    }
  }
  /** Every end of a pairing that may have used its code and saved nothing (codeUsedLines). */
  const endWithCodeUsed = (what, next) => {
    for (const line of codeUsedLines(what, next)) console.error(`[bgos-pair] ${line}`)
    return PAIR_EXIT_CODES.UNEXPECTED_ERROR
  }
  if (classified.kind === 'in_doubt') return endWithCodeUsed(`HOAI did not confirm this pairing (${classified.message})`)
  if (classified.kind !== 'ok') {
    if (classified.kind === 'expired') {
      console.error('[bgos-pair] that code has expired. Codes last 10 minutes. Get a new one in the HOAI app.')
    } else if (classified.kind === 'denied') {
      console.error('[bgos-pair] the pairing request was denied.')
    } else {
      const message = classified.message ?? classified.kind
      const { status, body } = classified.answer ?? {}
      console.error(`[bgos-pair] ${earlierIsRevoked
        ? `pairing failed: ${message}`
        : refusedLine(message, ownPairingInTheWay({ status, body, requestedId, home, apiBase }))}`)
    }
    return PAIR_EXIT_CODES.SERVER_REFUSED
  }
  const { pairingToken, pairingId, userId } = classified

  const pairId = encodeURIComponent(String(pairingId))

  // Push the catalog so the app's Add-agent screen advances (fires pair_ready).
  // Best effort: the exchange already carried the catalog.
  try {
    await postJson(
      `${apiBase}/integrations/pairings/${pairId}/agent-catalog`,
      buildCatalogBody(),
      { 'X-BGOS-Pairing': pairingToken },
      fetchImpl,
      limit(PAIR_LIMITS.REQUEST_MS),
    )
  } catch {
    // non-fatal: the exchange catalog is enough to bind below.
  }

  // Bind the single Claude agent ourselves. A Claude Code session is one agent,
  // so there is nothing for the user to pick: the pairing token is the account
  // owner, so it can create the bound assistant directly (the bind route is
  // owner scoped and accepts a pairing token). This makes pairing self
  // sufficient on every host, with or without the app watching, and there is
  // exactly one binder so no duplicate assistants.
  try {
    await postJson(
      `${apiBase}/integrations/pairings/${pairId}/assistants`,
      buildCatalogBody(),
      { 'X-BGOS-Pairing': pairingToken },
      fetchImpl,
      limit(PAIR_LIMITS.REQUEST_MS),
    )
  } catch (err) {
    // If binding fails (for example the app already bound), fall through to the
    // poll below, which finds whatever assistant ended up bound. Ordinary
    // output: the first ERROR line is the one the Helper shows, and it has to
    // be the reason when this pairing fails.
    console.log(`[bgos-pair] note: could not bind the agent automatically (${err?.message ?? err}); checking the app...`)
  }

  console.log('[bgos-pair] paired. Adding your agent...')
  let binding = { kind: 'none' }
  let okPolls = 0
  // The owner's first name, for the agent's identity (integrations/me sends
  // it from 2026-10; an older backend sends none and the identity says less).
  let ownerFirstName = ''
  // Injectable ONLY so the not-yet-bound path can be reached in a test. That
  // path (the user who pairs before finishing "Add agent" in the app) sits
  // behind a wall-clock MINUTE of polling, which is why it had no test at all
  // and why the install-cli step could silently skip it. Production never
  // passes this; the default is the value it always had.
  const bindTimeoutMs = Number.isFinite(opts.bindTimeoutMs) ? Number(opts.bindTimeoutMs) : bindWaitMs(elapsed())
  const deadline = Date.now() + bindTimeoutMs
  while (Date.now() < deadline) {
    let me
    try {
      me = await getJson(
        `${apiBase}/integrations/me`,
        { 'X-BGOS-Pairing': pairingToken },
        fetchImpl,
        // The last poll ends with the wait, not a whole request later.
        Math.min(limit(PAIR_LIMITS.REQUEST_MS), Math.max(1, deadline - Date.now())),
      )
    } catch {
      me = { ok: false }
    }
    if (me.ok) {
      okPolls++
      binding = selectAssistantBinding(me.body, requestedId)
      // The daemon's own rule, text only: never "[object Object]".
      ownerFirstName = identityFromMe(me.body, requestedId).ownerFirstName
      if (binding.kind === 'ok' || binding.kind === 'ambiguous') break
      // 'mismatch' keeps polling: the requested binding may still propagate.
    }
    await sleep(1500)
  }

  // From here to the saved credentials the code is used and an agent that was
  // paired before has lost its old token. So no end says that the same line can
  // be run again: it needs a fresh code (endWithCodeUsed).
  if (binding.kind === 'mismatch') {
    const bound = binding.boundIds.map(cleanIdentityName).join(', ')
    return endWithCodeUsed(
      `this pairing was not saved: you asked to pair agent ${binding.requestedId}, but this pairing is for agent ${bound}`,
      'check the id of the agent in the HOAI app, then get a fresh code in HOAI and run the same line with the new code and the right --assistant-id.')
  }
  if (binding.kind === 'ambiguous') {
    const code = endWithCodeUsed(
      'this pairing was not saved: it serves several agents, and none was named',
      'get a fresh code in HOAI and run the same line with the new code and one of these:')
    for (const c of binding.candidates) {
      // Names are typed by people: one plain line of each, by the rule of the agent's identity.
      const name = (typeof c.name === 'string' && cleanIdentityName(c.name)) || cleanIdentityName(c.agent_route)
      console.error(`[bgos-pair]   --assistant-id ${cleanIdentityName(c.assistant_id)}  ${name}`.trimEnd())
    }
    return code
  }
  if (binding.kind === 'none' && requestedId) {
    return okPolls === 0
      ? endWithCodeUsed(`this pairing was not saved: HOAI did not answer when asked for agent ${requestedId}`)
      : endWithCodeUsed(
        `this pairing was not saved: agent ${requestedId} did not appear in HOAI within ${Math.round(bindTimeoutMs / 1000)} s`,
        'finish "Add agent" in the HOAI app, then get a fresh code in HOAI and run the same line with the new code.')
  }

  const assistantId = binding.kind === 'ok' ? binding.assistantId : null
  const creds = buildCredentials({
    backendUrl: apiBase,
    pairingToken,
    pairingId,
    userId,
    assistantId,
    nowIso: new Date().toISOString(),
    // The home is the folder the pin is baked into below, and only when there
    // IS a pin to bake: a pairing with no agent bound yet names no agent, so
    // it names no home either.
    homeDir: assistantId == null ? '' : resolvePath(String(pairCwd ?? '').trim() || process.cwd()),
  })
  // Write per-assistant, dedupe the legacy single-slot file (delete junk or
  // this same agent's stale copy, never another agent's live pairing), then
  // verify the result actually resolves for the intended assistant. Never
  // report success on an unverified or refused write.
  const result = await writeAndVerifyCredentials({ creds, env, home, aclTimeoutMs: aclLimitMs(elapsed()) })
    .catch((err) => ({ ok: false, reason: String(err?.message ?? err) }))
  if (!result.ok) {
    return endWithCodeUsed(
      'this pairing could not be saved on this computer',
      `the reason: ${result.reason}. Put that right, then get a fresh code in HOAI and run the same line with the new code.`)
  }

  // Report what the file ACTUALLY got, not what was intended. On win32 chmod
  // is a no-op, so the old unconditional "(chmod 600)" asserted a protection
  // that had not happened, and a failed ACL now says UNPROTECTED out loud.
  console.log(
    `[bgos-pair] wrote ${result.path} (${describeFileProtection(
      result.protection ?? {},
    )})`,
  )
  if (result.legacyDeduped) {
    // Deduped, and honest about WHAT was removed: "(same agent)" only when the
    // legacy really held this agent's pairing; unreadable junk is named junk.
    console.log(
      result.legacyDedupedHeldSameAgent
        ? `[bgos-pair] removed the stale shared credentials.json (same agent); credentials-${assistantId}.json is now the single source of truth`
        : `[bgos-pair] removed the unreadable shared credentials.json; credentials-${assistantId}.json is now the single source of truth`,
    )
  } else if (result.legacyKeptForOtherAgent) {
    // SAY IT. A tool that silently declines and a tool that never had the
    // condition look identical from the outside, which is how the co-write
    // defect stayed invisible on a twelve-agent host (Mark, 888, 2026-08-06).
    console.log(
      `[bgos-pair] left the shared credentials.json in place: it holds a live pairing for agent ${result.legacyKeptForOtherAgent},`,
    )
    console.log(
      '[bgos-pair] and one shared file cannot hold more than one identity. Each daemon pins BGOS_ASSISTANT_ID instead.',
    )
  }
  // The agent's signing key (agentIdentityForPairing): kept on this computer
  // first, then installed by this pairing's own token. Only for a known agent;
  // with none bound yet the identity is dropped and nothing is installed.
  if (assistantId != null) {
    // Windows access list checks end in time for the install; those after it have the rest. One that runs out
    // before the server was asked changes nothing, and after it the key waits here for the next pairing.
    let keepFree = PAIR_LIMITS.INSTALL_MS
    const installed = await installAgentIdentity({
      home, assistantId, identity: agentIdentity, apiBase, pairingId, pairingToken, fetchImpl,
      timeoutMs: limit(PAIR_LIMITS.REQUEST_MS),
      lock: { waitMs: keyLockWaitMs(elapsed()) },
      security: vaultSecurity(() => PAIR_LIMITS.TOTAL_MS - keepFree - elapsed()),
      onAsk: () => { keepFree = 0 },
    })
    if (installed.aside) console.error(`[bgos-pair] ${asideLine(installed.aside, String(assistantId))}`)
    const line = `[bgos-pair] ${agentIdentityLine(installed, String(assistantId))}`
    if (installed.kind === 'installed') console.log(line)
    else console.error(line)
  } else {
    console.error('[bgos-pair] note: no agent is bound yet, so no signing key was installed; for connected apps, once the agent exists, ask the owner to change its key in HOAI.')
  }
  // Finding A (board row 05893eed): the one click Connect script's `claude
  // plugin install hoai@hoai` answers "already installed" for ANY installed
  // version, so a MacBook with 0.31.0 kept it, and the doctor that runs next
  // started a copy too old to have its launch shim. This command IS the
  // version the app expects (Connect runs it through npx from the plugin's
  // repository), so an older marketplace install is brought up to it here,
  // after the pairing is saved (the code is spent, so a slow network cannot
  // cost it) and before the doctor reads installed_plugins.json. Never fatal:
  // a failure is printed with the two commands to run, and the doctor still
  // judges the result. Not for a background caller (--no-install-cli: the
  // watcher has its own update sweep) or --no-plugin-update.
  if (!args.noInstallCli && !args.noPluginUpdate) {
    try {
      const refreshed = await refreshInstalledPlugin({
        expectedVersion: PLUGIN_VERSION,
        configDir: claudeConfigDir({ env, home }),
        env,
        runClaude: (cliArgs) => runClaudeCli(cliArgs, { env, ...(opts.claudeRunner ? { runner: opts.claudeRunner } : {}) }),
      })
      for (const line of refreshReportLines(refreshed, PLUGIN_VERSION)) {
        if (refreshed.kind === 'failed') console.error(`[bgos-pair] ${line}`)
        else console.log(`[bgos-pair] ${line}`)
      }
    } catch (err) {
      console.error(`[bgos-pair] note: could not check the installed hoai plugin's version (${err?.message ?? err}).`)
    }
  }

  // Put `hoai` on the USER'S OWN PATH, as the last step of pairing, on EVERY
  // path where the pairing itself succeeded.
  //
  // Claude Code injects a plugin's bin/ into its own session PATH, so after a
  // marketplace install `hoai` resolves inside Claude Code and answers
  // command not found in the terminal the person actually types in. The only
  // thing that fixes that is installWrapper, via installHoaiCli, and nothing
  // on the plugin-install path had ever called it: pairing merely mentioned
  // it, in a conditional footnote printed under a line declaring setup
  // complete, and charged a full npx round trip to anyone who did read it.
  // Doing beats describing.
  //
  // WHY IT IS A CLOSURE CALLED THREE TIMES (2026-09-21). The first cut of this
  // put the call inside the `else` of `if (assistantId == null)` and after the
  // PIN_REQUIRED early return, so TWO successful pairings never reached it:
  // the user who pairs before finishing "Add agent" in the app, and the
  // multi-agent host that exits 3. Both got exit codes that mean "your
  // credentials are written", both were told to go run something, and both
  // were left in exactly the pre-fix state with no `hoai` and no fallback line
  // on screen either. A step that only runs on the happiest path is not the
  // last step of pairing. It does NOT run on a path that failed outright
  // (a refused exchange, an unwritten credentials file): nothing was paired
  // there, so there is nothing to put a command on PATH for.
  //
  // Never fatal, anywhere: a shim that could not be written is a printed note,
  // not a failed pairing (the same rule runSetup's step 3 follows). Idempotent,
  // so a re-pair simply repairs the shim: the PATH line is guarded by a
  // '.local/bin' needle and the symlink is replaced rather than duplicated.
  //
  // `withFallback` prints the npx line right here on the two paths that do NOT
  // end in the restart block, because restartInstructions is what carries that
  // fallback on the DONE path and printing it twice there would be noise.
  const installCliOnce = async ({ withFallback = false } = {}) => {
    // ASK OR ANNOUNCE, NEVER SILENTLY REPLACE (KC's ruling, 2026-09-21).
    //
    // This step writes <home>/.local/bin and appends a PATH line to the
    // owner's shell profiles. That is right on the INTERACTIVE path, where the
    // owner asked for it and is watching it happen. It is wrong from a
    // background daemon: the watcher's create-agent job pairs with nobody at a
    // terminal, `hoai` already repairs its own launch so a daemon editing
    // dotfiles buys little, and on a machine whose shell profiles are
    // generated (nix home-manager, a managed image) the write fails or is
    // reverted on the next rebuild with the only record in a scrubbed log.
    // The cost is trust, and it is not worth it.
    //
    // Two ways to be told: --no-install-cli, which that caller passes
    // explicitly, and the absence of a terminal, which is the same answer for
    // any future non-interactive caller that nobody remembered to update.
    // Skipping is never silent: the remedy is one line and it is printed.
    //
    // WHY THE TTY CHECK COSTS NOTHING, checked before it was added. The two
    // automated paths that reach pairing already install the shim themselves,
    // so skipping here loses nothing on either: bin/hoai-bootstrap.sh
    // symlinks ~/.local/bin/hoai in its own right, and `hoai setup` runs
    // install-cli as its step 3 of 4, before it ever spawns this script. The
    // path that genuinely depends on this call is a person typing bgos-pair
    // or `hoai pair` in their own terminal, and that is a tty. Do not "fix"
    // this by dropping the check.
    if (args.noInstallCli || !isInteractive()) {
      console.log(
        '[bgos-pair] leaving your PATH alone ' +
          (args.noInstallCli
            ? '(--no-install-cli was passed, so this is not the owner at a terminal).'
            : '(no terminal is attached, so nobody is here to have asked for it).'),
      )
      console.log('[bgos-pair] to put the hoai command on your PATH yourself, run this once:')
      console.log(`[bgos-pair]   npx --yes --package ${PLUGIN_PACKAGE_REF} hoai install-cli`)
      return null
    }
    const installCli = opts.installCliImpl ?? installHoaiCli
    let cliInstall = null
    try {
      const scriptPath = thisScriptPath()
      cliInstall = await installCli({
        platform,
        env,
        home,
        scriptDir: scriptPath ? dirname(scriptPath) : '',
        print: (line) => console.log(line),
      })
    } catch (err) {
      console.error(
        `[bgos-pair] note: could not install the hoai command (${err?.message ?? err}); ` +
          'the fallback below still works.',
      )
      cliInstall = null
    }
    if (cliInstall?.ok && cliInstall.binDir) {
      console.log(`[bgos-pair] the hoai command is on your PATH now (${cliInstall.binDir}).`)
    } else {
      console.log('[bgos-pair] the hoai command could NOT be installed automatically.')
      if (withFallback) {
        console.log('[bgos-pair] run this once, then open a new terminal:')
        console.log(`[bgos-pair]   npx --yes --package ${PLUGIN_PACKAGE_REF} hoai install-cli`)
      }
    }
    return cliInstall
  }

  if (assistantId == null) {
    console.log('[bgos-pair] paired, but no agent is bound yet. Finish "Add agent" in the HOAI app,')
    console.log('[bgos-pair] then start Claude Code with the HOAI channel and it will pick up the binding.')
    // The pairing SUCCEEDED; only the binding is outstanding. The line above
    // sends the user back to the app and then to a terminal, so the command
    // they will need has to exist by then.
    await installCliOnce({ withFallback: true })
  } else {
    console.log(`[bgos-pair] verified: this file resolves to assistant ${assistantId}.`)
    // Who this agent is (lib/agent-identity.mjs), written NOW so it exists
    // before the agent's first launch: the CLI records a conversation's system
    // prompt on its first request, and the launcher hands this file to every
    // session as --append-system-prompt-file. Never in the agent's own folder,
    // and never fatal: without it the agent starts exactly as before.
    const identityDir = agentStateDir(home, assistantId) ?? ''
    const identity = writeAgentIdentity({ stateDir: identityDir, name: binding.name, ownerFirstName })
    if (identity === 'written' || identity === 'reformatted') {
      console.log(`[bgos-pair] wrote ${identityFilePath(identityDir)} (every session this agent starts is told its own name)`)
    } else if (identity === 'unchanged') {
      console.log(`[bgos-pair] ${identityFilePath(identityDir)} already says who this agent is; left as it is`)
    } else if (identity === 'skipped') {
      console.log('[bgos-pair] note: the app sent no name for this agent, so it starts without an identity file.')
    } else {
      console.error(`[bgos-pair] note: could not write ${identityFilePath(identityDir)}; the agent starts without it.`)
    }
    // Bake the launch-folder auto-pin so a bare launch from THIS folder
    // self-resolves this identity with no env var (server.ts reads the folder
    // pin). Best effort: never fail a completed pairing on a bake hiccup.
    try {
      const baked = await bakeLaunchPin({ cwd: pairCwd, assistantId })
      if (baked.folderPinWritten) {
        console.log(
          `[bgos-pair] baked ${baked.folderPinPath} (launch this agent from this folder and it self-resolves as assistant ${assistantId}, no env var needed)`,
        )
      }
      if (baked.mcpUpdated) {
        console.log(
          `[bgos-pair] set BGOS_ASSISTANT_ID=${assistantId} in ${baked.mcpPath} (bgos server env)`,
        )
      }
    } catch (err) {
      console.error(
        `[bgos-pair] note: could not bake the launch-folder pin (${err?.message ?? err}); set BGOS_ASSISTANT_ID=${assistantId} in this agent's environment yourself.`,
      )
    }
    // Pre-seed Claude Code's one-time prompts for the folder we just pinned.
    //
    // WHY PAIRING DOES THIS. The line printed a few lines below tells the user
    // to run `hoai` in this folder, and until now nothing on that path had ever
    // seeded the trust dialog: preseedClaudeTrust's only production caller was
    // the watcher's create-agent job, which a hand-paired machine never runs.
    // So the very next thing the user was told to do stopped on a full-screen
    // question that the whole preseed mechanism exists to remove.
    //
    // Best effort, loudly: the pairing itself is already written and verified,
    // so a settings file we could not write is a note, never a failure. Saying
    // it out loud matters because the symptom it predicts (a launch that stops
    // on a one-time prompt) otherwise looks like the agent hanging.
    try {
      const seeded = preseedClaudeTrust({
        configDir: claudeConfigDir({ env, home }),
        cwd: pairCwd,
        env,
        home,
      })
      console.log(
        `[bgos-pair] pre-seeded Claude Code's one-time prompts for ${pairCwd} ` +
          `(trust in ${seeded.configPath}, bypass warning in ${seeded.settingsPath}), ` +
          'so the launch below does not stop on a first-run question.',
      )
    } catch (err) {
      console.error(
        `[bgos-pair] note: could not pre-seed the one-time prompts (${err?.message ?? err}); ` +
          'the first launch may stop on the folder-trust or first-run question. Answer it once and it stays answered.',
      )
    }
    // Verify the baked state ON DISK: a pin that provably resolves from this
    // folder makes the pairing live-safe for an agent launched here (which is
    // how one-click and the hoai alias launch it), and the verdict below must
    // honor it (2026-08-23: on a ten-agent host the env-pin-only verdict
    // exited 3, the one-click script read pair-failed, and the retry bounced
    // off the live first pairing).
    const folderPinLiveSafe = launchFolderLiveSafe({
      cwd: pairCwd,
      assistantId,
      env,
      home,
    })
    if (result.needsEnvPin) {
      if (folderPinLiveSafe) {
        console.log(
          `[bgos-pair] live-safe via the launch-folder pin: an agent launched from ${pairCwd} ` +
            `resolves this pairing with no env var. Launching from any OTHER folder still needs ` +
            `BGOS_ASSISTANT_ID=${assistantId} (or BGOS_CREDENTIALS_PATH=${result.path}).`,
        )
      } else {
        console.log(
          `[bgos-pair] REQUIRED: set BGOS_ASSISTANT_ID=${assistantId} ` +
            `(or BGOS_CREDENTIALS_PATH=${result.path}) in this agent's environment. ` +
            `Without it the daemon reads ${result.realEnvPath}, which belongs to a different pairing.`,
        )
      }
    }
    // The pairing is only a success if the daemon can actually find it. On a
    // host serving other agents, an unpinned pairing resolves to one of THEIR
    // files at the next restart, so saying "done" and exiting 0 would be a
    // false claim rather than a warning. A VERIFIED launch-folder pin counts
    // as found (see pairExitCode).
    const otherAgentCount = otherPerAssistantIds(home, assistantId).length
    const code = pairExitCode({
      needsEnvPin: result.needsEnvPin,
      otherAgentCount,
      allowUnpinned,
      folderPinLiveSafe,
    })
    if (code !== PAIR_EXIT_CODES.DONE) {
      // Exit 3 is "paired but not live-safe", not "pairing failed": the
      // credentials file is written and verified and only the environment pin
      // is missing. The user is about to go set that pin and then run `hoai`,
      // so the command goes on PATH here too. It runs BEFORE the refusal so
      // the thing they must act on is the last line on screen.
      await installCliOnce({ withFallback: true })
      console.error(
        `[bgos-pair] NOT DONE: this host serves ${otherAgentCount} other agent(s) and this ` +
          `pairing is not pinned, so the daemon would read ${result.realEnvPath} instead of the ` +
          `file just written. The pairing itself is saved, so do not pair again: set the environment ` +
          `variable above, then start the agent. (--allow-unpinned skips this check when you set it yourself.)`,
      )
      return code
    }
    // LAST, after the pairing is written, verified and baked. No fallback line
    // from the helper here: the restart block below reports the outcome and
    // carries the npx fallback itself.
    const cliInstall = await installCliOnce()

    console.log('[bgos-pair] done. To go live,')
    // Detect HOW this plugin is installed so the restart line names the ONE
    // launch command this install actually needs (the wrong spec drops every
    // inbound message silently, 2026-08-21). Evidence, not guesswork: the
    // REAL path of this script plus the live process env, never the injected
    // test env, because the install method is a property of this process, not
    // of the pairing. Detection must never crash a completed pairing; any
    // surprise falls back to the honest both-forms text.
    let detection = null
    try {
      detection = detectInstallMethod({
        scriptPath: fileURLToPath(import.meta.url),
        env: process.env,
      })
    } catch {
      detection = null
    }
    for (const line of restartInstructions(detection, cliInstall)) {
      console.log(`[bgos-pair] ${line}`)
    }
    return PAIR_EXIT_CODES.DONE
  }
  return PAIR_EXIT_CODES.DONE
}

/**
 * True when this file is the process entry point. Compares REAL paths on both
 * sides so a symlinked bin (npm/npx puts a shim in node_modules/.bin, and paths
 * under /tmp resolve through /private/tmp on macOS) still runs main(); a plain
 * href compare would fail those and silently do nothing.
 */
export function isRunAsMain(argv1 = process.argv[1], moduleUrl = import.meta.url) {
  if (typeof argv1 !== 'string') return false
  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(argv1)
  } catch {
    return moduleUrl === pathToFileURL(argv1).href
  }
}

if (isRunAsMain()) {
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((err) => {
      console.error(`[bgos-pair] fatal: ${err?.message ?? err}`)
      process.exitCode = PAIR_EXIT_CODES.UNEXPECTED_ERROR
    })
}
