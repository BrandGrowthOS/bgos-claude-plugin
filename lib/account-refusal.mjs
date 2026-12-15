/**
 * A session that belongs to another Claude account (ACCTLOOP1, the owner's report of 15 Dec 2026).
 *
 * Claude Code keeps a conversation with the account it began on. Once the computer is signed in to
 * another one, the resumed session still comes up, live footer and all, and refuses every turn:
 * "This session belongs to another account, so nothing was sent. ..." The process stays up, so to
 * the launcher the agent looked healthy, and every relaunch resumed the same pinned session and met
 * the same refusal: a loop that never answers.
 *
 * bin/hoai-core.mjs asks here whether the session is refused, and starts ONE new session on the
 * current login instead. Nothing of the old conversation is copied (THE ACCOUNT RULE,
 * lib/gate-block.tcl); it stays on disk. When the new session is refused too, it stops.
 *
 * Plain JavaScript, node builtins only: the launcher runs on bare node.
 */
import { createHash } from 'node:crypto'

/** <statedir>/account-switch.json: the last new session started for an account switch, so the rule
 *  "one, then stop" holds across launcher processes (run.sh starts a new one on every lap). */
export const ACCOUNT_SWITCH_FILE_NAME = 'account-switch.json'
/** <statedir>/account-notice.json: the launcher writes it, the daemon posts it (lib/account-notice.ts). */
export const ACCOUNT_NOTICE_FILE_NAME = 'account-notice.json'
/** How much of a transcript's end is read: a refused turn is a few hundred bytes. */
export const ACCOUNT_TAIL_BYTES = 256 * 1024
/** After a stop, how often the launcher looks whether the login changed. */
export const ACCOUNT_RECHECK_MS = 60_000
export const ACCOUNT_POST_TIMEOUT_MS = 5_000

