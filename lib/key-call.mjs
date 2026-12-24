/**
 * key-call: the parts of vault_key_call (lib/vault-tools.ts), one HTTPS request
 * with an API key the owner saved in their vault.
 *
 * WHO DOES WHAT. This process names the key and describes the request, signs a
 * digest of it with the agent's own identity, and gets a one use ticket from
 * the server. The owner's desktop app on this computer checks all of that,
 * opens the key, adds it, sends the request and hands the answer back with the
 * key masked. No key ever reaches this process, so nothing here can leak one.
 *
 * RULES HELD HERE.
 *   - The signed shapes are frozen: the plugin, the server and the desktop
 *     each check the same golden vector (test/vault-key-call.test.ts).
 *   - The whole request is checked (keyCallOf) before anything is sent anywhere,
 *     the set up of a new computer included.
 *   - The desktop's record is used only when it is private to this user (see
 *     readDesktopDoor for Windows) and behind no link, and its door only on
 *     127.0.0.1, over a plain socket. A plain http.request is carried to
 *     HTTP_PROXY by bun, and by node with NODE_USE_ENV_PROXY, and
 *     would hand a proxy the door's token (lib/vault-key/loopback.mjs).
 *   - A refusal is a fixed code and a fixed sentence. Only two sentences of
 *     the desktop's are passed on, those that name the key's service.
 *
 * Plain JavaScript, node builtins only. No em or en dashes in this file.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import { join } from 'node:path'
import { fileIdentityFromStat, sameKnownFile } from './helper-account-launch.mjs'
import { VaultError, signIntentText, verifyIntentText } from './vault-host.mjs'
import { sendLoopback } from './vault-key/loopback.mjs'

/** A key call intent's life, a fill's too. The server allows 65 s ahead, so this computer's clock may be 10 s fast. */
const KEY_CALL_INTENT_TTL_MS = 55_000
const BODY_MAX_BYTES = 8 * 1024 * 1024
/** The desktop's door takes 12 MiB of JSON. 64 KiB of it are left for the ticket and the signed intent. */
const CALL_JSON_MAX_BYTES = 12 * 1024 * 1024 - 64 * 1024
/**
 * The largest answers given in the tool result, text and anything else; a larger one is saved to a file.
 * Claude Code drops a result over about 25,000 tokens, and base64 costs far more tokens a byte than text.
 */
const INLINE_TEXT_MAX_BYTES = 32 * 1024
const INLINE_BINARY_MAX_BYTES = 8 * 1024
/** Where larger answers go, inside the folder the agent runs in, and for how long. */
const KEY_CALL_FOLDER = ['.hoai', 'key-calls']
const KEY_CALL_FILE = /^call-[0-9a-f]{16}\.(?:json|txt|bin)$/
const KEY_CALL_KEEP_MS = 7 * 24 * 60 * 60_000
/** The desktop gives the service 180 s. */
const DOOR_DEADLINE_MS = 200_000
/** 16 MiB of answer, in base64 or escaped as JSON. */
const DOOR_ANSWER_MAX_BYTES = 24 * 1024 * 1024
const DOOR_RECORD_MAX_BYTES = 4096

const HEADER_REFUSED = "Leave out the key's own header and connection headers. HOAI adds the key itself. Nothing was sent."
const NO_USABLE_ANSWER = 'The HOAI desktop app did not give a usable answer. The request may have reached the service, so do not repeat it without asking your owner.'

