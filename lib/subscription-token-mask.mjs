/**
 * SUBSCRIPTION TOKEN MASKS: the agent's own Claude setup token never leaves in
 * anything a person can open.
 *
 * A setup token from the owner's Subscriptions vault reaches one agent's
 * process as CLAUDE_CODE_OAUTH_TOKEN (lib/subscription-token.mjs, the
 * launcher). The agent can read it there; what this module decides is that no
 * tool of this plugin carries it out: a reply, a chat send, a peer or meeting
 * message, a board or artifact write, a status line, a schedule or an email.
 * What is read is a tool's ARGUMENTS, an approval card's words and every body
 * the daemon itself posts. The content of a file is read only for an email's
 * files (the email checks): a file attached to a reply or a board is NOT
 * opened here, so a token written into such a file is not caught by this
 * module. The forms are the ones the vault's secret masks keep (contract
 * 18.3): the exact value, its trimmed form, base64 and base64url, each also
 * inside a longer base64 run at all three byte alignments, URL encoded, hex,
 * and the same encodings of its UTF-16LE bytes (and those bytes as text), with
 * the spaces and line breaks a model may add in between removed before the
 * check.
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
 * The base64 characters made only from the value's own bits when it sits at
 * byte offset 0, 1 or 2 of a longer run: a character whose six bits mix in an
 * unknown neighbour is left off each end. One fragment per alignment.
 * @param {Buffer} bytes
 * @returns {string[]}
 */
function base64Fragments(bytes) {
  return [0, 1, 2].map((offset) =>
    Buffer.concat([Buffer.alloc(offset), bytes])
      .toString('base64')
      .slice(Math.ceil((offset * 8) / 6), Math.floor(((offset + bytes.length) * 8) / 6)),
  )
}

/**
 * Every form of one token this guard looks for: exact, trimmed, URL encoded,
 * and for both its UTF-8 and its UTF-16LE bytes: base64 (with and without
 * padding), base64url, the fragment of a longer base64 or base64url run at
 * each of the three byte alignments, and hex in both cases; also the UTF-16LE
 * bytes read as text. Empty when there is no token worth watching.
 * @param {unknown} token
 * @returns {string[]}
 */
export function tokenForms(token) {
  if (typeof token !== 'string') return []
  const trimmed = token.trim()
  if (trimmed.length < SUBSCRIPTION_TOKEN_MIN_LENGTH) return []
  const forms = new Set([trimmed, encodeURIComponent(trimmed)])
  const utf8 = Buffer.from(trimmed, 'utf8')
  const utf16 = Buffer.from(trimmed, 'utf16le')
  forms.add(utf16.toString('latin1'))
  for (const bytes of [utf8, utf16]) {
    const base64 = bytes.toString('base64')
    forms.add(base64)
    forms.add(base64.replace(/=+$/, ''))
    forms.add(bytes.toString('base64url'))
    for (const fragment of base64Fragments(bytes)) {
      forms.add(fragment)
      forms.add(fragment.replace(/\+/g, '-').replace(/\//g, '_'))
    }
    forms.add(bytes.toString('hex'))
    forms.add(bytes.toString('hex').toUpperCase())
  }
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
  // Longest first, so a whole form is hidden before a fragment of it is.
  for (const form of [...forms].sort((a, b) => b.length - a.length)) out = out.split(form).join('[hidden]')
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

/** What a daemon originated send throws instead of posting a body that holds the token. */
export class SubscriptionTokenRefused extends Error {
  /** @param {string} label the route, never the body */
  constructor(label) {
    super(`${String(label ?? 'a send')}: not sent, it holds this agent's Claude sign in token`)
    this.name = 'SubscriptionTokenRefused'
    this.code = 'subscription_token_refused'
  }
}

/**
 * The one guard on every body the daemon itself posts (bgosPost, bgosPatch,
 * bgosPut in server.ts): a group lane's injected reply, an approval card, a
 * notice, a status. Those skip the tool handler's guard, so this is theirs.
 * Throws before any network when the body holds the token.
 * @param {{ carries: (value: unknown) => boolean }} guard
 * @param {unknown} body
 * @param {string} label
 */
export function assertSendCarriesNoToken(guard, body, label) {
  if (guard.carries(body) === true) throw new SubscriptionTokenRefused(label)
}

/**
 * True when an approval card would carry the token: its tool name, its
 * description or its input preview (a Bash preview with a bearer header). Such
 * a request is denied before any card, chat row or push exists.
 * @param {{ carries: (value: unknown) => boolean }} guard
 * @param {{ tool_name?: unknown, description?: unknown, input_preview?: unknown }} params
 */
export function permissionCardCarriesToken(guard, params) {
  return guard.carries([params?.tool_name, params?.description, params?.input_preview]) === true
}
