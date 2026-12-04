/**
 * SUBSCRIPTION TOKEN MASKS: the agent's own Claude setup token never leaves in
 * anything a person can open.
 *
 * A setup token from the owner's Subscriptions vault reaches one agent's
 * process as CLAUDE_CODE_OAUTH_TOKEN (lib/subscription-token.mjs, the
 * launcher). The agent can read it there; what this module decides is that no
 * tool of this plugin carries it out: a reply, a chat send, a peer or meeting
 * message, a board or artifact write, a status line, a schedule, an email or
 * a file named in one. The same rule the vault's secret masks keep: the exact
 * value, its trimmed form and its encoded forms (base64, base64url, URL
 * encoded, hex), with the spaces and line breaks a model may add in between
 * removed before the check.
 *
 * Pure: no env read except through `subscriptionTokenGuard(env)`, no network,
 * no clock. Nothing here prints, returns or logs the value.
 *
 * No em or en dashes in this file.
 */

/** The shortest value this guard watches. A token is far longer; a short one would match prose. */
export const SUBSCRIPTION_TOKEN_MIN_LENGTH = 16

/** What a blocked tool answers. Never the value or a part of it. */
export const SUBSCRIPTION_TOKEN_REFUSAL =
  "Not sent: it holds this agent's Claude sign in token. Never put that token in a message, a board, a file, a schedule or a status."

const WHITESPACE = /\s+/g

/**
 * Every form of one token this guard looks for: exact, trimmed, base64 (with
 * and without padding), base64url, URL encoded, and hex in both cases. Empty
 * when there is no token worth watching.
 * @param {unknown} token
 * @returns {string[]}
 */
export function tokenForms(token) {
  if (typeof token !== 'string') return []
  const trimmed = token.trim()
  if (trimmed.length < SUBSCRIPTION_TOKEN_MIN_LENGTH) return []
  const bytes = Buffer.from(trimmed, 'utf8')
  const base64 = bytes.toString('base64')
  const forms = new Set([
    trimmed,
    base64,
    base64.replace(/=+$/, ''),
    bytes.toString('base64url'),
    encodeURIComponent(trimmed),
    bytes.toString('hex'),
    bytes.toString('hex').toUpperCase(),
  ])
  if (token !== trimmed && token.length >= SUBSCRIPTION_TOKEN_MIN_LENGTH) forms.add(token)
  return [...forms].map((form) => form.replace(WHITESPACE, '')).filter((form) => form.length >= SUBSCRIPTION_TOKEN_MIN_LENGTH)
}

/** True when one string holds any form, also once its whitespace is removed and, for hex, in any case. */
function stringCarries(text, forms) {
  if (typeof text !== 'string' || !text) return false
  const compact = text.replace(WHITESPACE, '')
  const lower = compact.toLowerCase()
  for (const form of forms) {
    if (text.includes(form) || compact.includes(form)) return true
    if (/^[0-9a-f]+$/i.test(form) && lower.includes(form.toLowerCase())) return true
  }
  return false
}

/**
 * True when anything in a tool's arguments (strings at any depth, object keys
 * included) holds a form of the token. A value too deep or too large to walk
 * counts as carrying it: the guard fails closed.
 * @param {unknown} value
 * @param {readonly string[]} forms
 */
export function carriesToken(value, forms) {
  if (!forms.length) return false
  let budget = 20_000
  const walk = (node, depth) => {
    if (budget-- <= 0 || depth > 64) return true
    if (typeof node === 'string') return stringCarries(node, forms)
    if (node === null || typeof node !== 'object') return false
    if (Array.isArray(node)) return node.some((item) => walk(item, depth + 1))
    return Object.entries(node).some(([key, item]) => stringCarries(key, forms) || walk(item, depth + 1))
  }
  return walk(value, 0)
}

/** A log or status line with every form of the token replaced by a fixed word. */
export function scrubToken(text, forms) {
  let out = String(text ?? '')
  for (const form of forms) out = out.split(form).join('[hidden]')
  return out
}

/**
 * The guard of one process: the token this process was started with, read
 * once. `carries` decides a tool call, `scrub` cleans a log line, `secrets`
 * joins the email checks' list of this agent's own credentials.
 * @param {Record<string, string | undefined>} env
 */
export function subscriptionTokenGuard(env) {
  const forms = tokenForms(env?.CLAUDE_CODE_OAUTH_TOKEN)
  return {
    active: forms.length > 0,
    carries: (value) => carriesToken(value, forms),
    scrub: (text) => scrubToken(text, forms),
    secrets: forms.length ? [String(env.CLAUDE_CODE_OAUTH_TOKEN).trim()] : [],
  }
}
