/**
 * vault-host: this agent machine's half of the HOAI agent vault contract
 * (capability canon, "Agent vault"; request and fill).
 *
 * WHAT IT HOLDS. One owner-only file, <agent state>/vault/vault-host.json:
 *   - hostSeed: an Ed25519 host key generated here on first use. Its standard
 *     Montgomery form (RFC 7748 scalar from SHA-512 of the seed) is the X25519
 *     host encryption key the contract registers, so the owner's devices can
 *     wrap item keys to this machine and nothing else.
 *   - signingSecret / identityPublic: the agent's own Ed25519 BGOS-A2A
 *     identity. Pairing makes it on this machine and its pair code carries the
 *     public half (bin/bgos-pair.mjs agentIdentityForPairing); the
 *     vault zero setup (lib/vault-host-auto.mjs) and an owner minted key at
 *     this machine's terminal (bin/hoai-vault-host.mjs) are the other ways in.
 *     Never generated or accepted from a tool call.
 *   - registration: what the server accepted at POST .../host-key.
 *   - pin: the owner's confirmation, typed at this machine's terminal, that
 *     they compared the fingerprint and pinned this host in HOAI.
 *   - ownerAccount: the owner's vault account key, confirmed by the owner at
 *     this machine's terminal (anchorOwnerAccount). Never taken from the server.
 *   - fillTrust: per user, the vault account key their last fill that passed
 *     every check verified against (the owner's confirmed key, or the key the
 *     owner's signed people list gives for a person), the highest state revision verified (an older state is a
 *     rollback) and the owner approvals already used, for the fills this host
 *     makes for a person (lib/agent-host-vault-fill.mjs).
 *
 * RULES FROM THE CONTRACT, ENFORCED HERE.
 *   - The host-key proof is an Ed25519 signature by the agent identity over
 *     UTF-8 JSON ["hoai-vault-host-key-v1",ownerId,assistantId,publicKey].
 *   - Every agent call carries X-BGOS-Pairing and the four BGOS-A2A-V1
 *     headers over the exact body bytes, with the route's agent as source and
 *     target.
 *   - The fill intent is signed by the agent identity over UTF-8 JSON
 *     ["hoai-vault-fill-v1",ownerId,assistantId,vaultAssistantId,vaultId,
 *     itemId,revision,sessionId,tabId,origin,nonce,expiresAt].
 *   - The fingerprint (SHA-256 of JSON [identityPublic,publicKey], ten bytes,
 *     five groups of four hex digits) is written only to a local TTY. It never
 *     goes into a tool result, a pipe, a log or chat: the server can rewrite a
 *     chat message, so only this machine's own display is a comparison channel.
 *   - Errors carry a fixed VAULT_* code and never echo a response body.
 *
 * Plain JavaScript, node builtins only, so the daemon (bun) and the terminal
 * command (node) share it. No em or en dashes in this file.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign,
  verify,
} from 'node:crypto'
import * as nodeFs from 'node:fs'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { childLimit, pause, timeLimit, wholeMs } from './whole-ms.mjs'

export const VAULT_HOST_FILE_NAME = 'vault-host.json'
/** Beside it: identities pairing offered and HOAI has not answered for (readPendingIdentities). */
export const VAULT_PENDING_FILE_NAME = 'vault-host.pending.json'
/** The folder inside the agent state folder that holds only the host file. */
export const VAULT_HOST_DIR_NAME = 'vault'
/** Longest fill intent life: the server allows 60 s plus 5 s of clock skew. */
export const FILL_INTENT_TTL_MS = 55_000
const RESPONSE_MAX_BYTES = 1_000_000
const REQUEST_TIMEOUT_MS = 15_000

const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')

/** A failure with a fixed code. The message never carries a value, key or body. */
export class VaultError extends Error {
  constructor(code, message, status) {
    super(message && message !== code ? `${code}: ${message}` : code)
    this.code = code
    if (status !== undefined) this.status = status
  }
}
const fail = (code, message, status) => new VaultError(code, message, status)

/** The vault folder for an agent state folder (~/.bgos-agent/<id>). */
export function vaultHostDir(agentStateDir) {
  return join(agentStateDir, VAULT_HOST_DIR_NAME)
}

// -- Owner-only storage ---------------------------------------------------------

const WINDOWS_REPAIR = 'In File Explorer, open Properties > Security > Advanced for the vault folder and key file, set yourself as owner, disable inheritance, and remove access for every other account. Then remove the exposed keys and run hoai vault-host again.'
const exposed = () => fail('VAULT_HOST_KEY_EXPOSED', WINDOWS_REPAIR)

// A cold or busy Windows PC takes seconds to start PowerShell (4 to 6 measured on a new Windows 11 install, more at
// sign in), so the limit is generous and a run that was cut off is tried once more.
const ACL_TIMEOUT_MS = 30_000

// Paths pass as data in an environment variable, never interpolated into PowerShell.
// Only ACL metadata can leave this subprocess. Key bytes are never read here.
function windowsAclCommand(path, script, execFileImpl = execFile, timeoutMs = ACL_TIMEOUT_MS) {
  const once = () => new Promise((resolve, reject) => {
    const limit = wholeMs(typeof timeoutMs === 'function' ? Math.min(ACL_TIMEOUT_MS, timeoutMs()) : timeoutMs)
    // Nothing left of a pairing's time: nothing is started (a limit of 0 would mean no limit).
    if (limit === 0) return reject(Object.assign(exposed(), { couldNotRun: true }))
    execFileImpl('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference = 'Stop'; $p = $env:HOAI_VAULT_ACL_PATH; $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User; " + script], {
      env: { ...process.env, HOAI_VAULT_ACL_PATH: path }, encoding: 'utf8', windowsHide: true,
      timeout: childLimit(limit), maxBuffer: 1024 * 1024, shell: false,
    }, (error, stdout) => {
      // Cut off at the time limit, or never started: PowerShell said nothing about the access list.
      if (error) reject(Object.assign(exposed(), { couldNotRun: error.killed === true || typeof error.code === 'string' }))
      else resolve(stdout)
    })
  })
  return once().catch((error) => {
    if (!error.couldNotRun) throw error
    return once()
  })
}

// What the access list of $p says, as JSON. Shared by the read and by the protect, which reads back in the same run.
const ACL_AS_JSON = `
    $acl = Get-Acl -LiteralPath $p;
    $rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | ForEach-Object {
      @{ sid = $_.IdentityReference.Value; type = $_.AccessControlType.ToString(); rights = [int]$_.FileSystemRights }
    });
    @{ ownerSid = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value;
       userSid = $sid.Value; protected = $acl.AreAccessRulesProtected; entries = $rules } | ConvertTo-Json -Depth 4 -Compress;
  `

