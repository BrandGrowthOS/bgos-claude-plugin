/**
 * THE COMPUTER KEY of the Subscriptions vault: the keys a setup token is
 * sealed to on this computer.
 *
 * The Helper's watcher makes one key pair per computer: an Ed25519 identity
 * and an X25519 key. Only the public halves leave, as an offer under the
 * watcher's own pairing (POST vault/subscriptions/computer-key), signed by the
 * identity over the owner, this computer's id and the X25519 key. The owner's
 * app verifies that proof itself and pins the keys into the owner's signed
 * state only on the owner's own tap; the server keeps the offer and refuses a
 * pin that differs from it. Nothing here mints a key the server could open.
 *
 * The private halves live in this computer's protected store: a 0700 folder
 * under ~/.bgos-agent/watcher, a 0600 file in it, owned by this user, refused
 * when either is readable by anyone else or is a link (the discipline of
 * lib/vault-host.mjs). The same store pins the owner's account key on the
 * first delivery and never replaces it: a later delivery naming another
 * account key is refused.
 *
 * Windows is not offered yet: its owner only access list for this store is
 * not built, so on win32 there is no key, no offer and no delivery (fails
 * closed, the agent runs on its own login as today).
 *
 * No em or en dashes in this file.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import * as nodeFs from 'node:fs'
import { join } from 'node:path'

export const SUBSCRIPTION_STORE_DIR_NAME = 'subscriptions'
export const COMPUTER_KEY_FILE_NAME = 'computer-key.json'
/**
 * The public halves alone, beside the private record: exactly version,
 * machineId, identityPublic and publicKey. The owner's desktop app on THIS
 * computer reads only this file to pin the key over the local path (contract
 * 18.7's loopback pin), never the private record.
 */
export const COMPUTER_KEY_PUBLIC_FILE_NAME = 'computer-key.public.json'
export const ACCOUNT_PIN_FILE_NAME = 'owner-account.json'
export const COMPUTER_KEY_OFFER_PATH = 'vault/subscriptions/computer-key'

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')
const B64URL_32 = /^[A-Za-z0-9_-]{43}$/
const MACHINE_ID = /^[A-Za-z0-9-]{8,64}$/

/** A failure with a fixed word. Never a key, a path's contents or a body. */
export class SubscriptionStoreError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}
const fail = (code) => new SubscriptionStoreError(code)

/** The store folder: ~/.bgos-agent/watcher/subscriptions. */
export function subscriptionStoreDir(home) {
  return join(home, '.bgos-agent', 'watcher', SUBSCRIPTION_STORE_DIR_NAME)
}

/** The proof text the identity signs (twin: backend subscription computer key route, the app's pin check). */
export function computerKeyProofText(ownerId, machineId, publicKey) {
  return JSON.stringify(['hoai-subscription-computer-key-v1', ownerId, machineId, publicKey])
}

function ownerOnly(path, fs) {
  let st
  try {
    st = fs.lstatSync(path)
  } catch {
    return false
  }
  if (st.isSymbolicLink()) return false
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return false
  return (st.mode & 0o077) === 0
}

function ensureStore(dir, fs) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.chmodSync(dir, 0o700)
  }
  if (!ownerOnly(dir, fs)) throw fail('store_exposed')
}