/** What each code of a key call says to the agent. */
export const KEY_CALL_MESSAGES = Object.freeze({
  VAULT_REQUEST_REFUSED: 'HOAI refused this key call. Check the key with vault_items and try again once; do not retry in a loop.',
  VAULT_KEY_NOT_FOUND: "No API key with that name is saved in this agent's vault. Call vault_items to see the names, or ask your owner to save the key in your vault.",
  VAULT_KEY_AMBIGUOUS: 'More than one saved key has that name. Use the id from vault_items.',
  VAULT_KEY_SERVER_OLD: "HOAI's server does not offer key calls yet. Try again later.",
  VAULT_KEY_DESKTOP_NOT_HERE: "Your owner's HOAI desktop app is not open on this computer. Ask your owner to open it and sign in, then try again.",
  VAULT_KEY_DOOR_EXPOSED: "The HOAI desktop app's local record is not private to this user, so it was not used.",
  VAULT_KEY_DESKTOP_OLD: 'The HOAI desktop app on this computer is too old for key calls. Ask your owner to update it.',
  VAULT_KEY_DESKTOP_REFUSED: "The HOAI desktop app refused this agent's local request. Ask your owner to restart the desktop app.",
  VAULT_KEY_TOO_LARGE_TO_RETURN: 'The request reached the service, but its answer is too large to return here and this agent has no folder to save it in.',
  VAULT_KEY_SAVE_FAILED: 'The request reached the service, but its answer could not be saved in your folder. Do not repeat the request without asking your owner.',
  // The desktop's reasons, as VAULT_KEY_ and the reason in upper case.
  VAULT_KEY_BAD_REQUEST: 'The key call was not in the right shape, so nothing was sent.',
  VAULT_KEY_DIGEST_MISMATCH: 'The request does not match what was signed, so nothing was sent.',
  VAULT_KEY_APP_NOT_READY: 'The HOAI desktop app on this computer is not signed in or did not answer. Ask your owner to open it.',
  VAULT_KEY_NOT_ALLOWED: "HOAI could not confirm this agent may use this key. Ask your owner to check that the key is in this agent's Vault.",
  VAULT_KEY_SERVICE_UNKNOWN: 'HOAI does not know which service this key is for, so it was not sent. HOAI sends a key only to its own service: Gemini, OpenAI, Anthropic, OpenRouter, xAI, Groq, Mistral, DeepSeek, Perplexity or ElevenLabs. Ask your owner to name the key after its service.',
  VAULT_KEY_SERVICE_UNCLEAR: 'HOAI could not tell for sure which service this key is for, so it was not sent. A key from another provider, a gateway or a proxy cannot be used yet. If the key is from a service HOAI knows, ask your owner to name it after that service only.',
  VAULT_KEY_SHAPE_MISMATCH: 'This key does not look like a key of the service it is named for, so it was not sent.',
  VAULT_KEY_WRONG_HOST: 'This key belongs to another service than this address. Nothing was sent.',
  VAULT_KEY_HEADER_REFUSED: HEADER_REFUSED,
  VAULT_KEY_TOO_LARGE: 'The request is larger than HOAI allows for a key call. Nothing was sent.',
  VAULT_KEY_ANSWER_TOO_LARGE: 'The service answered, but its answer is larger than HOAI allows for a key call. The request ran, so do not repeat it without asking your owner.',
  VAULT_KEY_TIMED_OUT: 'No usable answer came back from the service. The request may have reached it, so do not repeat it without asking your owner.',
  VAULT_KEY_SEND_FAILED: 'The request could not be sent to the service.',
  VAULT_KEY_BUSY: 'Too many key calls are running. Try again in a moment.',
})

const DESKTOP_REASONS = new Set(['bad_request', 'digest_mismatch', 'app_not_ready', 'not_allowed', 'service_unknown', 'service_unclear',
  'shape_mismatch', 'wrong_host', 'header_refused', 'too_large', 'answer_too_large', 'timed_out', 'send_failed', 'busy'])
/** The reasons whose sentence names a service, which only the desktop knows. */
const NAMES_SERVICE = new Set(['shape_mismatch', 'wrong_host'])

/** What a door status other than 200 means. None of these sent anything. */
const DOOR_STATUS = new Map([[400, 'VAULT_KEY_DESKTOP_REFUSED'], [401, 'VAULT_KEY_DESKTOP_REFUSED'], [403, 'VAULT_KEY_DESKTOP_REFUSED'],
  [404, 'VAULT_KEY_DESKTOP_OLD'], [405, 'VAULT_KEY_DESKTOP_REFUSED'], [413, 'VAULT_KEY_TOO_LARGE'],
  [503, 'VAULT_KEY_DESKTOP_NOT_HERE']]) // It is closing.

