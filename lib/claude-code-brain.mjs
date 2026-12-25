/**
 * A Claude Code agent's brain (BGOS mission 562 goal 2): the person's Claude
 * account, as before, or a provider (OpenRouter, Venice, any address) with a
 * key from the person's vault and a model.
 *
 * Isolation is the promise. The launcher (bin/hoai-core.mjs) reads THIS
 * agent's brain with THIS agent's own pairing before every start, keeps the
 * provider's key in its own memory behind a local relay or translator
 * (lib/brain-translator.mjs), and puts only that relay's loopback address,
 * its random local token and the model into the environment of the one
 * claude it starts for this agent and that session's private thread and
 * aside forks. Nothing is written to ~/.claude, to a
 * settings file, or to any file at all: the only thing kept on disk is a
 * fingerprint of the brain (no key, no address), so a changed brain starts a
 * fresh Claude Code session in the same chat.
 *
 * Pure and injectable, so the tests drive every branch with no network.
 */

import { createHash } from 'node:crypto'

/** The record of the brain the last start ran on (fingerprint only). */
export const BRAIN_RECORD_FILE_NAME = 'brain-applied.json'

/** The launcher could not read a provider brain or lost permission to use it. */
export const EXIT_BRAIN_UNREADABLE = 12

export const BRAIN_FETCH_TIMEOUT_MS = 5_000

/**
 * Every variable that decides which login, provider or model a claude uses.
 * A provider brain sets the first group and clears the rest; an account brain
 * puts every one of them back to what the launch itself carried.
 */
export const BRAIN_ENV_KEYS = Object.freeze([
  'HOAI_PROVIDER_BRIDGE',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
])

const MODEL_KEYS = [
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
]

const PROVIDERS = new Set(['openrouter', 'venice', 'other'])
const FORMATS = new Set(['anthropic', 'openai'])
// One line, printable, no spaces: a value that goes into a header.
const HEADER_SAFE = /^[\x21-\x7e]{1,512}$/

function loopbackHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]'
}

/** An https address, or plain http to this computer only (a local stand in). */
function cleanBase(value) {
  if (typeof value !== 'string') return null
  let url
  try {
    url = new URL(value.trim())
  } catch {
    return null
  }
  if (url.username || url.password || url.search || url.hash) return null
  if (url.protocol === 'https:') return url.toString().replace(/\/+$/, '')
  if (url.protocol === 'http:' && loopbackHost(url.hostname)) return url.toString().replace(/\/+$/, '')
  return null
}

function cleanText(value, max) {
  return typeof value === 'string' && value.trim() && value.length <= max && !/[\r\n\0]/.test(value) ? value.trim() : null
}

/**
 * The brain the backend answered, checked, or null for anything else.
 * @param {unknown} raw
 */
export function parseClaudeCodeBrain(raw) {
  if (!raw || typeof raw !== 'object') return null
  // The saved version rides on the account answer too (S2): the launcher
  // records it, and the daemon compares it on each connect.
  if (raw.source === 'account') {
    return Number.isSafeInteger(raw.version) && raw.version >= 0 ? { source: 'account', version: raw.version } : { source: 'account' }
  }
  if (raw.source !== 'provider') return null
  const provider = PROVIDERS.has(raw.provider) ? raw.provider : null
  const format = FORMATS.has(raw.format) ? raw.format : null
  const baseUrl = cleanBase(raw.baseUrl)
  const key = typeof raw.key === 'string' && HEADER_SAFE.test(raw.key) ? raw.key : null
  const modelId = cleanText(raw.modelId, 200)
  if (!provider || !format || !baseUrl || !key || !modelId) return null
  return {
    source: 'provider',
    provider,
    providerName: cleanText(raw.providerName, 80) ?? provider,
    baseUrl,
    format,
    key,
    modelId,
    modelName: cleanText(raw.modelName, 200) ?? modelId,
    version: Number.isSafeInteger(raw.version) ? raw.version : 0,
  }
}

