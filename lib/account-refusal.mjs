/**
 * A session that belongs to another Claude account (ACCTLOOP1, the owner's report of 15 Dec 2026).
 *
 * Claude Code keeps a conversation with the account it began on. Once the computer is signed in to
 * another one, the resumed session still comes up, live footer and all, and refuses every turn:
 * "This session belongs to another account, so nothing was sent. ..." The process stays up, so to
 * the launcher the agent looked healthy, and every relaunch resumed the same pinned session and met
 * the same refusal: a loop that never answers.
 *
 * THE ONE RULE (ACCTLOOP4; accountRule below is the only place that decides, bin/hoai-core.mjs reads
 * the facts and does what it says). A refusal STANDS from the moment Claude refuses until the session
 * this agent runs gives a real answer. Nothing else ends it: no restart, no exit, no new launcher.
 *
 *   While it stands:
 *   - The conversation is kept. It is changed only when the login is another one than the session's
 *     (the transcript's session-owner line against .claude.json), or when the two cannot be compared
 *     and Claude itself says so in words that cannot be an old line painted again. Then the session
 *     this agent had on that login is resumed, or ONE new one is started, and nothing is copied (THE
 *     ACCOUNT RULE, lib/gate-block.tcl): the old conversation stays on disk.
 *   - Otherwise the same session is restarted once, and refused again it is the stop.
 *   - Every exit of claude's own counts, whatever session, code or running time; the third within an
 *     hour is the stop, or the change of session when the login is known to differ. It proves nothing
 *     about the session (the crash rule starts no new one) or the identity flag (it stays).
 *   - The owner is told of one stop once.
 *   When no refusal stands, its words on the screen or in the conversation are history, like any other
 *   text, and every other rule of the launcher applies as if it had never been. A claude that was ended
 *   over such a line is started again on the same session.
 *
 * Plain JavaScript, node builtins only: the launcher runs on bare node.
 */
import { createHash } from 'node:crypto'

/** <statedir>/account-switch.json: what was done about a refusal and each login's session, so the rule
 *  "one, then stop" holds across launcher processes (run.sh starts a new one on every lap). */
export const ACCOUNT_SWITCH_FILE_NAME = 'account-switch.json'
/** <statedir>/account-notice.json: the launcher writes it, the daemon posts it (lib/account-notice.ts). */
export const ACCOUNT_NOTICE_FILE_NAME = 'account-notice.json'
/** How much of a transcript's end is read: a refused turn is a few hundred bytes. */
export const ACCOUNT_TAIL_BYTES = 256 * 1024
/** How much of its start: the session-owner line is in the first few hundred bytes of most. */
export const ACCOUNT_HEAD_BYTES = 64 * 1024
/** How much of a resumed transcript's end is searched for the words it may paint again. */
export const ACCOUNT_QUOTE_BYTES = 1024 * 1024
/** A session that answered is restarted, or replaced when no login can be compared, at most this often. */
export const ACCOUNT_AGAIN_MS = 60 * 60_000
/** This many exits of claude's own within ACCOUNT_AGAIN_MS, while a refusal stands, are the stop. */
export const ACCOUNT_EXITS = 3
/** Sessions the record remembers, newest last. */
const MAX_SESSIONS = 16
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

/** From the string table of Claude Code 2.1.347 (the same in 2.1.346 and 2.1.348). lib/gate-block.tcl
 *  has the same words for a start up screen. 'account' words say the login is not the one the session
 *  began with ("... sign in again with the account or API key it began with"); 'sign_in' words only ask
 *  for a restart and say nothing about whose session it is. */