/** A refusal; `says` stands in for the code's own sentence. */
function refuse(code, says) {
  return Object.assign(new VaultError(code), says ? { says } : {})
}

// -- The request --------------------------------------------------------------

/** The key's own headers, and those the connection decides. */
const REFUSED_HEADERS = new Set(['authorization', 'proxy-authorization', 'x-goog-api-key', 'x-api-key', 'xi-api-key', 'api-key', 'cookie', 'host',
  'content-length', 'transfer-encoding', 'connection', 'upgrade', 'te', 'trailer', 'expect', 'accept-encoding'])

/** A plain lower case DNS name with a dot: no IP address, no closing dot. The server takes nothing more. */
const isDnsName = (host) => host.length <= 253 &&
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?=[a-z0-9-]*[a-z])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host)

const badInput = (says) => refuse('VAULT_INPUT_INVALID', `${says} Nothing was sent.`)

/**
 * The call exactly as it is signed and sent: headers lower case and sorted by
 * code unit, the body a string. Throws a refusal for anything else.
 * @param {{ url: string, method?: string, headers?: Record<string, string>, body?: string }} input
 */
export function keyCallOf({ url, method = 'POST', headers = {}, body = '' }) {
  let parsed
  try { parsed = new URL(url) } catch {}
  if (!parsed || parsed.protocol !== 'https:' || parsed.href !== url || parsed.username || parsed.password || parsed.port || url.includes('#') ||
    !isDnsName(parsed.hostname)) {
    throw badInput('Give the full HTTPS address as a browser writes it, on the standard port, with no user name, password or # part, for example https://api.openai.com/v1/models.')
  }
  const pairs = Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value])
  if (pairs.some(([name]) => REFUSED_HEADERS.has(name))) throw refuse('VAULT_KEY_HEADER_REFUSED')
  if (new Set(pairs.map(([name]) => name)).size !== pairs.length ||
    !pairs.every(([name, value]) => /^[a-z0-9-]{1,64}$/.test(name) && /^[\x20-\x7e]{0,2048}$/.test(value))) {
    throw badInput('Give each header once, with letters, digits and hyphens in its name and at most 2048 plain ASCII characters in its value.')
  }
  pairs.sort(([a], [b]) => (a < b ? -1 : 1))
  if (!body.isWellFormed()) throw badInput('The body is not valid text.')
  const call = { method, url, headers: pairs, body }
  if (Buffer.byteLength(body) > BODY_MAX_BYTES || Buffer.byteLength(JSON.stringify(call)) > CALL_JSON_MAX_BYTES) throw refuse('VAULT_KEY_TOO_LARGE')
  return { call, host: parsed.hostname }
}

export function keyCallRequestText({ method, url, headers, body }) {
  return JSON.stringify(['hoai-vault-key-call-request-v1', method, url, headers, body])
}

export function keyCallDigest(call) {
  return createHash('sha256').update(keyCallRequestText(call)).digest('base64url')
}

// -- The signed intent ----------------------------------------------------------

const INTENT_FIELDS = ['version', 'ownerId', 'assistantId', 'vaultAssistantId', 'vaultId', 'itemId', 'revision', 'host', 'digest', 'nonce', 'expiresAt']
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

export function keyCallIntentText(i) {
  return JSON.stringify(['hoai-vault-key-call-v1', i.ownerId, i.assistantId, i.vaultAssistantId, i.vaultId, i.itemId, i.revision, i.host, i.digest, i.nonce, i.expiresAt])
}

function intentShapeOk(i, now) {
  return Boolean(i) && typeof i === 'object' && Object.keys(i).length === INTENT_FIELDS.length && INTENT_FIELDS.every((k) => Object.hasOwn(i, k)) &&
    i.version === 1 &&
    [i.assistantId, i.vaultAssistantId, i.revision].every((n) => Number.isSafeInteger(n) && n > 0) &&
    Number.isSafeInteger(i.expiresAt) && i.expiresAt > now && i.expiresAt <= now + 65_000 &&
    [i.vaultId, i.itemId, i.nonce].every((s) => typeof s === 'string' && UUID.test(s)) &&
    typeof i.ownerId === 'string' && i.ownerId.length > 0 && i.ownerId.length <= 128 &&
    typeof i.host === 'string' && isDnsName(i.host) &&
    typeof i.digest === 'string' && /^[A-Za-z0-9_-]{43}$/.test(i.digest)
}