const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
const parsed = (raw) => {
  try {
    const value = JSON.parse(String(raw ?? ''))
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

/** From the string table of Claude Code 2.1.347 (the same in 2.1.346). lib/gate-block.tcl has the
 *  same words for a start up screen. */
const REFUSALS = [
  /^This session belongs to another account\b/,
  /^Nothing was sent: this session can't continue on your current sign-in\b/,
  /^Restart Claude Code to finish signing in\b/,
]

/** Do these words, from their start, say the session belongs to another account? */
export function isAccountRefusalText(text) {
  const words = String(text ?? '').replace(/\s+/g, ' ').trim()
  return REFUSALS.some((refusal) => refusal.test(words))
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((part) => isRecord(part) && typeof part.text === 'string').map((part) => part.text).join(' ')
}

/**
 * What the end of a session's transcript says. `refused`: the newest word of the session itself,
 * written since `sinceMs` (this launch), is the CLI's own refusal. The CLI marks it (isApiErrorMessage,
 * model <synthetic>), so a person or an agent quoting the sentence is never one, and a real answer
 * after it ends it. `answered`: the session gave a real answer at any time.
 * @param {string | null | undefined} text
 * @param {number} sinceMs
 * @returns {{ refused: boolean, answered: boolean }}
 */
export function accountRefusalIn(text, sinceMs) {
  let refused = false
  let answered = false
  for (const line of String(text ?? '').split('\n')) {
    const entry = line.trim() ? parsed(line) : null
    if (!entry || entry.type !== 'assistant' || entry.isSidechain === true) continue
    const message = isRecord(entry.message) ? entry.message : {}
    if (entry.isApiErrorMessage === true) {
      const at = Date.parse(entry.timestamp)
      if (at >= sinceMs && message.model === '<synthetic>' && isAccountRefusalText(textOf(message.content))) refused = true
      continue
    }
    if (message.model === '<synthetic>') continue
    answered = true
    refused = false
  }
  return { refused, answered }
}

/**
 * A refused session: start a new one, or stop? Stop only when the refused session IS the new one
 * started for this switch, it never answered, and the login is still the one it was started on. A
 * login that cannot be read is no proof of another switch.
 * @param {{ sessionId: string, record: ReturnType<typeof parseAccountSwitch>, answered: boolean, login: string | null }} input
 * @returns {'fresh' | 'stop'}
 */
export function decideAccountRefusal({ sessionId, record, answered, login }) {
  if (!record || record.freshSession !== sessionId || answered) return 'fresh'
  return login !== null && record.login !== null && login !== record.login ? 'fresh' : 'stop'
}

/** @param {unknown} raw */
export function parseAccountSwitch(raw) {
  const value = parsed(raw)
  if (!value || value.schemaVersion !== 1 || !UUID_RE.test(value.freshSession)) return null
  return {
    fromSession: UUID_RE.test(value.fromSession) ? value.fromSession : null,
    freshSession: value.freshSession,
    login: typeof value.login === 'string' ? value.login : null,
    stopped: value.stopped === true,
  }
}

export function accountSwitchBody({ fromSession, freshSession, login, stopped = false }) {
  return `${JSON.stringify({ schemaVersion: 1, fromSession, freshSession, login, stopped })}\n`
}

/** A short mark of the signed in account and organization from .claude.json's text, to tell one login
 *  from another; null when it names none. The ids themselves are never written anywhere. */
export function loginKeyOf(raw) {
  const account = parsed(raw)?.oauthAccount
  if (!isRecord(account) || typeof account.accountUuid !== 'string' || !account.accountUuid) return null
  return createHash('sha256').update(`${account.accountUuid} ${account.organizationUuid ?? ''}`).digest('hex').slice(0, 12)
}

/** Did the gate block refuse this launch's screen as the account case (lib/gate-block.tcl)? Read from
 *  its own verdict, before the screen's words, which could say anything. */
export function isAccountRefusedLaunch(status) {
  return / why=gate-refused:account(?: |$)/.test(String(status ?? '').trim().split(' screen=')[0])
}

// -- The owner's notice -------------------------------------------------------------------------------

export const ACCOUNT_NOTICE_OUTCOMES = Object.freeze(['fresh_started', 'fresh_refused'])
const KEY_RE = /^[A-Za-z0-9:._-]{1,120}$/

export function accountNoticeBody({ freshSession, outcome, at }) {
  return `${JSON.stringify({ schemaVersion: 1, key: `${freshSession}:${outcome}`, outcome, at: new Date(at).toISOString() })}\n`
}

/** The launcher's note to the daemon, or null when ANY field is not what the launcher writes: no text
 *  ever comes from the file, so nothing in it can put words in front of the owner. */
export function parseAccountNotice(raw) {
  const value = parsed(raw)
  if (!value || value.schemaVersion !== 1) return null
  if (typeof value.key !== 'string' || !KEY_RE.test(value.key)) return null
  if (!ACCOUNT_NOTICE_OUTCOMES.includes(value.outcome)) return null
  if (typeof value.at !== 'string' || !Number.isFinite(Date.parse(value.at))) return null
  return { key: value.key, outcome: value.outcome, at: value.at }
}

/** @param {{ outcome: string }} notice */
export function accountNoticeText(notice) {
  return notice.outcome === 'fresh_started'
    ? 'Started a new session after the account switch; the old conversation stays on the other account.'
    : 'Claude refuses this agent on the account this computer is signed in to now, in a new session too, so it stopped there. ' +
        "On the agent's computer, sign in to Claude (run claude, then /login) with the account this agent should use, then restart the agent and send your last message again."
}

/**
 * The owner's own main chat with this agent in a peers/inbox answer, or null. The rule of
 * deafNoticeChat (lib/channel-liveness.ts) without its history: never a group, never a chat the
 * server says is somebody else's; when the server names nobody, only the single main chat there is.
 */
export function ownerMainChat(chats, assistantId, ownerUserId) {
  if (!Array.isArray(chats)) return null
  const main = chats.filter((chat) => isRecord(chat) && chat.kind === 'main' && Number(chat.assistantId) === Number(assistantId) && Number.isInteger(chat.id))
  const userOf = (chat) => String(chat.userId ?? chat.user_id ?? '').trim()
  const owners = ownerUserId ? main.find((chat) => userOf(chat) === ownerUserId) : undefined
  if (owners) return owners.id
  const unnamed = main.filter((chat) => userOf(chat) === '')
  return main.length === 1 && unnamed.length === 1 ? unnamed[0].id : null
}

/**
 * Post the notice from the launcher itself: the one case with no daemon, when the new session was
 * refused on its start up screen. The agent's own pairing, in a header, never after a redirect.
 * Never throws; false when anything at all went wrong.
 * @returns {Promise<boolean>}
 */
export async function postAccountNotice({ apiBase, token, assistantId, ownerUserId, text, fetchImpl, now = Date.now(), timeoutMs = ACCOUNT_POST_TIMEOUT_MS }) {
  const controller = new AbortController()
  let timer
  const late = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort()
      resolve(false)
    }, timeoutMs)
  })
  const call = (path, init = {}) =>
    fetchImpl(`${apiBase}/${path}`, {
      ...init,
      headers: { 'X-BGOS-Pairing': token, ...init.headers },
      redirect: 'error',
      signal: controller.signal,
    })
  const post = async () => {
    try {
      const inbox = await call('peers/inbox', { headers: { 'X-Caller-Assistant-Id': String(assistantId) } })
      if (!inbox?.ok) return false
      const chatId = ownerMainChat((await inbox.json())?.chats, assistantId, ownerUserId)
      if (chatId === null || controller.signal.aborted) return false
      const sent = await call('send-message', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chatId,
          assistantId: Number(assistantId),
          text,
          sender: 'assistant',
          sentDate: new Date(now).toISOString(),
          hasAttachment: false,
          files: [],
          // lib/session-status-contract.ts POSTED_BY_FIELD: the connection speaks, not the session.
          postedBy: 'connection',
        }),
      })
      return sent?.ok === true
    } catch {
      return false
    }
  }
  try {
    return await Promise.race([post(), late])
  } finally {
    clearTimeout(timer)
  }
}