/** Write one record atomically: an empty 0600 file first, then the bytes. `create` never replaces. */
function writeRecord(dir, name, record, fs, create) {
  ensureStore(dir, fs)
  const path = join(dir, name)
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`
  let fd
  try {
    fd = fs.openSync(tmp, 'wx', 0o600)
    fs.fchmodSync(fd, 0o600)
    fs.writeFileSync(fd, `${JSON.stringify(record, null, 2)}\n`)
    fs.closeSync(fd)
    fd = undefined
    if (create) {
      try {
        fs.linkSync(tmp, path)
      } catch (error) {
        if (error?.code === 'EEXIST') return false
        throw error
      }
    } else fs.renameSync(tmp, path)
    if (!ownerOnly(dir, fs) || !ownerOnly(path, fs)) throw fail('store_exposed')
    return true
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {}
    }
    try {
      fs.unlinkSync(tmp)
    } catch {}
  }
}

function readRecord(dir, name, fs) {
  const path = join(dir, name)
  if (!fs.existsSync(path)) return null
  if (!ownerOnly(dir, fs) || !ownerOnly(path, fs)) throw fail('store_exposed')
  try {
    return JSON.parse(fs.readFileSync(path, 'utf8'))
  } catch {
    throw fail('store_damaged')
  }
}

const rawX25519Public = (secret) =>
  createPublicKey(createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, secret]), format: 'der', type: 'pkcs8' }))
    .export({ format: 'der', type: 'spki' })
    .subarray(-32)
    .toString('base64url')

function identityKey(seed) {
  const key = createPrivateKey({ key: Buffer.from(String(seed ?? ''), 'base64url'), format: 'der', type: 'pkcs8' })
  if (key.asymmetricKeyType !== 'ed25519') throw fail('store_damaged')
  return key
}

/** A record read back is whole and its public halves are the ones its private halves make. */
function checkedRecord(record, machineId) {
  if (
    !record ||
    record.version !== 1 ||
    typeof record.machineId !== 'string' ||
    typeof record.identitySeed !== 'string' ||
    typeof record.secretKey !== 'string' ||
    !B64URL_32.test(record.secretKey) ||
    typeof record.publicKey !== 'string' ||
    typeof record.identityPublic !== 'string'
  )
    throw fail('store_damaged')
  if (machineId !== undefined && record.machineId !== machineId) throw fail('store_other_computer')
  const identityPublic = createPublicKey(identityKey(record.identitySeed)).export({ format: 'der', type: 'spki' }).toString('base64url')
  if (identityPublic !== record.identityPublic || rawX25519Public(Buffer.from(record.secretKey, 'base64url')) !== record.publicKey)
    throw fail('store_damaged')
  return record
}

const windows = (platform) => platform === 'win32'

/**
 * This computer's key record, or null when none was made. Refuses an exposed
 * or damaged store, a record made for another computer id, and Windows.
 */
export function readComputerKey(home, machineId, { fs = nodeFs, platform = process.platform } = {}) {
  if (windows(platform)) throw fail('windows_store_owed')
  const record = readRecord(subscriptionStoreDir(home), COMPUTER_KEY_FILE_NAME, fs)
  return record ? checkedRecord(record, machineId) : null
}

/** The key record, made on first use. Another process that made one first wins. */
export function loadOrCreateComputerKey(home, machineId, { fs = nodeFs, platform = process.platform, now = Date.now } = {}) {
  if (!MACHINE_ID.test(String(machineId ?? ''))) throw fail('machine_id_invalid')
  const existing = readComputerKey(home, machineId, { fs, platform })
  if (existing) {
    writePublicCopy(home, existing, fs)
    return existing
  }
  const identity = generateKeyPairSync('ed25519')
  const x = generateKeyPairSync('x25519')
  const secret = x.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32)
  const record = {
    version: 1,
    machineId,
    identitySeed: identity.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
    identityPublic: identity.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
    secretKey: secret.toString('base64url'),
    publicKey: x.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url'),
    createdAt: new Date(now()).toISOString(),
  }
  secret.fill(0)
  if (writeRecord(subscriptionStoreDir(home), COMPUTER_KEY_FILE_NAME, record, fs, true)) {
    writePublicCopy(home, record, fs)
    return record
  }
  return loadOrCreateComputerKey(home, machineId, { fs, platform, now })
}

/** The public copy of a checked record: four fields, no private half. */
export function computerKeyPublicRecord(record) {
  return { version: 1, machineId: record.machineId, identityPublic: record.identityPublic, publicKey: record.publicKey }
}

/** Write the public copy when it is missing or differs from the private record. */
function writePublicCopy(home, record, fs) {
  const want = computerKeyPublicRecord(record)
  let have = null
  try {
    have = readRecord(subscriptionStoreDir(home), COMPUTER_KEY_PUBLIC_FILE_NAME, fs)
  } catch {
    have = null
  }
  if (have && JSON.stringify(have) === JSON.stringify(want)) return
  writeRecord(subscriptionStoreDir(home), COMPUTER_KEY_PUBLIC_FILE_NAME, want, fs, false)
}

// -- The last verified delivery, kept for a start when the server cannot be reached --------------

/** The offline copy of one agent's last verified delivery (sealed, never the token). */
export function deliveryCopyName(assistantId) {
  if (!/^\d{1,16}$/.test(String(assistantId ?? ''))) throw fail('assistant_id_invalid')
  return `delivery-${assistantId}.json`
}

/** Keep the server's verified answer: state, accountPublic, devices, the sealed record. Never the token. */
export function writeDeliveryCopy(home, assistantId, delivery, { fs = nodeFs, platform = process.platform } = {}) {
  if (windows(platform)) throw fail('windows_store_owed')
  const copy = {
    tokenType: 'setup_token',
    subscriptionId: delivery.subscriptionId,
    state: delivery.state,
    accountPublic: delivery.accountPublic,
    devices: delivery.devices,
    record: delivery.record,
  }
  writeRecord(subscriptionStoreDir(home), deliveryCopyName(assistantId), copy, fs, false)
}

/** The kept copy, or null. A loose or damaged store answers its word. */
export function readDeliveryCopy(home, assistantId, { fs = nodeFs, platform = process.platform } = {}) {
  if (windows(platform)) throw fail('windows_store_owed')
  return readRecord(subscriptionStoreDir(home), deliveryCopyName(assistantId), fs)
}

/** Forget the kept copy (a refusal, the switch off, a move off the setup token). Never throws. */
export function deleteDeliveryCopy(home, assistantId, { fs = nodeFs } = {}) {
  try {
    fs.unlinkSync(join(subscriptionStoreDir(home), deliveryCopyName(assistantId)))
  } catch {
    // Nothing kept, or not removable: nothing to say.
  }
}

/** The pinned account key, read only (never pins). Null when none is pinned. */
export function readAccountPin(home, ownerId, { fs = nodeFs, platform = process.platform } = {}) {
  if (windows(platform)) throw fail('windows_store_owed')
  const pinned = readRecord(subscriptionStoreDir(home), ACCOUNT_PIN_FILE_NAME, fs)
  if (!pinned || pinned.version !== 1 || pinned.ownerId !== ownerId || !B64URL_32.test(String(pinned.accountPublic ?? ''))) return null
  return pinned.accountPublic
}

/** The offer body: public halves and the identity's proof. Never a private half. */
export function computerKeyOffer(record, ownerId) {
  const keySignature = sign(
    null,
    Buffer.from(computerKeyProofText(ownerId, record.machineId, record.publicKey)),
    identityKey(record.identitySeed),
  ).toString('base64url')
  return { identityPublic: record.identityPublic, publicKey: record.publicKey, keySignature }
}

/**
 * Post the offer with the watcher's own client (lib/watcher-core.mjs
 * buildRpcClient). A 404 means the server's switch is off: quiet, nothing
 * changes. Answers a word, never the body.
 * @returns {Promise<'off' | 'offered' | 'pinned' | 'failed'>}
 */
export async function offerComputerKey({ client, record, ownerId }) {
  const res = await client.post(COMPUTER_KEY_OFFER_PATH, computerKeyOffer(record, ownerId))
  if (res?.status === 404) return 'off'
  if (!res?.ok) return 'failed'
  return res.json?.pinned === true ? 'pinned' : 'offered'
}

/**
 * The one owner this computer's agents belong to on this backend, from their
 * own pairing files (userId only). Null when there is none or more than one:
 * then no offer is made.
 */
export function machineOwner(home, backendUrl, { fs = nodeFs } = {}) {
  const dir = join(home, '.bgos-agent')
  let names = []
  try {
    names = fs.readdirSync(dir)
  } catch {
    return null
  }
  const owners = new Set()
  for (const name of names) {
    if (name !== 'credentials.json' && !/^credentials-\d+\.json$/.test(name)) continue
    try {
      const entry = JSON.parse(fs.readFileSync(join(dir, name), 'utf8'))
      if (entry?.backendUrl === backendUrl && typeof entry.userId === 'string' && entry.userId) owners.add(entry.userId)
    } catch {
      // An unreadable pairing file names nobody.
    }
  }
  return owners.size === 1 ? [...owners][0] : null
}

/**
 * The watcher's start: make or load the key and offer it. Never throws, never
 * logs a key. `log` gets one short line.
 */
export async function offerAtStart({ home, credentials, client, log = () => {}, fs = nodeFs, platform = process.platform }) {
  try {
    if (windows(platform)) return 'windows_store_owed'
    const ownerId = machineOwner(home, credentials.backendUrl, { fs })
    if (!ownerId) return 'no_owner'
    const record = loadOrCreateComputerKey(home, credentials.machineId, { fs, platform })
    const outcome = await offerComputerKey({ client, record, ownerId })
    if (outcome === 'offered') log('subscriptions: offered this computer\'s key; the owner can allow it in the vault')
    if (outcome === 'failed') log('subscriptions: the computer key offer was not taken; it is offered again at the next start')
    return outcome
  } catch (error) {
    log(`subscriptions: no computer key offer (${error instanceof SubscriptionStoreError ? error.code : 'error'})`)
    return 'failed'
  }
}

/**
 * The owner's account key this computer trusts. The first delivery pins it;
 * a later one must name the same key. Answers true when the given key is the
 * pinned one (pinning it now when none was), false when another is pinned.
 */
export function checkAccountPin(home, ownerId, accountPublic, { fs = nodeFs, platform = process.platform, now = Date.now } = {}) {
  if (windows(platform)) throw fail('windows_store_owed')
  if (!B64URL_32.test(String(accountPublic ?? '')) || typeof ownerId !== 'string' || !ownerId) return false
  const dir = subscriptionStoreDir(home)
  const pinned = readRecord(dir, ACCOUNT_PIN_FILE_NAME, fs)
  if (pinned) return pinned.version === 1 && pinned.ownerId === ownerId && pinned.accountPublic === accountPublic
  const record = { version: 1, ownerId, accountPublic, pinnedAt: new Date(now()).toISOString() }
  if (writeRecord(dir, ACCOUNT_PIN_FILE_NAME, record, fs, true)) return true
  return checkAccountPin(home, ownerId, accountPublic, { fs, platform, now })
}

/** Exported for the tests: a raw X25519 public key from its secret. */
export const x25519PublicOf = (secretB64url) => rawX25519Public(Buffer.from(secretB64url, 'base64url'))
export { ED25519_SPKI_PREFIX }