export function signKeyCallIntent(intent, signingSecret) {
  return signIntentText(keyCallIntentText(intent), signingSecret)
}

export function verifyKeyCallIntent(intent, signature, identityPublic, now = Date.now()) {
  return intentShapeOk(intent, now) && verifyIntentText(keyCallIntentText(intent), signature, identityPublic)
}

/** A fresh intent for one item, host and request digest. */
export function buildKeyCallIntent({ ownerId, assistantId, vaultAssistantId, vaultId, itemId, revision, host, digest, now = Date.now() }) {
  return { version: 1, ownerId, assistantId, vaultAssistantId, vaultId, itemId, revision, host, digest, nonce: randomUUID(), expiresAt: now + KEY_CALL_INTENT_TTL_MS }
}

/**
 * The one saved API key `key` names: by id, else by name (case and outer spaces
 * ignored) or exact env name.
 * @param {Record<string, unknown>[]} rows
 * @param {string} key
 */
export function findKeyItem(rows, key) {
  const keys = rows.filter((row) => row.kind === 'api_key')
  const byId = keys.find((row) => row.id === key)
  if (byId) return byId
  const fold = (/** @type {string} */ name) => name.trim().toLowerCase()
  const named = keys.filter((row) => (typeof row.name === 'string' && fold(row.name) === fold(key)) || row.envName === key)
  if (named.length !== 1) throw refuse(named.length ? 'VAULT_KEY_AMBIGUOUS' : 'VAULT_KEY_NOT_FOUND')
  return named[0]
}

// -- The desktop's door -----------------------------------------------------------

const RECORD_UNUSABLE = "The HOAI desktop app's local record could not be read, so nothing was sent. Ask your owner to restart the desktop app."

/**
 * The port and token of the desktop app on this computer, from the record it
 * keeps while it is open. Read as strictly as the image holder's
 * (lib/vault-key/holder-client.mjs readHolderDiscovery): no link, only this
 * user's, the same file once open, and small.
 *
 * Windows has no owner and mode bits to read, and its access list is not asked
 * for: the desktop does not set one on this file. The door token is not what
 * authorises a key call (the signed intent and the server's ticket are), and
 * the plugin's bundled browser shim already drives the browser with this same
 * record without an access list check. Every other check stays.
 * @param {{ home: string, platform?: string }} input
 * @returns {Promise<{ port: number, token: string }>}
 */
export async function readDesktopDoor({ home, platform = process.platform }) {
  const folder = join(home, '.hoai')
  const path = join(folder, 'agent-browser.json')
  const exposed = () => refuse('VAULT_KEY_DOOR_EXPOSED')
  let handle
  try {
    if ((await fsPromises.lstat(folder)).isSymbolicLink()) throw exposed()
    const stat = await fsPromises.lstat(path, { bigint: true })
    if (!stat.isFile()) throw exposed()
    if (platform !== 'win32' && (stat.uid !== BigInt(process.getuid?.() ?? -1) || (stat.mode & 0o777n) !== 0o600n)) throw exposed()
    handle = await fsPromises.open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const opened = await handle.stat({ bigint: true })
    if (!sameKnownFile(fileIdentityFromStat(opened), fileIdentityFromStat(stat)) || opened.ctimeNs !== stat.ctimeNs) throw exposed()
    const bytes = Buffer.alloc(DOOR_RECORD_MAX_BYTES + 1)
    let length = 0
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length)
      if (!bytesRead) break
      length += bytesRead
    }
    if (length > DOOR_RECORD_MAX_BYTES) throw refuse('VAULT_UNAVAILABLE', RECORD_UNUSABLE)
    const record = JSON.parse(bytes.toString('utf8', 0, length))
    const port = Number(/^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})(?:[/?#]|$)/.exec(String(record?.url))?.[1])
    if (!(port <= 65_535) || typeof record.token !== 'string' || !/^[0-9a-f]{64}$/.test(record.token)) throw refuse('VAULT_UNAVAILABLE', RECORD_UNUSABLE)
    return { port, token: record.token }
  } catch (error) {
    if (error instanceof VaultError) throw error
    const code = /** @type {{ code?: string }} */ (error)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') throw refuse('VAULT_KEY_DESKTOP_NOT_HERE')
    if (code === 'EACCES' || code === 'EPERM' || code === 'ELOOP') throw exposed()
    throw refuse('VAULT_UNAVAILABLE', RECORD_UNUSABLE)
  } finally {
    await handle?.close()
  }
}

