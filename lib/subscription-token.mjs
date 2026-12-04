/**
 * THE SETUP TOKEN OF ONE AGENT, from the owner's Subscriptions vault.
 *
 * The owner chose, per agent, which Claude token it runs on. A main agent
 * uses the normal sign in on its computer (nothing here changes for it). An
 * agent the owner put on the setup token gets that subscription's saved
 * setup token, which the owner's own device sealed to exactly the computers
 * the owner allowed. This module asks the server for it with the Helper's
 * watcher pairing (GET vault/subscriptions/delivery/:assistantId) and opens
 * it here, on this computer, with this computer's own key
 * (lib/subscription-computer-key.mjs).
 *
 * The server is not trusted for any of it. Before anything is opened this
 * computer checks, from what it verifies itself:
 *   - the owner's account key is the one it pinned on first use;
 *   - the signed state and the sealed record are each signed by a device that
 *     account key certified, never an agent device, never a revoked one;
 *   - the state is the agent's own owner's, and lists THIS agent on THIS
 *     subscription with the setup token, and on no other subscription;
 *   - this computer is listed there with its OWN keys;
 *   - the record is for that state, subscription and kind, and is sealed to
 *     exactly the computers the state lists with keys, each with the key the
 *     state pinned: none missing, none extra, none swapped.
 * Any failure answers a fixed word and no token. The value is never printed,
 * logged, stored or returned in an error.
 *
 * Twin of frontend/electron-app/agent-browser/vault-host-crypto.cjs (the same
 * device certificate frame, wrap and seal); node:crypto only.
 *
 * No em or en dashes in this file.
 */
import { createPrivateKey, createPublicKey, diffieHellman, createDecipheriv, hkdfSync, verify } from 'node:crypto'
import * as nodeFs from 'node:fs'
import { join } from 'node:path'

import { checkAccountPin, readComputerKey } from './subscription-computer-key.mjs'

/** The token shape `claude setup-token` prints (the plugin's LANE_TOKEN_RE). */
export const SUBSCRIPTION_TOKEN_RE = /^[A-Za-z0-9._~+/=-]{16,4096}$/
export const DELIVERY_PATH = 'vault/subscriptions/delivery'
const STATE_LABEL = 'hoai-subscription-vault-state-v1\n'
const VALUE_LABEL = 'hoai-subscription-value-v1\n'
const DEVICE_CERT_LABEL = 'bgos-device-cert-v1'
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')
const DELIVERY_MAX_BYTES = 2_000_000
/** The record's exact keys (the contract's value record): a plain value field, or anything else, is refused. */
const RECORD_KEYS = [
  'computers', 'devices', 'kind', 'ownerId', 'revision', 'scope', 'sealed', 'signature', 'signerDeviceId',
  'subscriptionId', 'vaultId', 'version',
].join(',')
/** The refusal words the server sends with a 409 (its `code`). Anything else reads as refused. */
const SERVER_REFUSALS = new Set(['not_signed_in', 'computer_not_allowed', 'no_setup_token', 'value_stale'])

const b64 = (s) => Buffer.from(String(s), 'base64url')
export const canonical = (v) =>
  v === null || typeof v !== 'object'
    ? JSON.stringify(v)
    : Array.isArray(v)
      ? '[' + v.map(canonical).join(',') + ']'
      : '{' +
        Object.keys(v)
          .sort()
          .map((k) => JSON.stringify(k) + ':' + canonical(v[k]))
          .join(',') +
        '}'

const edPublicRaw = (raw) => createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' })
const xPrivate = (raw) => createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, raw]), format: 'der', type: 'pkcs8' })
const xPublic = (raw) => createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' })

function framed(...fields) {
  return Buffer.concat(
    fields.flatMap((value) => {
      const bytes = Buffer.from(value)
      const length = Buffer.alloc(4)
      length.writeUInt32BE(bytes.length)
      return [length, bytes]
    }),
  )
}

/** A signature check that never throws: a malformed key or signature is a no. */
function verified(text, publicKey, signature) {
  try {
    const sig = b64(signature)
    if (sig.length !== 64) return false
    return verify(null, Buffer.from(text), publicKey, sig)
  } catch {
    return false
  }
}