async function readWindowsAcl(path, command = windowsAclCommand) {
  return JSON.parse(await command(path, ACL_AS_JSON))
}

/** The access lists of several paths from ONE PowerShell, in their order: one line of JSON each. No Windows path holds a line break. */
async function readWindowsAcls(paths, command) {
  const out = await command(paths.join('\n'), `foreach ($p in $p.Split([char]10)) { ${ACL_AS_JSON} }`)
  return String(out).split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line))
}

/** Protects the path and returns the access list read back by the same PowerShell, or undefined when it printed none. */
async function restrictWindowsAcl(path, command = windowsAclCommand) {
  const out = await command(path, `
    $item = Get-Item -LiteralPath $p -Force;
    if ($item.PSIsContainer) {
      $acl = New-Object System.Security.AccessControl.DirectorySecurity;
      $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow');
    } else {
      $acl = New-Object System.Security.AccessControl.FileSecurity;
      $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'Allow');
    }
    $acl.SetOwner($sid); $acl.SetAccessRuleProtection($true, $false); $acl.AddAccessRule($rule);
    Set-Acl -LiteralPath $p -AclObject $acl;
  ` + ACL_AS_JSON)
  try { return JSON.parse(out) } catch { return undefined }
}

/**
 * Injectable ACL IO lets every OS exercise the same fail-closed Windows guard.
 * `timeoutMs` is the limit of one PowerShell start, or a function that says
 * how much time is left for all of them (a pairing has only so much).
 *
 * @param {{ execFileImpl?: typeof execFile, timeoutMs?: number | (() => number) }} [options]
 */
export function createWindowsVaultSecurity({ execFileImpl = execFile, timeoutMs = ACL_TIMEOUT_MS } = {}) {
  const command = (path, script) => windowsAclCommand(path, script, execFileImpl, timeoutMs)
  return {
    platform: 'win32',
    readWindowsAcl: path => readWindowsAcl(path, command),
    readWindowsAcls: paths => readWindowsAcls(paths, command),
    restrictWindowsAcl: path => restrictWindowsAcl(path, command),
  }
}

/** This computer's own checks, with all of their PowerShell starts inside the time `leftMs` says is left. @param {() => number} leftMs */
export const vaultSecurityWithin = (leftMs) => ({ ...createWindowsVaultSecurity({ timeoutMs: leftMs }), platform: process.platform })

/**
 * `readWindowsAcls`, when there is one, answers for several paths at once.
 * @typedef {{ platform: string, readWindowsAcl: (path: string) => any,
 *   readWindowsAcls?: (paths: string[]) => any,
 *   restrictWindowsAcl: (path: string) => unknown }} VaultSecurity
 */
// Constructing readers is inert. Only an explicit storage operation starts a process.
/** @type {VaultSecurity} */
const defaultSecurity = { ...createWindowsVaultSecurity(), platform: process.platform }

/** An access list that names only the current account, owned by it and protected. */
const aclOwnerOnly = (acl) => Boolean(acl && typeof acl.userSid === 'string' && /^S-1-/.test(acl.userSid) &&
  acl.ownerSid === acl.userSid && acl.protected === true && Array.isArray(acl.entries) &&
  acl.entries.length > 0 && acl.entries.some(rule => rule.type === 'Allow' && rule.sid === acl.userSid && rule.rights > 0) &&
  acl.entries.every(rule => rule && typeof rule.sid === 'string' && Number.isInteger(rule.rights) && rule.rights > 0 &&
    (rule.type === 'Deny' || (rule.type === 'Allow' && rule.sid === acl.userSid))))

async function ownerOnly(path, fs, security = defaultSecurity) {
  const st = fs.lstatSync(path)
  if (st.isSymbolicLink()) return false
  if (security.platform === 'win32') {
    try {
      return aclOwnerOnly(await security.readWindowsAcl(path))
    } catch { return false }
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return false
  return (st.mode & 0o077) === 0
}

/** ownerOnly for the vault folder and a file in it: one PowerShell for both on Windows. */
async function bothOwnerOnly(dir, path, fs, security) {
  if (security.platform !== 'win32' || !security.readWindowsAcls) {
    return (await ownerOnly(dir, fs, security)) && (await ownerOnly(path, fs, security))
  }
  if (fs.lstatSync(dir).isSymbolicLink() || fs.lstatSync(path).isSymbolicLink()) return false
  try {
    const acls = await security.readWindowsAcls([dir, path])
    return acls.length === 2 && acls.every(aclOwnerOnly)
  } catch { return false }
}

/**
 * What is KNOWN about one path, for the zero setup self repair. `ownerOnly`
 * fails closed (anything it cannot prove private is refused), which is right
 * for reading a key and wrong for deleting one: a slow PowerShell or a file
 * that belongs to another account is not proof that a key was exposed.
 * 'exposed' only when the protection was read and it does name someone else.
 */
async function exposureOf(path, fs, security) {
  let st
  try { st = fs.lstatSync(path) } catch { return 'missing' }
  if (st.isSymbolicLink()) return 'unknown'
  if (security.platform === 'win32') {
    let acl
    try { acl = await security.readWindowsAcl(path) } catch { return 'unknown' }
    if (!acl || typeof acl.userSid !== 'string' || !/^S-1-/.test(acl.userSid) || typeof acl.ownerSid !== 'string' || !Array.isArray(acl.entries)) return 'unknown'
    return aclOwnerOnly(acl) ? 'private' : 'exposed'
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return 'unknown'
  return (st.mode & 0o077) === 0 ? 'private' : 'exposed'
}

/** 'private' | 'exposed' | 'unknown' for the vault folder and its key file together. */
export async function hostKeyExposure(dir, fs = nodeFs, security = defaultSecurity) {
  const folder = await exposureOf(dir, fs, security)
  const file = await exposureOf(join(dir, VAULT_HOST_FILE_NAME), fs, security)
  if (folder === 'unknown' || file === 'unknown') return 'unknown'
  return folder === 'exposed' || file === 'exposed' ? 'exposed' : 'private'
}

async function restrict(path, fs, mode, security) {
  if (security.platform === 'win32') {
    let acl
    try { acl = await security.restrictWindowsAcl(path) } catch { throw exposed() }
    // The PowerShell that set the access list read it back too: one start, not two. A reader that returns
    // nothing (an injected one, or a garbled answer) gets the separate read as before.
    const ok = acl && typeof acl === 'object'
      ? !fs.lstatSync(path).isSymbolicLink() && aclOwnerOnly(acl)
      : await ownerOnly(path, fs, security)
    if (!ok) throw exposed()
  } else fs.chmodSync(path, mode)
}

async function ensureDir(dir, fs, security) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    await restrict(dir, fs, 0o700, security)
    // On Windows the protect just read the access list back and refused anything not owner only.
    if (security.platform === 'win32') return
  }
  if (!(await ownerOnly(dir, fs, security))) throw security.platform === 'win32' ? exposed() : fail('VAULT_HOST_KEY_EXPOSED', 'The vault host folder is readable by other users. Remove it and run hoai vault-host again.')
}