/**
 * One POST to the desktop's /key-call. Resolves the HTTP status and the body
 * bytes (empty unless the status is 200); rejects a refusal.
 * @param {{ door: { port: number, token: string }, payload: unknown, deadlineMs?: number }} input
 * @returns {Promise<{ status: number, bytes: Buffer }>}
 */
export function postKeyCall({ door, payload, deadlineMs = DOOR_DEADLINE_MS }) {
  const body = Buffer.from(JSON.stringify(payload))
  // No Connection: close. A desktop that answers before it has read the body
  // would then reset the socket, and its answer could be lost with it.
  const headers = { Host: `127.0.0.1:${door.port}`, Authorization: `Bearer ${door.token}`, 'Content-Type': 'application/json', 'Content-Length': String(body.length) }
  return new Promise((resolve, reject) => {
    let connected = false
    /** @type {import('node:net').Socket | null} */
    let socket = null
    const timer = setTimeout(() => {
      stop(connected ? refuse('VAULT_KEY_TIMED_OUT', 'The request took too long. It may have reached the service.') : refuse('VAULT_KEY_DESKTOP_NOT_HERE'))
      socket?.destroy()
    }, deadlineMs)
    // Only the first of these counts; a promise settles once.
    const stop = (/** @type {Error} */ error) => { clearTimeout(timer); reject(error) }
    const lost = () => stop(connected ? refuse('VAULT_UNAVAILABLE', NO_USABLE_ANSWER) : refuse('VAULT_KEY_DESKTOP_NOT_HERE'))
    const receive = async (/** @type {import('node:stream').PassThrough & { statusCode: number, complete?: boolean }} */ res) => {
      const chunks = []
      let length = 0
      try {
        if (res.statusCode === 200) {
          for await (const chunk of res) {
            length += chunk.length
            if (length > DOOR_ANSWER_MAX_BYTES) return stop(refuse('VAULT_KEY_ANSWER_TOO_LARGE'))
            chunks.push(chunk)
          }
          if (!res.complete) return lost()
        }
        clearTimeout(timer)
        resolve({ status: res.statusCode, bytes: Buffer.concat(chunks) })
      } catch { lost() } finally { res.destroy() }
    }
    try {
      socket = sendLoopback(door.port, headers, body, receive, (/** @type {import('node:net').Socket} */ s) => { s.once('connect', () => { connected = true }) }, lost, '/key-call')
      if (!socket) stop(refuse('VAULT_UNAVAILABLE', 'This computer could not open a local connection to the HOAI desktop app. Nothing was sent.'))
    } catch { lost() }
  })
}

/** Whether text or bytes carry one of these secrets. */
const carries = (/** @type {string | Buffer} */ hay, /** @type {string[]} */ secrets) => secrets.some((secret) => hay.includes(secret))

/**
 * The desktop's answer, checked: the service's status, content type and bytes.
 * Throws a refusal for a refused call, an answer in another shape, and one that
 * carries a secret of this process.
 * @param {{ status: number, bytes: Buffer }} reply
 * @param {string[]} secrets
 */