/** One owner device the account key certified, live, and not an agent's. */
function ownerDevice(devices, deviceId, accountPublic) {
  if (!Array.isArray(devices) || typeof deviceId !== 'string') return null
  const d = devices.find((device) => device && device.id === deviceId)
  if (!d || d.revokedAt || d.role === 'agent' || !['phone', 'desktop'].includes(d.role)) return null
  try {
    const cert = framed(DEVICE_CERT_LABEL, d.id, b64(d.signingPublic), d.platform, d.role, d.createdAt)
    if (b64(d.signingPublic).length !== 32) return null
    return verified(cert, edPublicRaw(b64(accountPublic)), d.certificate) ? d : null
  } catch {
    return null
  }
}

function signedBy(body, label, devices, accountPublic) {
  if (!body || typeof body !== 'object') return false
  const { signature, ...rest } = body
  const device = ownerDevice(devices, body.signerDeviceId, accountPublic)
  if (!device) return false
  try {
    return verified(label + canonical(rest), edPublicRaw(b64(device.signingPublic)), signature)
  } catch {
    return false
  }
}

function openSealed(key, sealed, aad) {
  const data = b64(sealed.ciphertext)
  if (data.length < 17) throw new Error('sealed')
  const d = createDecipheriv('aes-256-gcm', key, b64(sealed.nonce))
  d.setAAD(Buffer.from(aad))
  d.setAuthTag(data.subarray(-16))
  return Buffer.concat([d.update(data.subarray(0, -16)), d.final()])
}

function unwrapKey(secret, envelope, aad) {
  const privateKey = xPrivate(secret)
  const recipient = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32)
  const sender = b64(envelope.ephemeralPublic)
  const shared = diffieHellman({ privateKey, publicKey: xPublic(sender) })
  const key = Buffer.from(hkdfSync('sha256', shared, Buffer.concat([sender, recipient]), Buffer.from(aad), 32))
  try {
    return openSealed(key, envelope, aad)
  } finally {
    key.fill(0)
    shared.fill(0)
  }
}

/** The AAD of one lane of a record (twin: the app's seal and the server's check). */
export function valueContext(record, lane, id = '') {
  return canonical([
    'hoai-subscription-value-v1',
    record.ownerId,
    record.vaultId,
    record.subscriptionId,
    record.kind,
    record.revision,
    lane,
    id,
  ])
}

const no = (reason) => ({ ok: false, reason })

/**
 * Verify one setup token delivery and open it. Pure apart from the crypto:
 * the caller supplies the account key it pinned (or null on first use) and
 * this computer's key record.
 * @returns {{ ok: true, token: string, accountPublic: string, subscriptionId: string } | { ok: false, reason: string }}
 */