const REFUSALS = [
  ['account', /^This session belongs to another account\b/],
  ['account', /^Nothing was sent: this session can't continue on your current sign-in\b/],
  ['sign_in', /^Restart Claude Code to finish signing in\b/],
]

/** Which refusal these words are, from their start, or null.
 *  @returns {'account' | 'sign_in' | null} */
export function accountRefusalWords(text) {
  const words = String(text ?? '').replace(/\s+/g, ' ').trim()
  return REFUSALS.find(([, refusal]) => refusal.test(words))?.[0] ?? null
}

const QUOTED = ['This session belongs to another account', 'Started as another account', "this session can't continue on your current sign-in", 'Restart Claude Code to finish signing in']
const QUOTED_RE = new RegExp(QUOTED.map((words) => words.replaceAll(' ', '(?:\\s|\\\\n)+')).join('|'))

/** Does this raw transcript hold a refusal's words as history: said by a person or an agent, or by Claude
 *  itself before the session answered again? Claude paints the old conversation again when it resumes, so
 *  on that launch the words alone are no start up screen. Only the refusal that still stands is no
 *  history: after one, the same words on the screen of the restart are the refusal again (ACCTLOOP3). */
export function quotesAccountRefusal(raw) {
  const stands = accountRefusalIn(raw, 0).refused !== null
  return String(raw ?? '').split('\n').some((line) => QUOTED_RE.test(line) && !(stands && ownRefusalIn(parsed(line)) !== null))
}

/** Which refusal's words these last words of a claude hold, anywhere in them, or null.
 *  @returns {'account' | 'sign_in' | null} */
export function refusalPaintedIn(screen) {
  const words = QUOTED_RE.exec(String(screen ?? ''))?.[0]
  return words ? (words.startsWith('Restart') ? 'sign_in' : 'account') : null
}

/**
 * What a start up screen the gate block named is worth. `words`: which refusal it is. `answered`: the
 * session answered in that very launch (`answeredAt`, `startedAt`), so nothing is refused, whatever was
 * painted. `certain`: no old line painted again. The block knows of quotes (quotesAccountRefusal), so only the
 * refusal that is still the conversation's last word (`lastWord`) can be one, and not the whole screen,
 * which names both logins.
 * @param {{ named: 'account' | 'sign_in', screen: string, lastWord: 'account' | 'sign_in' | null, answeredAt: number | null, startedAt: number }} input
 */
export function screenRefusal({ named, screen, lastWord, answeredAt, startedAt }) {
  return {
    words: named,
    answered: lastWord === null && answeredAt !== null && answeredAt >= startedAt,
    certain: lastWord !== named || /Logged\s+in\s+as/.test(String(screen ?? '')),
  }
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((part) => isRecord(part) && typeof part.text === 'string').map((part) => part.text).join(' ')
}

/** Which refusal this transcript entry is, when it is one the CLI itself wrote. It marks them
 *  (isApiErrorMessage, model <synthetic>), so a person or an agent quoting the sentence is never one. */
function ownRefusalIn(entry) {
  const message = entry?.type === 'assistant' && entry.isApiErrorMessage === true && isRecord(entry.message) ? entry.message : null
  return message?.model === '<synthetic>' ? accountRefusalWords(textOf(message.content)) : null
}

/**
 * What the end of a session's transcript says. `refused`: the newest word of the session itself,
 * written since `sinceMs` (this launch), is the CLI's own refusal (ownRefusalIn), and which one; a real
 * answer after it ends it. `answeredAt`: when the session last gave a real answer (0 when that line has
 * no time), or null when it never did.
 * @param {string | null | undefined} text
 * @param {number} sinceMs
 * @returns {{ refused: 'account' | 'sign_in' | null, answeredAt: number | null }}
 */
export function accountRefusalIn(text, sinceMs) {
  let refused = null
  let answeredAt = null
  for (const line of String(text ?? '').split('\n')) {
    const entry = line.trim() ? parsed(line) : null
    if (!entry || entry.type !== 'assistant' || entry.isSidechain === true) continue
    const message = isRecord(entry.message) ? entry.message : {}
    const at = Date.parse(entry.timestamp)
    if (entry.isApiErrorMessage === true) {
      const words = ownRefusalIn(entry)
      if (at >= sinceMs && words) refused = words
      continue
    }
    if (message.model === '<synthetic>') continue
    answeredAt = Number.isFinite(at) ? at : 0
    refused = null
  }
  return { refused, answeredAt }
}

// -- Whose session, and which login -------------------------------------------------------------------

/** A short mark of an account and its organization ("<account>.<organization>"), to tell one login from
 *  another. The ids themselves are never written anywhere. */
function accountKey(account, organization) {
  if (typeof account !== 'string' || !account) return null
  const mark = (id) => createHash('sha256').update(id).digest('hex').slice(0, 12)
  return `${mark(account)}.${typeof organization === 'string' && organization ? mark(organization) : ''}`
}

/** The login .claude.json's text names, or null. */
export function loginKeyOf(raw) {
  const account = parsed(raw)?.oauthAccount
  return isRecord(account) ? accountKey(account.accountUuid, account.organizationUuid) : null
}

/** The account a conversation belongs to, from the session-owner line Claude Code writes into its
 *  transcript (2.1.329 on; it never changes), or null when this text has none. */
export function sessionOwnerKey(raw) {
  for (const line of String(raw ?? '').split('\n')) {
    if (!line.startsWith('{') || !line.includes('"session-owner"')) continue
    const entry = parsed(line)
    const key = entry?.type === 'session-owner' ? accountKey(entry.accountUuid, entry.organizationUuid) : null
    if (key) return key
  }
  return null
}

/** Are two logins the same? Null when one was not read. The same account is the same login unless both
 *  name an organization and the two differ: some transcripts name none, and that is no proof of a switch. */
export function sameLogin(a, b) {
  if (!a || !b) return null
  const [accountA, organizationA] = a.split('.')
  const [accountB, organizationB] = b.split('.')
  return accountA === accountB && (!organizationA || !organizationB || organizationA === organizationB)
}

// -- What to do about a refusal -----------------------------------------------------------------------

/**
 * @typedef {{
 *   freshSession: string | null,                              // the last new session started for a switch
 *   at: number | null,                                        // when
 *   sessions: { sessionId: string, login: string | null }[],  // each with the login it belongs to, newest last
 *   restarted: { sessionId: string, at: number, login: string | null } | null, // the last session restarted instead, on which login
 *   relaunched: { sessionId: string, at: number, exits: number[] } | null,     // THE REFUSAL THAT STANDS: the session tried for
 *                                                             // it, when hoai last acted on it, and its claude's own exits since
 *   stopped: string | null,                                   // the session whose stop the owner was told about
 * }} AccountSwitch
 */
const NO_SWITCH = Object.freeze({ freshSession: null, at: null, sessions: Object.freeze([]), restarted: null, relaunched: null, stopped: null })
const idOf = (value) => (typeof value === 'string' && UUID_RE.test(value) ? value : null)
const timeOf = (value) => (Number.isFinite(value) ? value : null)
const loginOf = (value) => (typeof value === 'string' ? value : null)

/** The record as written, every field that is not what the launcher writes left out.
 *  @param {unknown} raw @returns {AccountSwitch} */
export function parseAccountSwitch(raw) {
  const value = parsed(raw)
  if (!value || value.schemaVersion !== 1) return NO_SWITCH
  // { sessionId, at } with what `more` reads beside them, or null.
  const launchOf = (entry, more) =>
    isRecord(entry) && idOf(entry.sessionId) && timeOf(entry.at) !== null ? { sessionId: entry.sessionId, at: entry.at, ...more(entry) } : null
  return {
    freshSession: idOf(value.freshSession),
    at: timeOf(value.at),
    sessions: (Array.isArray(value.sessions) ? value.sessions : [])
      .filter((entry) => isRecord(entry) && idOf(entry.sessionId))
      .map((entry) => ({ sessionId: entry.sessionId, login: loginOf(entry.login) }))
      .slice(-MAX_SESSIONS),
    restarted: launchOf(value.restarted, (entry) => ({ login: loginOf(entry.login) })),
    relaunched: launchOf(value.relaunched, (entry) => ({ exits: (Array.isArray(entry.exits) ? entry.exits : []).filter(Number.isFinite) })),
    stopped: idOf(value.stopped),
  }
}

/** @param {AccountSwitch} record */
export function accountSwitchBody(record) {
  return `${JSON.stringify({ schemaVersion: 1, ...record })}\n`
}

/** `sessions` with this one as the newest, and the login it was already known to belong to kept. */
export function rememberSession(sessions, sessionId, login) {
  const known = sessions.find((entry) => entry.sessionId === sessionId)
  return [...sessions.filter((entry) => entry !== known), { sessionId, login: known?.login ?? login }].slice(-MAX_SESSIONS)
}

/** The login this session belongs to: the one it was started or answered on here, else its transcript's. */
const loginOfSession = (record, sessionId, owner) => record.sessions.find((entry) => entry.sessionId === sessionId)?.login ?? owner

/** The record once a session has answered on `login`, or null when that says nothing new. Some transcripts
 *  name no owner, or an account without its organization; the answer names them, and then a later switch
 *  is known for one. A login that is known in full is never changed.
 *  @returns {AccountSwitch | null} */
export function learnLogin({ record, sessionId, owner, login }) {
  const known = loginOfSession(record, sessionId, owner)
  const full = (key) => Boolean(key) && !key.endsWith('.')
  if (!full(login) || full(known) || sameLogin(known, login) === false) return null
  return { ...record, sessions: [...record.sessions.filter((entry) => entry.sessionId !== sessionId), { sessionId, login }].slice(-MAX_SESSIONS) }
}

/**
 * A refused session: what now? accountRule asks; this is its choice between the sessions.
 *   'restart'  the same session once more: the login is not known to differ, or Claude asked for it
 *   'resume'   the session this agent had on the login signed in now
 *   'fresh'    one new session: the login differs from the session's account
 *   'stop'     nothing more helps until a person signs in; `outcome` is what to tell them
 * Only the 'account' words lead to another session. The 'sign_in' words ask for a restart and get one,
 * again when the login changed since the last, and then the stop: never 'resume' or 'fresh'.
 * `words` says which refusal, `owner` whose session the transcript says it is, `resumable` whether a
 * session can be resumed on this login. The login a session was started on here outranks `owner`: a
 * login whose two records disagree would otherwise look like another switch every time. With no login to
 * compare, only `certain` words (screenRefusal) prove another account.
 * @param {{ sessionId: string, words: 'account' | 'sign_in', certain?: boolean, record: AccountSwitch, owner: string | null,
 *   login: string | null, answeredAt: number | null, now: number, resumable?: (sessionId: string) => boolean }} input
 * @returns {{ action: 'restart' | 'fresh' } | { action: 'resume', sessionId: string } | { action: 'stop', outcome: 'fresh_refused' | 'restart_refused' }}
 */
export function decideAccountRefusal({ sessionId, words, certain = true, record, owner, login, answeredAt, now, resumable = () => true }) {
  const same = sameLogin(loginOfSession(record, sessionId, owner), login) ?? (certain ? null : true)
  const isFresh = record.freshSession === sessionId
  const another = () => {
    const earlier = record.sessions.findLast((entry) => entry.sessionId !== sessionId && sameLogin(entry.login, login) === true && resumable(entry.sessionId))
    return earlier ? { action: 'resume', sessionId: earlier.sessionId } : { action: 'fresh' }
  }
  if (words === 'account' && same !== true) {
    // The new session itself: no proof of another switch unless the login it was started on changed.
    const tooSoon = answeredAt === null || now - (record.at ?? 0) < ACCOUNT_AGAIN_MS
    if (isFresh && same === null && tooSoon) return { action: 'stop', outcome: 'fresh_refused' }
    return another()
  }
  if (words === 'account' && isFresh && answeredAt === null) return { action: 'stop', outcome: 'fresh_refused' }
  const last = record.restarted?.sessionId === sessionId ? record.restarted : null
  const helpedLongAgo = last !== null && answeredAt !== null && answeredAt > last.at && now - last.at >= ACCOUNT_AGAIN_MS
  if (last === null || helpedLongAgo || sameLogin(last.login, login) === false) return { action: 'restart' }
  return { action: 'stop', outcome: 'restart_refused' }
}

/** The record's refusal of this session, or null once the session has answered since hoai last acted on it. */
function standingIn(record, sessionId, answeredAt) {
  const acted = record.relaunched?.sessionId === sessionId ? record.relaunched : null
  return acted !== null && !(answeredAt !== null && answeredAt > acted.at) ? acted : null
}

/**
 * Does a refusal of this session still stand? It does while the refusal is the session's last word
 * (`refused`, accountRefusalIn from any launch), and after a start made for one, until the session has
 * answered since: a refusal on the start up screen leaves nothing in the transcript.
 * @param {{ sessionId: string, record: AccountSwitch, refused: 'account' | 'sign_in' | null, answeredAt: number | null }} input
 */
export function refusalStands({ sessionId, record, refused, answeredAt }) {
  return refused !== null || standingIn(record, sessionId, answeredAt) !== null
}

/**
 * THE ONE RULE (the head of this file). Two things can happen, `event`:
 *   'refused'  Claude refused this session, in it or on its start up screen; `words` is which refusal
 *   'exited'   its claude ended by itself; `words` is the refusal its last words hold, or null
 * What to do: 'none' (no refusal stands: not this rule's business), 'again' (the same session, as after
 * any exit), 'moved' (the next start is on another login, HOAI's own move: the same session is tried
 * there before anything else), 'mistaken' (the session had `answered` when its claude was ended over an
 * old line on its screen, screenRefusal: the same session at once, counted like an exit), 'restart',
 * 'resume' or 'fresh' (decideAccountRefusal; `sessionId` is the one to run), or 'stop' with the `outcome`
 * for the owner, whether to `tell` them now, and after how many `exits`. `record` is what must be on disk
 * BEFORE it is done: what is not remembered would be done again on every lap.
 * @param {{ event: 'refused' | 'exited', sessionId: string, words: 'account' | 'sign_in' | null, certain?: boolean, answered?: boolean,
 *   record: AccountSwitch, refused?: 'account' | 'sign_in' | null, moved?: boolean, owner: string | null, login: string | null,
 *   answeredAt: number | null, now: number, resumable?: (sessionId: string) => boolean, newId: () => string }} input
 * @returns {{ action: 'none' } | { action: 'again' | 'moved' | 'mistaken' | 'restart' | 'resume' | 'fresh', sessionId: string, record: AccountSwitch }
 *   | { action: 'stop', outcome: string, tell: boolean, exits?: number, record: AccountSwitch }}
 */
export function accountRule({ event, sessionId, words, certain, answered = false, record: onDisk, refused = null, moved = false, owner, login, answeredAt, now, resumable, newId }) {
  const standing = standingIn(onDisk, sessionId, answeredAt)
  // A stop ends with the refusal it was made for: after an answer, the next one is told again.
  const record = standing === null && onDisk.stopped === sessionId ? { ...onDisk, stopped: null } : onDisk
  if (event === 'exited' && words === null && !refusalStands({ sessionId, record, refused, answeredAt })) return { action: 'none' }
  const acted = (target, exits = []) => ({ ...record, relaunched: { sessionId: target, at: now, exits } })
  if (moved) return { action: 'moved', sessionId, record: acted(sessionId) }

  const choose = (which) => decideAccountRefusal({ sessionId, words: which, certain, record, owner, login, answeredAt, now, resumable })
  const withThisOne = (exits = []) => [...exits, now].filter((at) => at <= now && now - at < ACCOUNT_AGAIN_MS)
  let next
  if (answered) {
    // These exits are counted through the answers: each launch gives one.
    const exits = withThisOne(record.relaunched?.sessionId === sessionId ? record.relaunched.exits : [])
    if (exits.length < ACCOUNT_EXITS) return { action: 'mistaken', sessionId, record: acted(sessionId, exits) }
    next = { action: 'stop', outcome: 'keeps_exiting', exits: exits.length }
  } else if (event === 'refused') {
    next = choose(words)
  } else {
    const exits = withThisOne(standing?.exits)
    if (exits.length < ACCOUNT_EXITS) return { action: 'again', sessionId, record: { ...record, relaunched: { sessionId, at: standing?.at ?? now, exits } } }
    const differs = (words ?? refused) === 'account' && sameLogin(loginOfSession(record, sessionId, owner), login) === false
    next = differs ? choose('account') : { action: 'stop', outcome: record.freshSession === sessionId && answeredAt === null ? 'fresh_exits' : 'keeps_exiting', exits: exits.length }
  }

  const target = next.action === 'fresh' ? idOf(String(newId()).trim()) : next.action === 'resume' ? next.sessionId : sessionId
  // No id for a new session: nothing to start, so it ends where a new session that is refused does.
  if (target === null) next = { action: 'stop', outcome: 'fresh_refused' }
  if (next.action === 'stop') {
    // One stop is told once. A stop after exits starts their count again, so the person who restarts the
    // agent gets as many tries.
    const tell = record.stopped !== sessionId
    const at = tell ? now : standing.at
    return { ...next, tell, record: { ...record, stopped: sessionId, relaunched: { sessionId, at, exits: next.exits ? [] : (standing?.exits ?? []) } } }
  }
  const known = { ...acted(target), sessions: rememberSession(record.sessions, sessionId, owner), restarted: null, stopped: null }
  if (next.action === 'restart') return { action: 'restart', sessionId, record: { ...known, restarted: { sessionId, at: now, login } } }
  const changed = { ...known, sessions: rememberSession(known.sessions, target, login) }
  return { action: next.action, sessionId: target, record: next.action === 'fresh' ? { ...changed, freshSession: target, at: now } : changed }
}

/** Which refusal the gate block named this launch's screen (lib/gate-block.tcl), or null. Read from its
 *  own verdict, before the screen's words, which could say anything.
 *  @returns {'account' | 'sign_in' | null} */
export function accountScreenIn(status) {
  const why = / why=gate-refused:(account|unfinished)(?: |$)/.exec(String(status ?? '').trim().split(' screen=')[0])?.[1]
  return why ? (why === 'account' ? 'account' : 'sign_in') : null
}

// -- The owner's notice -------------------------------------------------------------------------------

const SIGN_IN_AND_RESTART =
  "On the agent's computer, sign in to Claude (run claude, then /login) with the account this agent should use, then restart the agent and send your last message again."
const NOTICES = Object.freeze({
  fresh_started: 'Started a new session after the account switch; the old conversation stays on the other account.',
  earlier_resumed: 'Went back to the conversation this agent had on the account signed in now; the one from the other account stays there.',
  fresh_refused: `Claude refuses this agent on the account this computer is signed in to now, in a new session too, so it stopped there. ${SIGN_IN_AND_RESTART}`,
  restart_refused: `Claude does not accept this agent's sign in, and a restart did not help, so it stopped there. Its conversation is kept. If the account has more than one organization, sign in to the one this conversation began in. ${SIGN_IN_AND_RESTART}`,
  fresh_exits: `Started a new session after the account switch, but Claude closes again each time it starts, so it stopped there. The old conversation stays on the other account. ${SIGN_IN_AND_RESTART}`,
  keeps_exiting: `Claude refused this agent's session, and now Claude closes again each time it starts, so it stopped there. Its conversation is kept. ${SIGN_IN_AND_RESTART}`,
})
export const ACCOUNT_NOTICE_OUTCOMES = Object.freeze(Object.keys(NOTICES))
const KEY_RE = /^[A-Za-z0-9:._-]{1,120}$/

/** `at` is in the key: going back to the same session a second time is news again. */
export function accountNoticeBody({ sessionId, outcome, at }) {
  const iso = new Date(at).toISOString()
  return `${JSON.stringify({ schemaVersion: 1, key: `${sessionId}:${outcome}:${iso}`, outcome, at: iso })}\n`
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
  return NOTICES[notice.outcome] ?? NOTICES.fresh_refused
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