export function readKeyCallAnswer(reply, secrets) {
  const refused = DOOR_STATUS.get(reply.status)
  if (refused) throw refuse(refused)
  const unusable = () => refuse('VAULT_UNAVAILABLE', NO_USABLE_ANSWER)
  let answer
  try { answer = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(reply.bytes)) } catch { throw unusable() }
  if (answer?.ok === false) {
    const reason = DESKTOP_REASONS.has(answer.reason) ? answer.reason : 'not_allowed'
    const { says } = answer
    // One plain line: no control, format or line separator characters.
    const plain = NAMES_SERVICE.has(reason) && typeof says === 'string' && says.trim() !== '' && says.length <= 300 &&
      !/[\p{C}\p{Zl}\p{Zp}]/u.test(says) && !carries(says, secrets)
    throw refuse(`VAULT_KEY_${reason.toUpperCase()}`, plain ? says : undefined)
  }
  if (answer?.ok !== true || !Number.isInteger(answer.status) || answer.status < 100 || answer.status > 599 || typeof answer.body !== 'string') throw unusable()
  const text = answer.encoding === 'utf8'
  if (!text && answer.encoding !== 'base64') throw unusable()
  const bytes = Buffer.from(answer.body, text ? 'utf8' : 'base64')
  if (!text && bytes.toString('base64') !== answer.body) throw unusable()
  const contentType = typeof answer.contentType === 'string' && answer.contentType.length <= 200 ? answer.contentType : ''
  if (carries(contentType, secrets) || carries(answer.body, secrets) || carries(bytes, secrets)) throw unusable()
  return { status: answer.status, contentType, body: answer.body, bytes, text }
}

/** Whether an answer goes in the tool result itself. */
export const answerFitsInline = (/** @type {{ bytes: Buffer, text: boolean }} */ { bytes, text }) =>
  bytes.length <= (text ? INLINE_TEXT_MAX_BYTES : INLINE_BINARY_MAX_BYTES)

/** Removes this tool's own files past their time. Best effort: it never throws, and a link is never one of them. */
async function sweepKeyCallAnswers(/** @type {string} */ folder) {
  const names = await fsPromises.readdir(folder).catch(() => [])
  for (const name of names) {
    if (!KEY_CALL_FILE.test(name)) continue
    const path = join(folder, name)
    try {
      const stat = await fsPromises.lstat(path)
      if (stat.isFile() && Date.now() - stat.mtimeMs > KEY_CALL_KEEP_MS) await fsPromises.unlink(path)
    } catch {}
  }
}

/**
 * Saves a large answer in the agent's folder, private to this user and through
 * no link, after removing the ones older than 7 days. Returns its path.
 * @param {{ workspace: string | undefined, contentType: string, bytes: Buffer, text: boolean }} input
 */
export async function saveKeyCallAnswer({ workspace, contentType, bytes, text }) {
  if (!workspace) throw refuse('VAULT_KEY_TOO_LARGE_TO_RETURN')
  const ext = !text ? 'bin' : /^[^;]*[/+]json\s*(?:;|$)/i.test(contentType) ? 'json' : 'txt'
  try {
    let folder = workspace
    for (const name of KEY_CALL_FOLDER) {
      folder = join(folder, name)
      await fsPromises.mkdir(folder, { mode: 0o700 }).catch((error) => { if (error?.code !== 'EEXIST') throw error })
      if (!(await fsPromises.lstat(folder)).isDirectory()) throw Error('not a real folder')
    }
    // So the agent's own `git add -A` never commits an answer. `wx` keeps what is there and follows no link.
    // Best effort: the request has run, so its answer is saved either way.
    await fsPromises.writeFile(join(folder, '.gitignore'), '*\n', { flag: 'wx', mode: 0o600 }).catch(() => {})
    await sweepKeyCallAnswers(folder)
    const path = join(folder, `call-${randomBytes(8).toString('hex')}.${ext}`)
    const handle = await fsPromises.open(path, 'wx', 0o600)
    try { await handle.writeFile(bytes) } catch (error) {
      await fsPromises.rm(path, { force: true })
      throw error
    } finally { await handle.close() }
    return path
  } catch {
    throw refuse('VAULT_KEY_SAVE_FAILED')
  }
}