export function openSetupTokenDelivery(delivery, { assistantId, ownerId, machineId, computerKey, pinnedAccountPublic = null }) {
  const agent = Number(assistantId)
  if (!delivery || delivery.tokenType !== 'setup_token') return no('not_setup_token')
  const { state, record, devices, accountPublic, subscriptionId } = delivery
  if (typeof accountPublic !== 'string' || b64(accountPublic).length !== 32) return no('account_key_invalid')
  if (pinnedAccountPublic !== null && pinnedAccountPublic !== accountPublic) return no('account_key_changed')
  if (!state || state.version !== 1 || state.scope !== 'subscriptions' || state.ownerId !== ownerId) return no('state_not_owner')
  if (!signedBy(state, STATE_LABEL, devices, accountPublic)) return no('state_signature')
  if (!Array.isArray(state.subscriptions)) return no('state_shape')
  // This agent is on one subscription, the one delivered, with the setup token.
  const holding = state.subscriptions.filter((s) => Array.isArray(s?.agents) && s.agents.some((a) => a?.assistantId === agent))
  if (holding.length !== 1 || holding[0].id !== subscriptionId) return no('agent_not_listed')
  const sub = holding[0]
  if (sub.provider !== 'claude' || sub.kind !== 'plan') return no('agent_not_listed')
  const entries = sub.agents.filter((a) => a?.assistantId === agent)
  if (entries.length !== 1 || entries[0].tokenType !== 'setup_token') return no('agent_not_on_setup_token')
  // The computers allowed for the setup token: exactly those the state pinned a key for.
  const keyed = (Array.isArray(sub.computers) ? sub.computers : []).filter((c) => c && c.key)
  const own = keyed.filter((c) => c.machineId === machineId)
  if (
    own.length !== 1 ||
    own[0].key.publicKey !== computerKey.publicKey ||
    own[0].key.identityPublic !== computerKey.identityPublic
  )
    return no('computer_not_listed')
  // The record: this state's vault, this subscription, the setup token, signed by an owner device.
  if (
    !record ||
    typeof record !== 'object' ||
    Object.keys(record).sort().join(',') !== RECORD_KEYS ||
    record.version !== 1 ||
    record.scope !== 'subscription-value' ||
    record.ownerId !== ownerId ||
    record.vaultId !== state.id ||
    record.subscriptionId !== sub.id ||
    record.kind !== 'setup_token' ||
    !Number.isSafeInteger(record.revision) ||
    record.revision <= 0
  )
    return no('record_shape')
  if (!signedBy(record, VALUE_LABEL, devices, accountPublic)) return no('record_signature')
  // Sealed to exactly the listed computers, each with its pinned key.
  const sealedTo = Array.isArray(record.computers) ? record.computers : []
  const seen = new Set()
  for (const c of sealedTo) {
    if (!c || seen.has(c.machineId)) return no('not_sealed_to_listed')
    seen.add(c.machineId)
    const listed = keyed.find((k) => k.machineId === c.machineId)
    if (!listed || listed.key.publicKey !== c.publicKey) return no('not_sealed_to_listed')
  }
  if (seen.size !== keyed.length || keyed.some((k) => !seen.has(k.machineId))) return no('not_sealed_to_listed')
  const wrap = sealedTo.find((c) => c.machineId === machineId)
  if (!wrap || wrap.publicKey !== computerKey.publicKey) return no('not_sealed_to_listed')
  let valueKey
  try {
    valueKey = unwrapKey(b64(computerKey.secretKey), wrap.key, valueContext(record, 'computer', machineId))
    if (valueKey.length !== 32) return no('open_failed')
    const bytes = openSealed(valueKey, record.sealed, valueContext(record, 'value'))
    const token = bytes.toString('utf8')
    bytes.fill(0)
    if (!SUBSCRIPTION_TOKEN_RE.test(token)) return no('token_shape')
    return { ok: true, token, accountPublic, subscriptionId: sub.id }
  } catch {
    return no('open_failed')
  } finally {
    valueKey?.fill(0)
  }
}