/**
 * What a start ran on, without the key: the provider, the address, the format
 * and the model. A new key for the same model is the same conversation.
 */
export function brainFingerprint(brain) {
  if (!brain || brain.source !== 'provider') return 'account'
  const parts = ['provider', brain.provider, brain.baseUrl, brain.format, brain.modelId].join('\n')
  return `provider:${createHash('sha256').update(parts).digest('hex').slice(0, 32)}`
}

/** A version the server answered: a whole number from 0, else none. */
function knownVersion(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

/**
 * The record kept beside the agent's other state: no key, no address. It
 * keeps the brain's version when the server answered one (review
 * rvprovider1 S2): the daemon compares it with the saved version on each
 * connect, so a brain saved while the computer was away applies on return.
 */
export function brainRecordBody(brain, at) {
  const version = knownVersion(brain?.version)
  return `${JSON.stringify({
    fingerprint: brainFingerprint(brain),
    source: brain?.source === 'provider' ? 'provider' : 'account',
    ...(brain?.source === 'provider' ? { provider: brain.provider, modelId: brain.modelId } : {}),
    ...(version === null ? {} : { version }),
    at,
  })}\n`
}

/**
 * What the last start recorded; a launch that never recorded one ran on the
 * account. `version` is null when no version was recorded (an older launcher,
 * or none answered), and then nothing is compared with it.
 */
export function readBrainRecord(text) {
  if (text == null) return { fingerprint: 'account', source: 'account', version: null }
  try {
    const record = JSON.parse(text)
    const fingerprint = record?.fingerprint
    if (typeof fingerprint !== 'string' || !fingerprint.trim()) return null
    // Older account records carried only the account fingerprint.
    if (fingerprint === 'account' && (!Object.hasOwn(record, 'source') || record.source === 'account')) {
      return { fingerprint, source: 'account', version: knownVersion(record.version) }
    }
    if (record.source !== 'provider' || fingerprint === 'account') return null
    return { fingerprint, source: 'provider', version: knownVersion(record.version) }
  } catch {
    return null
  }
}

/**
 * The marker survives a host filtering Claude's own auth variables.
 * Older launchers only set the local token.
 * @param {Record<string, string | undefined>} env
 */
export function hasProviderBridge(env) {
  return env.HOAI_PROVIDER_BRIDGE === '1' || env.ANTHROPIC_AUTH_TOKEN?.startsWith('hoai-local-') === true
}

/**
 * A group or a shared person's lane can inherit an ordinary login, but
 * never the owner's local bridge.
 * @param {Record<string, string | undefined>} parent
 * @param {Record<string, string>} child The lane's allow-listed environment.
 */
export function stripProviderBridge(parent, child) {
  if (!hasProviderBridge(parent)) return
  delete child.HOAI_PROVIDER_BRIDGE
  delete child.ANTHROPIC_BASE_URL
  delete child.ANTHROPIC_AUTH_TOKEN
}

/**
 * Set this agent's brain on the environment its launcher hands claude.
 *
 * `previous` is what the last provider brain left (applyBrainEnv's own
 * answer). Each of those variables still holding what it left goes back to
 * what the launch itself carried (`launchEnv`); one that something else has
 * set since (the Helper's saved login, applied just before) is kept. So an
 * account brain undoes only the provider's own work. A provider then clears
 * every other login and sets the address and token of `local`, the relay or
 * translator its launcher runs (lib/brain-translator.mjs), and its model.
 *
 * The provider's key and address NEVER go into claude's environment (review
 * rvprovider1 S1: any process of the same user reads another's environment
 * with `ps eww`, another agent included). So a provider brain with no local
 * relay is refused here, before anything is set: the key stays in the
 * launcher's memory, and claude holds only a loopback address and a random
 * local token.
 *
 * Returns what this brain left, `{ name: value }`, null for a variable it
 * removed, to be passed back as `previous` next time.
 * @param {Record<string, string | undefined>} env
 * @param {any} brain
 * @param {{ launchEnv?: Record<string, string | undefined>, local?: { baseUrl: string, authToken: string } | null, previous?: Record<string, string | null> }} [opts]
 */
export function applyBrainEnv(env, brain, { launchEnv = {}, local = null, previous = {} } = {}) {
  const provider = brain?.source === 'provider'
  if (provider && !(typeof local?.baseUrl === 'string' && typeof local?.authToken === 'string')) {
    throw new Error('a provider brain needs its local relay: the key never goes into claude itself')
  }
  for (const [key, left] of Object.entries(previous ?? {})) {
    if (!BRAIN_ENV_KEYS.includes(key)) continue
    if ((env[key] ?? null) !== left) continue
    if (launchEnv[key] !== undefined) env[key] = launchEnv[key]
    else delete env[key]
  }
  if (!provider) {
    // A nested launch may inherit the parent's relay and its model.
    // Keep independent logins, gateway settings and cloud choices.
    if (hasProviderBridge(env)) {
      stripProviderBridge(env, env)
      for (const key of MODEL_KEYS) delete env[key]
    }
    return {}
  }
  for (const key of BRAIN_ENV_KEYS) delete env[key]
  env.HOAI_PROVIDER_BRIDGE = '1'
  env.ANTHROPIC_BASE_URL = local.baseUrl
  env.ANTHROPIC_AUTH_TOKEN = local.authToken
  for (const key of MODEL_KEYS) env[key] = brain.modelId
  const left = {}
  for (const key of BRAIN_ENV_KEYS) left[key] = env[key] ?? null
  return left
}

/**
 * GET integrations/claude-code-brain with this agent's own pairing, in one
 * header, no redirect, a short timeout. Only a valid untyped 404 means
 * this server lacks the route. The launcher checks the saved choice before
 * using the account on that server. Never throws.
 */
export async function fetchClaudeCodeBrain({ apiBase, token, assistantId, fetchImpl, timeoutMs = BRAIN_FETCH_TIMEOUT_MS }) {
  const base = cleanBase(apiBase)
  if (!base) return { ok: false, reason: 'invalid-backend', denied: true }
  if (typeof fetchImpl !== 'function') return { ok: false, reason: 'no-fetch' }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const url = `${base}/integrations/claude-code-brain?assistantId=${encodeURIComponent(String(assistantId))}`
    const res = await fetchImpl(url, {
      headers: { 'X-BGOS-Pairing': token, Accept: 'application/json' },
      redirect: 'error',
      signal: controller.signal,
    })
    if (res?.status === 404) {
      // A missing route returns a JSON object without a reason code. An
      // unreadable response or a typed pairing refusal is never that signal.
      const body = await res.json().catch(() => null)
      if (body && typeof body === 'object' && !Array.isArray(body)) {
        if (body.code === 'provider_brains_disabled') return { ok: false, reason: 'disabled', disabled: true, denied: true }
        if (!Object.hasOwn(body, 'code')) return { ok: false, reason: 'status-404', denied: true, missing: true }
      }
      return { ok: false, reason: 'status-404', denied: true }
    }
    // An invalid pairing or an unavailable vault key ends permission to use a previously read key.
    if ([401, 403, 409].includes(res?.status)) return { ok: false, reason: `status-${res.status}`, denied: true }
    if (!res || !res.ok) return { ok: false, reason: `status-${res?.status ?? 'none'}` }
    const brain = parseClaudeCodeBrain(await res.json())
    return brain ? { ok: true, brain } : { ok: false, reason: 'malformed' }
  } catch {
    return { ok: false, reason: 'unreachable' }
  } finally {
    clearTimeout(timer)
  }
}

/** One line for the launcher's log: never the key, never the address. */
export function brainLogLine(brain) {
  return brain?.source === 'provider'
    ? `${brain.providerName} model ${brain.modelId}${brain.format === 'openai' ? ' (through the local translator)' : ' (through the local relay)'}`
    : 'the Claude account'
}