/** Write atomically. Protect an empty temporary file before writing any key. */
async function writeRecord(dir, record, fs, create = false, security = defaultSecurity, name = VAULT_HOST_FILE_NAME) {
  await ensureDir(dir, fs, security)
  const path = join(dir, name)
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`
  let fd
  try {
    fd = fs.openSync(tmp, 'wx', 0o600)
    await restrict(tmp, fs, 0o600, security)
    fs.writeFileSync(fd, `${JSON.stringify(record, null, 2)}\n`)
    fs.closeSync(fd)
    fd = undefined
    if (!create) fs.renameSync(tmp, path)
    else {
      try { fs.linkSync(tmp, path) } catch (error) {
        if (error?.code === 'EEXIST') return false
        throw error
      }
    }
    if (!(await bothOwnerOnly(dir, path, fs, security))) throw exposed()
    return true
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd) } catch {} }
    try { fs.unlinkSync(tmp) } catch {}
  }
}

/** The same atomic owner-only write, for the zero setup module (lib/vault-host-auto.mjs). */
export async function writeHostRecord(dir, record, fs = nodeFs, security = defaultSecurity) {
  await writeRecord(dir, record, fs, false, security)
}

/**
 * Identities pairing offered to HOAI and has no answer for yet
 * (bin/bgos-pair.mjs installAgentIdentity), oldest first. They wait in a file
 * of their own beside the record, with the same owner only protection, so a
 * crash or a lost answer after HOAI installed one cannot lose its private
 * half, and the record with the owner's pin is not touched meanwhile. Writing
 * it also proves the folder takes a key before HOAI is asked for anything.
 *
 * Empty when there is none or the file cannot be used. Throws when this
 * computer cannot tell whether the file is private (a slow PowerShell), so
 * nothing is written over a key that may be the installed one.
 *
 * @param {string} dir
 * @param {number | string} assistantId
 * @param {typeof nodeFs} [fs]
 * @param {VaultSecurity} [security]
 * @returns {Promise<Array<{ secret: string, identityPublic: string }>>}
 */
export async function readPendingIdentities(dir, assistantId, fs = nodeFs, security = defaultSecurity) {
  return (await readPending(dir, assistantId, fs, security)).identities
}

/** The waiting identities, or `unusable`: what is wrong with the file that holds them, for the line pairing prints. */
async function readPending(dir, assistantId, fs, security) {
  const path = join(dir, VAULT_PENDING_FILE_NAME)
  const unusable = (problem) => ({ identities: [], unusable: problem })
  const exposure = await exposureOf(path, fs, security)
  if (exposure === 'missing') return { identities: [] }
  if (exposure === 'unknown') throw exposed()
  if (exposure !== 'private') return unusable('can be read by other users')
  let parsed
  try { parsed = JSON.parse(fs.readFileSync(path, 'utf8')) } catch { return unusable('is damaged') }
  if (parsed?.version !== 1 || !Array.isArray(parsed.identities) ||
    !parsed.identities.every((i) => typeof i?.secret === 'string' && typeof i?.identityPublic === 'string')) return unusable('is damaged')
  if (String(parsed.assistantId) !== String(assistantId)) return unusable('holds another agent\'s keys')
  return { identities: parsed.identities }
}

/**
 * The same, for the one run that is about to write the file (pairing, under
 * the set up lock). A file that cannot be used may hold the only copy of a key
 * HOAI installed, so it is moved aside, made private and named in `aside`,
 * never written over or removed. It never takes the name of a file that is
 * there already, and `open` says that it could not be made private. Throws
 * when it cannot be moved.
 *
 * @param {string} dir
 * @param {number | string} assistantId
 * @param {typeof nodeFs} [fs]
 * @param {VaultSecurity} [security]
 * @returns {Promise<{ identities: Array<{ secret: string, identityPublic: string }>, aside?: { from: string, to: string, problem: string, open?: true } }>}
 */
export async function takePendingIdentities(dir, assistantId, fs = nodeFs, security = defaultSecurity) {
  const { identities, unusable } = await readPending(dir, assistantId, fs, security)
  if (!unusable) return { identities }
  const from = join(dir, VAULT_PENDING_FILE_NAME)
  // A rename replaces what is there, so the first free name from now on (only the run with the set up lock is here).
  let at = Date.now()
  const asideAt = () => `${from}.${at}.aside`
  const taken = () => {
    try { fs.lstatSync(asideAt()); return true } catch (error) {
      if (error?.code === 'ENOENT') return false
      throw error
    }
  }
  while (taken()) at++
  const to = asideAt()
  fs.renameSync(from, to)
  let open = false
  try { await restrict(to, fs, 0o600, security) } catch { open = (await exposureOf(to, fs, security)) !== 'private' }
  return { identities: [], aside: { from, to, problem: unusable, ...(open ? { open } : {}) } }
}

/** The temporary files of writeRecord: the host file's and the waiting file's, with its process number and UUID. */
const TEMP_FILE = /^vault-host(?:\.pending)?\.json\.\d+\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/
/** No write lasts this long: a temporary file this old was left by a run that was killed. */
const TEMP_FILE_MAX_AGE_MS = 60 * 60_000

/**
 * Remove the temporary key files killed runs left behind, for every agent in
 * `stateRoot` (~/.bgos-agent): some hold a private key, and nothing else ever
 * removes them. Only writeRecord's exact names, only regular files in real
 * folders (no link is followed), only an hour old and only this user's. On
 * Windows the owner is read from the access lists, with one PowerShell start
 * and only when there is something to remove. Returns how many; never throws.
 *
 * @param {string} stateRoot
 * @param {typeof nodeFs} [fs]
 * @param {VaultSecurity} [security]
 * @returns {Promise<number>}
 */
export async function removeLeftoverKeyFiles(stateRoot, fs = nodeFs, security = defaultSecurity) {
  const entries = (dir) => {
    try { return fs.lstatSync(dir).isDirectory() ? fs.readdirSync(dir) : [] } catch { return [] }
  }
  const win32 = security.platform === 'win32'
  let old = []
  for (const id of entries(stateRoot)) {
    if (!/^[1-9]\d*$/.test(id) || !entries(join(stateRoot, id)).includes(VAULT_HOST_DIR_NAME)) continue
    const dir = vaultHostDir(join(stateRoot, id))
    for (const name of entries(dir)) {
      if (!TEMP_FILE.test(name)) continue
      const path = join(dir, name)
      try {
        const st = fs.lstatSync(path)
        const mine = win32 || typeof process.getuid !== 'function' || st.uid === process.getuid()
        if (st.isFile() && mine && Date.now() - st.mtimeMs > TEMP_FILE_MAX_AGE_MS) old.push(path)
      } catch {}
    }
  }
  if (win32 && old.length > 0) {
    let acls = []
    try { acls = await (security.readWindowsAcls?.(old) ?? Promise.all(old.map(security.readWindowsAcl))) } catch {}
    old = old.filter((_path, i) => /^S-1-/.test(acls[i]?.userSid) && acls[i].ownerSid === acls[i].userSid)
  }
  let removed = 0
  for (const path of old) { try { fs.unlinkSync(path); removed++ } catch {} }
  return removed
}

/**
 * The same atomic owner only write for the waiting identities. None left removes the file.
 *
 * @param {string} dir
 * @param {number | string} assistantId
 * @param {Array<{ secret: string, identityPublic: string }>} identities
 * @param {typeof nodeFs} [fs]
 * @param {VaultSecurity} [security]
 */
export async function writePendingIdentities(dir, assistantId, identities, fs = nodeFs, security = defaultSecurity) {
  if (identities.length === 0) {
    fs.rmSync(join(dir, VAULT_PENDING_FILE_NAME), { force: true })
    return
  }
  await writeRecord(dir, { version: 1, assistantId: Number(assistantId), identities }, fs, false, security, VAULT_PENDING_FILE_NAME)
}

/** Best effort: make an existing vault folder private to this account again. */
export async function tightenHostDir(dir, fs = nodeFs, security = defaultSecurity) {
  try { await restrict(dir, fs, 0o700, security) } catch {}
}

/** Refuse exposed directories and files before reading either private key. */
export async function readHostRecord(dir, fs = nodeFs, security = defaultSecurity) {
  const path = join(dir, VAULT_HOST_FILE_NAME)
  if (!fs.existsSync(path)) {
    // existsSync follows a link, so a link to nothing reads as no file. It is
    // refused like any other link below, never taken for a key to create.
    let link = false
    try { link = fs.lstatSync(path).isSymbolicLink() } catch {}
    if (!link) return null
  }
  if (!(await bothOwnerOnly(dir, path, fs, security))) {
    throw security.platform === 'win32' ? exposed() : fail('VAULT_HOST_KEY_EXPOSED', 'The vault host key file is readable by other users. Remove it and run hoai vault-host again.')
  }
  let parsed
  try { parsed = JSON.parse(fs.readFileSync(path, 'utf8')) } catch { throw fail('VAULT_HOST_KEY_INVALID', 'The vault host key file is damaged. Remove it and run hoai vault-host again.') }
  if (!parsed || parsed.version !== 1 || typeof parsed.hostSeed !== 'string' || typeof parsed.publicKey !== 'string') {
    throw fail('VAULT_HOST_KEY_INVALID', 'The vault host key file is damaged. Remove it and run hoai vault-host again.')
  }
  if (x25519FromSeed(parsed.hostSeed) !== parsed.publicKey) throw fail('VAULT_HOST_KEY_INVALID', 'The vault host key file is damaged. Remove it and run hoai vault-host again.')
  return parsed
}

// -- Keys -------------------------------------------------------------------------

function seedBytes(hostSeed) {
  const key = createPrivateKey({ key: Buffer.from(hostSeed, 'base64url'), format: 'der', type: 'pkcs8' })
  if (key.asymmetricKeyType !== 'ed25519') throw fail('VAULT_HOST_KEY_INVALID')
  return key.export({ format: 'der', type: 'pkcs8' }).subarray(-32)
}

/** The X25519 private key for an Ed25519 host seed (RFC 8032 / RFC 7748). */
export function hostEncryptionPrivateKey(hostSeed) {
  const scalar = createHash('sha512').update(seedBytes(hostSeed)).digest().subarray(0, 32)
  return createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, scalar]), format: 'der', type: 'pkcs8' })
}

function x25519FromSeed(hostSeed) {
  try {
    return createPublicKey(hostEncryptionPrivateKey(hostSeed)).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url')
  } catch {
    return null
  }
}

/**
 * The host record, creating an Ed25519 host key on first use. The record on
 * disk is reused as it is; a new key is only made when there is none.
 */
export async function loadOrCreateHostKey(dir, assistantId, fs = nodeFs, security = defaultSecurity) {
  return loadOrCreate(dir, assistantId, fs, security, 1)
}

async function loadOrCreate(dir, assistantId, fs, security, triesLeft) {
  const existing = await readHostRecord(dir, fs, security)
  if (existing) {
    if (String(existing.assistantId) !== String(assistantId)) throw fail('VAULT_HOST_KEY_INVALID', 'This vault host key belongs to another agent.')
    return existing
  }
  const pair = generateKeyPairSync('ed25519')
  const hostSeed = pair.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url')
  const record = { version: 1, assistantId: Number(assistantId), hostSeed, publicKey: x25519FromSeed(hostSeed), createdAt: new Date().toISOString() }
  if (await writeRecord(dir, record, fs, true, security)) return record
  // Another process created the key first: use that one, read once more. A
  // second create that finds something there and no readable file is not
  // tried again. Not INVALID or EXPOSED: the zero setup deletes a file for
  // those, and this one may be another process's new key.
  if (triesLeft <= 0) throw fail('VAULT_HOST_KEY_UNAVAILABLE', 'Something stands where the vault host key file goes and cannot be read as one. Remove it and run hoai vault-host again.')
  return loadOrCreate(dir, assistantId, fs, security, triesLeft - 1)
}

function identityFromSecret(signingSecret) {
  let key
  try {
    key = createPrivateKey({ key: Buffer.from(String(signingSecret ?? '').trim(), 'base64url'), format: 'der', type: 'pkcs8' })
  } catch {
    throw fail('VAULT_SIGNING_KEY_INVALID', 'That is not an Ed25519 agent signing key.')
  }
  if (key.asymmetricKeyType !== 'ed25519') throw fail('VAULT_SIGNING_KEY_INVALID', 'That is not an Ed25519 agent signing key.')
  return {
    key,
    secret: key.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
    identityPublic: createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64url'),
  }
}

/**
 * Store the agent's owner-minted Ed25519 signing identity (base64url PKCS8 DER,
 * as the signing-key rotation returns it). Returns only the public half.
 * A changed identity drops the registration and pin: they no longer describe it.
 */
export async function provisionSigningIdentity(dir, assistantId, signingSecret, fs = nodeFs, security = defaultSecurity) {
  const record = await loadOrCreateHostKey(dir, assistantId, fs, security)
  const identity = identityFromSecret(signingSecret)
  const next = { ...record, signingSecret: identity.secret, identityPublic: identity.identityPublic }
  if (record.identityPublic !== identity.identityPublic) {
    delete next.registration
    delete next.pin
  }
  await writeRecord(dir, next, fs, false, security)
  return { identityPublic: identity.identityPublic }
}

/** a<assistantId>.<base64url SHA-256 of the SPKI DER>, the BGOS-A2A key id. */
export function a2aKeyId(assistantId, identityPublic) {
  return `a${assistantId}.${createHash('sha256').update(Buffer.from(identityPublic, 'base64url')).digest('base64url')}`
}

// -- Fingerprint: local terminal only ------------------------------------------------

export function hostFingerprint(identityPublic, publicKey) {
  return createHash('sha256').update(JSON.stringify([identityPublic, publicKey])).digest('hex').slice(0, 20).match(/.{4}/g).join(' ')
}

/**
 * Write the fingerprint to `display` only when it is a TTY. A pipe or a
 * redirected file is not an independent comparison channel, so it gets
 * nothing. Returns whether it was shown.
 */
/**
 * @param {{ identityPublic?: string, publicKey?: string } | null | undefined} record
 * @param {{ isTTY?: boolean, write: (text: string) => unknown }} [display]
 */
export function showFingerprintOnTerminal(record, display = process.stderr) {
  if (!display?.isTTY || !record?.identityPublic || !record?.publicKey) return false
  display.write(
    `\nHost fingerprint (compare outside HOAI): ${hostFingerprint(record.identityPublic, record.publicKey)}\n` +
      'Compare it with the fingerprint HOAI shows for this agent, then pin this host in HOAI.\n' +
      'Never send this fingerprint in a chat message or tool result: the server can rewrite a chat message.\n\n',
  )
  return true
}

// -- Pin status ------------------------------------------------------------------

/** 'no_identity' | 'unregistered' | 'unconfirmed' | 'pinned' */
export function hostPinStatus(record) {
  if (!record?.signingSecret || !record?.identityPublic) return 'no_identity'
  const r = record.registration
  if (!r || r.publicKey !== record.publicKey || r.identityPublic !== record.identityPublic) return 'unregistered'
  const p = record.pin
  if (!p || p.publicKey !== record.publicKey || p.identityPublic !== record.identityPublic) return 'unconfirmed'
  return 'pinned'
}

/**
 * Record the owner's confirmation that they compared the fingerprint on this
 * machine and pinned this host in HOAI. Only for the registered keys.
 */
export async function confirmHostPin(dir, fs = nodeFs, security = defaultSecurity) {
  const record = await readHostRecord(dir, fs, security)
  const status = hostPinStatus(record)
  if (status === 'no_identity' || status === 'unregistered') throw fail('VAULT_HOST_NOT_REGISTERED', 'Register this host before confirming the pin.')
  await writeRecord(dir, { ...record, pin: { publicKey: record.publicKey, identityPublic: record.identityPublic, at: new Date().toISOString() } }, fs, false, security)
}

// -- Fill trust -----------------------------------------------------------

const PIN_USER_RE = /^user_[A-Za-z0-9_-]{1,240}$/
const ED25519_RAW_B64URL_RE = /^[A-Za-z0-9_-]{43}$/
const APPROVALS_KEPT = 200

function trustOf(record, userId) {
  const all = record?.fillTrust && typeof record.fillTrust === 'object' ? record.fillTrust : {}
  const t = Object.prototype.hasOwnProperty.call(all, userId) ? all[userId] : null
  return {
    accountPublic: typeof t?.accountPublic === 'string' ? t.accountPublic : null,
    revisionFloor: Number.isSafeInteger(t?.revisionFloor) && t.revisionFloor > 0 ? t.revisionFloor : 0,
    usedApprovals: Array.isArray(t?.usedApprovals)
      ? t.usedApprovals.filter((u) => u && typeof u.requestId === 'string' && Number.isFinite(u.until))
      : [],
  }
}

/**
 * What this machine trusts for one user's signed vault states when it fills
 * a login for a person (lib/agent-host-vault-fill.mjs): the account key of the
 * fills so far, the highest revision verified so far (a state below it is a
 * rollback) and the owner approvals already used. Which key a fill may use is
 * not decided here: it is the one the owner confirmed in the terminal
 * (readOwnerAnchor), or a person's key in the owner's signed people list.
 */
export async function readFillTrust(dir, userId, fs = nodeFs, security = defaultSecurity) {
  if (typeof userId !== 'string' || !PIN_USER_RE.test(userId)) throw fail('vault_account_key_invalid')
  const record = await readHostRecord(dir, fs, security)
  if (!record) throw fail('VAULT_HOST_SETUP_REQUIRED')
  const t = trustOf(record, userId)
  const used = new Set(t.usedApprovals.map((u) => u.requestId))
  return { accountPublic: t.accountPublic, revisionFloor: t.revisionFloor, approvalUsed: (requestId) => used.has(requestId) }
}

/**
 * Record a fill that passed every check: keep the account key it verified
 * against (confirmed before the fill, see readFillTrust), raise the revision
 * floor (never lower it) and mark the approval used. Read again under the
 * write, so a key that changed or an approval used meanwhile still throws (`vault_account_key_changed`, `vault_approval_used`).
 */
/**
 * @param {string} dir
 * @param {{ userId: string, accountPublic: string, revision: number, requestId?: string, approvalUntil?: number } | Array<{ userId: string, accountPublic: string, revision: number, requestId?: string, approvalUntil?: number }>} entry one entry, or several checked and written together
 * @param {() => number} [now] the clock the approvals are checked by (a test sets it)
 */
export async function commitFillTrust(dir, entry, fs = nodeFs, security = defaultSecurity, now = Date.now) {
  const entries = Array.isArray(entry) ? entry : [entry]
  return withHostLock(dir, () => commitFillTrustNow(dir, entries, fs, security, now))
}

/**
 * EVERY CHECK AGAIN, UNDER THE LOCK. The fill
 * verified its state and approval before it took the lock, and another fill
 * may have committed meanwhile, so the commit refuses, and writes nothing for
 * any entry, when:
 *   - an entry's account key differs from the one recorded (`vault_account_key_changed`);
 *   - an entry's revision is below its floor as it stands now (`vault_state_rolled_back`):
 *     a state older than one already used is refused, never just left below the floor;
 *   - the approval is no longer acceptable now (`vault_approval_expired`), or was
 *     used already (`vault_approval_used`);
 *   - the used approvals still live would pass APPROVALS_KEPT (`vault_approvals_full`):
 *     a live id is never evicted to make room, so it can never be used twice.
 * Several entries (a person's own vault and the owner vault it was checked
 * against) are checked and written together, in one write.
 *
 * @param {string} dir
 * @param {Array<{ userId: string, accountPublic: string, revision: number, requestId?: string, approvalUntil?: number }>} entries
 */
async function commitFillTrustNow(dir, entries, fs = nodeFs, security = defaultSecurity, clock = Date.now) {
  if (entries.length === 0) return
  for (const { userId, accountPublic, revision } of entries) {
    if (typeof userId !== 'string' || !PIN_USER_RE.test(userId)) throw fail('vault_account_key_invalid')
    if (typeof accountPublic !== 'string' || !ED25519_RAW_B64URL_RE.test(accountPublic)) throw fail('vault_account_key_invalid')
    if (!Number.isSafeInteger(revision) || revision < 0) throw fail('vault_state_rolled_back')
  }
  const record = await readHostRecord(dir, fs, security)
  if (!record) throw fail('VAULT_HOST_SETUP_REQUIRED')
  const all = { ...(record.fillTrust && typeof record.fillTrust === 'object' ? record.fillTrust : {}) }
  const now = clock()
  for (const { userId, accountPublic, revision, requestId = undefined, approvalUntil = undefined } of entries) {
    const t = trustOf({ fillTrust: all }, userId)
    if (t.accountPublic !== null && t.accountPublic !== accountPublic) throw fail('vault_account_key_changed')
    if (revision < t.revisionFloor) throw fail('vault_state_rolled_back')
    // Remember each approval until its signed expiry.
    let used = t.usedApprovals.filter((u) => u.until > now)
    if (requestId !== undefined) {
      if (typeof requestId !== 'string' || !Number.isFinite(approvalUntil) || !(approvalUntil > now)) throw fail('vault_approval_expired')
      if (used.some((u) => u.requestId === requestId)) throw fail('vault_approval_used')
      if (used.length >= APPROVALS_KEPT) throw fail('vault_approvals_full')
      used = [...used, { requestId, until: approvalUntil }]
    }
    all[userId] = { accountPublic, revisionFloor: Math.max(t.revisionFloor, revision), usedApprovals: used, at: new Date(now).toISOString() }
  }
  await writeRecord(dir, { ...record, fillTrust: all }, fs, false, security)
}

// -- The owner's account key anchor ------------------------------------

/**
 * To confirm the account key in a terminal, the owner
 * compares this account code with the one HOAI's pin screen computes from
 * their own key. A person's fill of an owner login needs it. Once set it is
 * never replaced by another key.
 */
export function ownerAccountCode(ownerId, accountPublic) {
  return createHash('sha256').update(JSON.stringify(['hoai-owner-account-v1', ownerId, accountPublic])).digest('hex').slice(0, 20).match(/.{4}/g).join(' ')
}

function anchorOf(record) {
  const a = record?.ownerAccount
  if (!a || typeof a !== 'object' || typeof a.ownerId !== 'string' || typeof a.accountPublic !== 'string') return null
  return { ownerId: a.ownerId, accountPublic: a.accountPublic, via: typeof a.via === 'string' ? a.via : 'unknown' }
}

export async function readOwnerAnchor(dir, fs = nodeFs, security = defaultSecurity) {
  return anchorOf(await readHostRecord(dir, fs, security))
}

const ANCHOR_VIAS = new Set(['terminal', 'desktop_door'])

/** Anchor the owner's account key. The same key again is harmless; another key or owner throws `vault_owner_account_changed`. */
export async function anchorOwnerAccount(dir, { ownerId, accountPublic, via }, fs = nodeFs, security = defaultSecurity) {
  if (typeof ownerId !== 'string' || !PIN_USER_RE.test(ownerId)) throw fail('vault_account_key_invalid')
  if (typeof accountPublic !== 'string' || !ED25519_RAW_B64URL_RE.test(accountPublic)) throw fail('vault_account_key_invalid')
  if (!ANCHOR_VIAS.has(via)) throw fail('vault_account_key_invalid')
  return withHostLock(dir, async () => {
    const record = await readHostRecord(dir, fs, security)
    if (!record) throw fail('VAULT_HOST_SETUP_REQUIRED')
    const current = anchorOf(record)
    if (current) {
      if (current.ownerId !== ownerId || current.accountPublic !== accountPublic) throw fail('vault_owner_account_changed')
      return current
    }
    // What first use trusted before this anchor (account keys, floors, used
    // approvals) came from an era with no anchor, so it goes with the new one.
    const { fillTrust: _unanchoredEra, ...rest } = record
    await writeRecord(dir, { ...rest, ownerAccount: { ownerId, accountPublic, via, at: new Date().toISOString() } }, fs, false, security)
    return { ownerId, accountPublic, via }
  })
}

/** Forget the fill trust (pins, floors, used approvals); the host keys and the anchor stay. */
export async function clearFillTrust(dir, fs = nodeFs, security = defaultSecurity) {
  return withHostLock(dir, async () => {
    const record = await readHostRecord(dir, fs, security)
    if (!record) throw fail('VAULT_HOST_SETUP_REQUIRED')
    const { fillTrust: _gone, ...rest } = record
    await writeRecord(dir, rest, fs, false, security)
  })
}

/** The owner account the desktop's loopback door answered with, when it is well formed and for this owner; else null. */
export function ownerAccountFromDoorAnswer(answer, expectedOwnerId) {
  const a = answer?.ownerAccount
  if (!answer || answer.accepted !== true || !a || typeof a !== 'object') return null
  if (typeof a.ownerId !== 'string' || a.ownerId !== expectedOwnerId || !PIN_USER_RE.test(a.ownerId)) return null
  if (typeof a.accountPublic !== 'string' || !ED25519_RAW_B64URL_RE.test(a.accountPublic)) return null
  return { ownerId: a.ownerId, accountPublic: a.accountPublic }
}

/**
 * The owner's account key as the server says it is, for the terminal pin
 * only (GET .../vault/agent/<id>/owner-account, a signed agent call). It is
 * trusted only after the owner compared its account code with HOAI's.
 */
export async function fetchOwnerAccount({ apiBase, assistantId, signingSecret, pairingToken, fetch = globalThis.fetch }) {
  const answer = await vaultCall({ method: 'GET', apiBase, assistantId, sub: 'owner-account', signingSecret, pairingToken, fetch })
  if (!answer || typeof answer.ownerId !== 'string' || !PIN_USER_RE.test(answer.ownerId) || typeof answer.accountPublic !== 'string' || !ED25519_RAW_B64URL_RE.test(answer.accountPublic)) {
    throw fail('VAULT_UNAVAILABLE', 'The owner account answer was not usable.')
  }
  return { ownerId: answer.ownerId, accountPublic: answer.accountPublic }
}

// -- One writer of the host file at a time -------------------------------------

const hostLocks = new Map()
const LOCK_WAIT_MS = 5_000
const LOCK_STALE_MS = 30_000

/**
 * Run `work` holding this host folder's lock: one in process chain per folder,
 * and a lock file for other processes (removed when older than LOCK_STALE_MS,
 * a crashed holder). Every read modify write of the host file goes through it.
 */
export async function withHostLock(dir, work, fs = nodeFs) {
  const prior = hostLocks.get(dir) ?? Promise.resolve()
  let release
  const mine = new Promise((resolve) => { release = resolve })
  const chain = prior.then(() => mine)
  hostLocks.set(dir, chain)
  await prior
  const lockPath = join(dir, 'vault-host.lock')
  let fd
  try {
    const until = Date.now() + LOCK_WAIT_MS
    for (;;) {
      try {
        fd = fs.openSync(lockPath, 'wx', 0o600)
        break
      } catch (error) {
        if (error?.code === 'ENOENT') { fd = undefined; break }
        if (error?.code !== 'EEXIST') throw error
        try { if (Date.now() - fs.statSync(lockPath).mtimeMs > LOCK_STALE_MS) { fs.unlinkSync(lockPath); continue } } catch {}
        if (Date.now() > until) throw fail('vault_host_busy', 'Another process holds the vault host file.')
        await pause(25)
      }
    }
    return await work()
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch {}
      try { fs.unlinkSync(lockPath) } catch {}
    }
    release()
    if (hostLocks.get(dir) === chain) hostLocks.delete(dir)
  }
}

// -- Signed agent requests ------------------------------------------------------------

function normalizedPath(url) {
  const collapsed = new URL(url).pathname.replace(/\/{2,}/g, '/')
  return collapsed === '/' ? collapsed : collapsed.replace(/\/+$/, '') || '/'
}

/** The headers for one signed agent call: pairing plus BGOS-A2A-V1 over the exact body. */
export function signedHeaders({ pairingToken, ...request }) {
  if (typeof pairingToken !== 'string' || !pairingToken.trim() || /[\r\n]/.test(pairingToken)) throw fail('VAULT_NOT_PAIRED', 'This agent has no pairing credential.')
  return { 'X-BGOS-Pairing': pairingToken, ...agentSignatureHeaders(request) }
}

/** The agent's signature for routes addressed to that same agent. */
export function agentSignatureHeaders({ method, url, body = '', assistantId, signingSecret, now = Date.now(), nonce = randomUUID() }) {
  const identity = identityFromSecret(signingSecret)
  const timestamp = String(Math.floor(now / 1000))
  const canonical = [
    'BGOS-A2A-V1',
    method.toUpperCase(),
    normalizedPath(url),
    String(assistantId),
    String(assistantId),
    '',
    createHash('sha256').update(body).digest('hex'),
    '',
    timestamp,
    nonce,
  ].join('\n')
  return {
    'x-bgos-a2a-key-id': a2aKeyId(assistantId, identity.identityPublic),
    'x-bgos-a2a-timestamp': timestamp,
    'x-bgos-a2a-nonce': nonce,
    'x-bgos-a2a-signature': `v1=${sign(null, Buffer.from(canonical), identity.key).toString('base64url')}`,
  }
}

/** Longest server refusal sentence passed on; a longer one gets the tool's fixed text. */
export const REFUSAL_TEXT_MAX = 500

/**
 * The `message` of a refused answer ({statusCode, message, error}, NestJS's
 * shape), only when it is one plain, short line of text; otherwise undefined.
 */
async function refusalText(response) {
  try {
    const parsed = JSON.parse(await readCapped(response))
    const text = parsed && typeof parsed === 'object' ? parsed.message : undefined
    if (typeof text !== 'string') return undefined
    if (!text.trim() || text.length > REFUSAL_TEXT_MAX || /[\u0000-\u001f\u007f]/.test(text)) return undefined
    return text
  } catch {
    return undefined
  }
}

async function readCapped(response) {
  const reader = response.body?.getReader?.()
  if (!reader) return ''
  const chunks = []
  let size = 0
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      size += next.value.byteLength
      if (size > RESPONSE_MAX_BYTES) {
        await reader.cancel().catch(() => {})
        throw fail('VAULT_UNAVAILABLE', 'The vault answer was too large.')
      }
      chunks.push(Buffer.from(next.value))
    }
  } finally {
    try { reader.releaseLock() } catch {}
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * One signed call to /vault/agent/<assistantId>/<sub>. Returns parsed JSON.
 * A failed call throws VAULT_UNAVAILABLE or VAULT_REQUEST_REFUSED with the HTTP
 * status only: the response body is never read into an error.
 */
/**
 * @param {{ method: 'GET' | 'POST', apiBase: string, assistantId: number | string, sub: string,
 *   query?: Record<string, unknown>, body?: Record<string, unknown>, signingSecret: string,
 *   pairingToken: string, fetch?: typeof globalThis.fetch }} input
 * @returns {Promise<any>}
 */
export async function vaultCall({ method, apiBase, assistantId, sub, query, body, signingSecret, pairingToken, fetch = globalThis.fetch }) {
  const base = String(apiBase).replace(/\/+$/, '')
  const url = new URL(`${base}/vault/agent/${Number(assistantId)}/${sub}`)
  if (query) for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== '') url.searchParams.set(k, String(v))
  const text = body === undefined ? '' : JSON.stringify(body)
  const headers = {
    ...signedHeaders({ method, url: url.href, body: text, assistantId, signingSecret, pairingToken }),
    ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    accept: 'application/json',
  }
  let response
  try {
    response = await fetch(url.href, {
      method,
      headers,
      ...(body === undefined ? {} : { body: text }),
      redirect: 'error',
      cache: 'no-store',
      signal: timeLimit(REQUEST_TIMEOUT_MS),
    })
  } catch {
    throw fail('VAULT_UNAVAILABLE', 'The vault could not be reached.')
  }
  if (!response.ok) {
    const refused = response.status === 400 || response.status === 409 || response.status === 422
    // A refusal keeps the server's own sentence (`serverText`), for the tool
    // to show the agent unchanged: which site a login may fill is the server's
    // decision (BGOS #6057), so its reason is the one to read. It never goes
    // into the error message, so no log line carries it. Every other answer
    // is read no further.
    const serverText = refused ? await refusalText(response) : undefined
    if (!refused) { try { await response.body?.cancel?.() } catch {} }
    const error = fail(refused ? 'VAULT_REQUEST_REFUSED' : 'VAULT_UNAVAILABLE', `The vault answered HTTP ${response.status}.`, response.status)
    if (serverText) error.serverText = serverText
    throw error
  }
  const raw = await readCapped(response)
  try {
    return raw ? JSON.parse(raw) : {}
  } catch {
    throw fail('VAULT_UNAVAILABLE', 'The vault answer was not JSON.')
  }
}

/**
 * Register the host key: POST .../host-key {publicKey,signature} with the
 * independent proof. Records the registration; never returns the fingerprint.
 */
export async function registerHostKey({ stateDir, assistantId, ownerId, apiBase, pairingToken, fetch, fs = nodeFs, security = defaultSecurity }) {
  const record = await loadOrCreateHostKey(stateDir, assistantId, fs, security)
  if (!record.signingSecret) throw fail('VAULT_HOST_SETUP_REQUIRED', 'Provision the agent signing key first.')
  if (typeof ownerId !== 'string' || !ownerId) throw fail('VAULT_NOT_PAIRED', 'This agent has no owner id.')
  const identity = identityFromSecret(record.signingSecret)
  const signature = sign(
    null,
    Buffer.from(JSON.stringify(['hoai-vault-host-key-v1', ownerId, Number(assistantId), record.publicKey])),
    identity.key,
  ).toString('base64url')
  const answer = await vaultCall({ method: 'POST', apiBase, assistantId, sub: 'host-key', body: { publicKey: record.publicKey, signature }, signingSecret: record.signingSecret, pairingToken, fetch })
  if (answer?.registered !== true || answer.publicKey !== record.publicKey) throw fail('VAULT_UNAVAILABLE', 'The server did not confirm this host key.')
  const fresh = await readHostRecord(stateDir, fs, security)
  const next = { ...fresh, registration: { publicKey: record.publicKey, identityPublic: identity.identityPublic, ownerId, at: new Date().toISOString() } }
  // A new registration of the same keys keeps the pin; other keys never inherit it.
  if (fresh.pin && (fresh.pin.publicKey !== record.publicKey || fresh.pin.identityPublic !== identity.identityPublic)) delete next.pin
  await writeRecord(stateDir, next, fs, false, security)
  return { registered: true }
}

// -- Fill intent -----------------------------------------------------------------

const INTENT_FIELDS = ['version', 'ownerId', 'assistantId', 'vaultAssistantId', 'vaultId', 'itemId', 'revision', 'sessionId', 'tabId', 'origin', 'nonce', 'expiresAt']
const UUID = /^[0-9a-f-]{36}$/i

export function fillIntentText(i) {
  return JSON.stringify(['hoai-vault-fill-v1', i.ownerId, i.assistantId, i.vaultAssistantId, i.vaultId, i.itemId, i.revision, i.sessionId, i.tabId, i.origin, i.nonce, i.expiresAt])
}

/** The same shape and lifetime checks the server applies before it verifies. */
export function fillIntentShapeOk(i, now = Date.now()) {
  try {
    if (!i || typeof i !== 'object' || Object.keys(i).length !== INTENT_FIELDS.length || INTENT_FIELDS.some((k) => !(k in i))) return false
    if (i.version !== 1) return false
    if (![i.assistantId, i.vaultAssistantId, i.revision].every((n) => Number.isSafeInteger(n) && n > 0)) return false
    if (!Number.isSafeInteger(i.expiresAt) || i.expiresAt <= now || i.expiresAt > now + 65_000) return false
    if (![i.vaultId, i.itemId, i.nonce].every((s) => typeof s === 'string' && UUID.test(s))) return false
    if (![i.ownerId, i.sessionId, i.tabId].every((s) => typeof s === 'string' && s.length > 0 && s.length <= 128)) return false
    const origin = new URL(i.origin)
    return origin.protocol === 'https:' && origin.origin === i.origin
  } catch {
    return false
  }
}

export function signFillIntent(intent, signingSecret) {
  return sign(null, Buffer.from(fillIntentText(intent)), identityFromSecret(signingSecret).key).toString('base64url')
}

export function verifyFillIntent(intent, signature, identityPublic, now = Date.now()) {
  try {
    if (!fillIntentShapeOk(intent, now) || typeof signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return false
    const key = createPublicKey({ key: Buffer.from(identityPublic, 'base64url'), format: 'der', type: 'spki' })
    if (key.asymmetricKeyType !== 'ed25519') return false
    return verify(null, Buffer.from(fillIntentText(intent)), key, Buffer.from(signature, 'base64url'))
  } catch {
    return false
  }
}

/** Build a fresh intent for one item, session, tab and origin. */
export function buildFillIntent({ ownerId, assistantId, vaultAssistantId, vaultId, itemId, revision, sessionId, tabId, origin, now = Date.now() }) {
  return {
    version: 1,
    ownerId,
    assistantId: Number(assistantId),
    vaultAssistantId: Number(vaultAssistantId),
    vaultId,
    itemId,
    revision: Number(revision),
    sessionId,
    tabId,
    origin,
    nonce: randomUUID(),
    expiresAt: now + FILL_INTENT_TTL_MS,
  }
}