function readJson(path, fs) {
  try {
    const st = fs.lstatSync(path)
    if (!st.isFile() || st.size > 1024 * 1024) return null
    return JSON.parse(fs.readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

const normalizeApiBase = (url) => {
  let base = String(url ?? '').trim().replace(/\/+$/, '')
  if (!base) return ''
  if (!/\/api\/v1$/.test(base)) base = `${base}/api/v1`
  return base
}

/** The agent's own pairing owner (userId) on the watcher's backend, or null. Never its credential. */
function agentOwner({ home, assistantId, env, fs, backendUrl }) {
  const dir = join(home, '.bgos-agent')
  const explicit = String(env?.BGOS_CREDENTIALS_PATH ?? '').trim()
  const own = join(dir, `credentials-${assistantId}.json`)
  const entry = readJson(explicit || (fs.existsSync(own) ? own : join(dir, 'credentials.json')), fs)
  if (!entry || Number(entry.assistantId) !== Number(assistantId) || typeof entry.userId !== 'string' || !entry.userId) return null
  if (entry.backendUrl !== backendUrl) return null
  return entry.userId
}

/**
 * The launcher's one call: the setup token for this agent, or a word why not.
 * Quiet words (`off`, `none`, `sign_in`, `no_watcher`, `no_computer_key`) mean
 * the launch is exactly as before. Never throws.
 * @param {{ home: string, assistantId: string | number, env?: Record<string, string | undefined>,
 *   fetchImpl?: (url: string, init?: any) => Promise<any>, fs?: any, platform?: string, timeoutMs?: number }} params
 * @returns {Promise<{ ok: true, token: string } | { ok: false, reason: string }>}
 */
export async function fetchSubscriptionToken({
  home,
  assistantId,
  env = {},
  fetchImpl = globalThis.fetch,
  fs = nodeFs,
  platform = process.platform,
  timeoutMs = 5000,
}) {
  try {
    if (!/^\d{1,16}$/.test(String(assistantId ?? ''))) return no('none')
    const watcher = readJson(join(home, '.bgos-agent', 'watcher', 'credentials.json'), fs)
    if (!watcher || typeof watcher.token !== 'string' || !watcher.token || typeof watcher.machineId !== 'string') return no('no_watcher')
    let computerKey
    try {
      computerKey = readComputerKey(home, watcher.machineId, { fs, platform })
    } catch (error) {
      return no(typeof error?.code === 'string' ? error.code : 'store_unreadable')
    }
    if (!computerKey) return no('no_computer_key')
    const ownerId = agentOwner({ home, assistantId, env, fs, backendUrl: watcher.backendUrl })
    if (!ownerId) return no('no_owner')
    const apiBase = normalizeApiBase(watcher.backendUrl)
    if (!apiBase || typeof fetchImpl !== 'function') return no('no_watcher')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    timer.unref?.()
    let res
    let text = ''
    try {
      res = await fetchImpl(`${apiBase}/${DELIVERY_PATH}/${assistantId}`, {
        method: 'GET',
        headers: { 'X-BGOS-Pairing': watcher.token, Accept: 'application/json' },
        signal: controller.signal,
      })
      text = typeof res.text === 'function' ? await res.text() : ''
    } catch {
      return no('unreachable')
    } finally {
      clearTimeout(timer)
    }
    if (res.status === 404) return no('off')
    if (text.length > DELIVERY_MAX_BYTES) return no('answer_too_large')
    let body = null
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      body = null
    }
    if (res.status === 409) {
      const word = typeof body?.code === 'string' ? body.code : typeof body?.reason === 'string' ? body.reason : ''
      return no(SERVER_REFUSALS.has(word) ? word : 'refused')
    }
    if (!res.ok || !body) return no('unreachable')
    if (body.tokenType === null) return no('none')
    if (body.tokenType === 'sign_in') return no('sign_in')
    if (body.tokenType !== 'setup_token') return no('none')
    let pinned = null
    // The account key: compared to the pin, and pinned on the first delivery only after every check passed.
    const result = openSetupTokenDelivery(body, { assistantId, ownerId, machineId: watcher.machineId, computerKey, pinnedAccountPublic: null })
    if (!result.ok) return result
    try {
      pinned = checkAccountPin(home, ownerId, result.accountPublic, { fs, platform })
    } catch (error) {
      return no(typeof error?.code === 'string' ? error.code : 'store_unreadable')
    }
    if (!pinned) return no('account_key_changed')
    return { ok: true, token: result.token }
  } catch {
    return no('failed')
  }
}

/** The words a launch says nothing about: the launch is as it always was. */
export const QUIET_REASONS = new Set(['off', 'none', 'sign_in', 'no_watcher', 'no_computer_key', 'windows_store_owed'])

/** The login variables a setup token replaces in the child's env (never CLAUDE_CONFIG_DIR). */
const LOGIN_KEYS = ['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']

/**
 * Put the token into ONE child's env: every other login variable goes (an
 * API key would bill by use instead), the agent's own config folder stays.
 * With no token the env is left exactly as it is.
 */
export function applySubscriptionToken(childEnv, token, platform = process.platform) {
  if (typeof token !== 'string' || !SUBSCRIPTION_TOKEN_RE.test(token)) return childEnv
  for (const key of Object.keys(childEnv)) {
    const name = platform === 'win32' ? key.toUpperCase() : key
    if (LOGIN_KEYS.includes(name)) delete childEnv[key]
  }
  childEnv.CLAUDE_CODE_OAUTH_TOKEN = token
  // The mark that this token is the owner's subscription, never a person's:
  // a person lane that inherits the agent's login drops it (lib/lane-core.mjs).
  childEnv[SUBSCRIPTION_TOKEN_MARK] = '1'
  return childEnv
}

/** Set beside a subscription setup token in an agent's env; it carries no value. */
export const SUBSCRIPTION_TOKEN_MARK = 'HOAI_SUBSCRIPTION_SETUP_TOKEN'
