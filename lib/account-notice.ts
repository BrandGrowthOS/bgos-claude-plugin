/**
 * The owner's word after HOAI answered Claude Code's account screen.
 *
 * When the Claude login on this computer changes, a resumed agent stops on "This session belongs to
 * another account". The gate (lib/gate-block.tcl, the account rule) answers it with Copy to <the
 * login this computer uses now> and continue, then Continue, only when the screens name that login,
 * and the launch records the gates an Enter went to: `<stamp> outcome=live answered=[channels account
 * copy] ...`, in ~/.bgos-agent/<id>/launch-status, or in account-launch beside it for a hoai a person
 * started (the newer of the two is this launch).
 *
 * This daemon reads that line every few seconds, as tokens only. A chat was copied when BOTH were
 * answered, account (Copy) and copy (Continue), and the session then came up: outcome=live, or
 * no-live-marker, words on the screen and no start up screen among them, when its footer came too
 * late to be read. That is this agent's RETURN, looked at once: one daemon is one launch (claude
 * starts it and ends it), and the launch's stamp, kept in account-notice-posted, tells a daemon
 * started again on it. A line older than ACCOUNT_NOTICE_MAX_AGE_MS is an old launch, never told late.
 * An agent that was RUNNING when the login changed is answered by the watcher (lib/watcher-account.mjs),
 * which leaves account-answer.json beside those files: `outcome: "answered"` and when. That is a return
 * too, once per answer, with a mark of its own.
 *
 * ONE NOTE PER COMPUTER. One login change brings every agent back, so the note is the computer's and not
 * the agent's: the agents of one owner agree in a folder they share who sends it (lib/account-note-share.ts),
 * and it goes into the owner's own chat with that agent, the deaf warning's way. Every daemon also looks
 * there for a note somebody began and nobody sent, its own return or not, so an agent that died in between
 * loses nothing. Where the folder cannot be used, each agent tells its own return, as before: a note too
 * many, never none.
 *
 * WHERE A PERSON WAITS. An agent whose own chat (a main chat, the owner's or that of a person the agent is
 * shared with, never a group) has a person's message waiting says ACCOUNT_BACK_LINE there too. The daemon
 * of a running agent knows those messages; a daemon that started with the return is handed the unanswered
 * ones again by its first read of the chats, which may end a little after the launch is seen
 * (WAITING_WINDOW_MS). That line is for whoever wrote, so it names no login and no account. It is not the answer
 * they wait for: server.ts passes over these texts where it looks for the agent's reply (isAccountNoticeText).
 *
 * All words are fixed. No word of the files, the screen or the login ever reaches a chat. A saved account
 * of the app is named the way the app does, by the name the owner gave it there, never by a login.
 *
 *   posted        the computer's note went out from here
 *   shared        this agent came back, and another agent has told the owner or is doing it
 *   duplicate     this return was already looked at
 *   stale         the status line is too old to be this launch
 *   post_failed   the note could not be sent; tried again in a minute, here or by another agent
 *   retry_later   inside a minute of a failed send
 *   none          no file, a launch that did not copy the chat, or a login that cannot be read yet
 */

import { createHash } from 'node:crypto'
import { relative, resolve, sep } from 'node:path'
import { accountNoteShare, accountOfChange, isSavedAccountKey } from './account-note-share.ts'
import { isManagedProfile } from './helper-account-launch.mjs'
import { accountsRoot, readAccountRegistry } from './helper-accounts.mjs'

/** The supervised launch's status file (bin/hoai-core.mjs LAUNCH_STATUS_FILE_NAME). */
export const LAUNCH_STATUS_FILE = 'launch-status'
/** What a hoai a person started records instead (bin/hoai-core.mjs ACCOUNT_LAUNCH_FILE_NAME). */
export const ACCOUNT_LAUNCH_FILE = 'account-launch'
/** What the watcher answered for a running agent (lib/watcher-account.mjs ACCOUNT_ANSWER_FILE_NAME). */
export const ACCOUNT_ANSWER_FILE = 'account-answer.json'
/** The stamp of the last launch this agent's daemon has dealt with. */
export const ACCOUNT_NOTICE_POSTED_FILE_NAME = 'account-notice-posted'
/** The same for the last answer of a running agent. */
export const ACCOUNT_ANSWER_POSTED_FILE_NAME = 'account-answer-posted'
export const ACCOUNT_NOTICE_POLL_MS = 3_000
export const ACCOUNT_NOTICE_RETRY_MS = 60_000
export const ACCOUNT_NOTICE_MAX_AGE_MS = 15 * 60_000

/** How long after a return a daemon that started with it still looks for the messages it was handed at its start. */
export const WAITING_WINDOW_MS = 60_000
/** Looks at a login that cannot be read, a tick apart, before it counts as unknown: Claude Code may be writing it. */
const LOGIN_LOOKS = 5
/** A claim on the note outlives the longest send by this much. */
const CLAIM_MARGIN_MS = 15_000

const ONCE = 'You get this note once, not one from every agent.'
export const ACCOUNT_NOTICE_TEXT =
  `The Claude login on this computer changed, and your agents here are coming back on the new one, each with its chat. Claude Code asked which login to continue on, and HOAI chose the one this computer uses now. ${ONCE}`
/** For whoever wrote to this agent and waits for its answer. */
export const ACCOUNT_BACK_LINE = 'This agent is back and can answer your message now.'

const SAVED_NOTE_START = 'Your agents on this computer that use '
/** Is this row of the agent's own one of the texts above? They stand in the chat as the agent's words and answer
 *  nobody: a message they follow still waits. The whole text must be ours, so a reply that quotes them is a reply. */
export function isAccountNoticeText(text: unknown): boolean {
  if (typeof text !== 'string') return false
  const said = text.trim()
  if (said === ACCOUNT_BACK_LINE) return true
  const note = said.endsWith(`\n\n${ACCOUNT_BACK_LINE}`) ? said.slice(0, -ACCOUNT_BACK_LINE.length).trim() : said
  return note === ACCOUNT_NOTICE_TEXT || (note.startsWith(SAVED_NOTE_START) && note.endsWith(ONCE))
}

/** A saved account, by the name its owner gave it in the app; null when that could not be read. */
export type SavedAccount = { label: string | null }

/** The note's words, for the agents on a saved account or on the computer's own login (null). */
export function accountNoticeText(saved: SavedAccount | null): string {
  if (!saved) return ACCOUNT_NOTICE_TEXT
  const account = saved.label ? `the saved Claude account "${saved.label}"` : 'a saved Claude account'
  return `${SAVED_NOTE_START}${account} are coming back on it, each with its chat. Claude Code asked which account to continue on, and HOAI chose the one they run on now. ${ONCE}`
}

/** Which account an agent runs on: a saved account's id, else a one way name of the file Claude Code keeps its
 *  account in (claudeAccountFile). Agents that read the same file see the same login change. */
export function noteAccountKey(input: { home: string; accountFile: string; platform: string }): string {
  const file = resolve(input.accountFile)
  const id = isManagedProfile(input.home, file) ? relative(resolve(accountsRoot(input.home)), file).split(sep)[0]!.toLowerCase() : ''
  // Windows and macOS spell one path in more than one case.
  const path = input.platform === 'linux' ? file : file.toLowerCase()
  return isSavedAccountKey(id) ? id : createHash('sha256').update(path).digest('hex').slice(0, 12)
}

/** The saved account of such a key, or null for the computer's own login. The app allows no @ in its name, so
 *  it is never a login, and the registry's reader drops an entry that breaks that. */
export function savedAccountOfKey(home: string, key: string): SavedAccount | null {
  if (!isSavedAccountKey(key)) return null
  try {
    const accounts: { id: string; label: string }[] = readAccountRegistry(home)?.accounts ?? []
    return { label: accounts.find((a) => a.id.toLowerCase() === key)?.label ?? null }
  } catch {
    return { label: null }
  }
}

/** The main chats where a person's message waits for this agent's answer. */
export function chatsWithAPersonWaiting(pending: Iterable<[string, { personInbound?: boolean }]>, mainChatIds: readonly string[]): string[] {
  return [...pending].filter(([chatId, entry]) => entry.personInbound === true && mainChatIds.includes(chatId)).map(([chatId]) => chatId)
}

/** A launch's own line: it lists the gates it answered. Other lines of launch-status are no launch,
 *  like the wait run.sh rewrites every 5 s while a person's hoai runs the agent. */
const LAUNCH_LINE = /^\S+ \S+ outcome=\S+(?: why=\S+)? answered=\[/

/** The stamp of a launch that copied the chat to the new login and came up with it, else null. */
export function answeredAccountLaunch(line: string): string | null {
  const m = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) outcome=(?:live|no-live-marker)(?: why=[a-z:-]+)? answered=\[([a-z ]*)\](?: |$)/.exec(String(line ?? '').trim())
  if (!m) return null
  const answered = m[2]!.split(' ')
  return answered.includes('account') && answered.includes('copy') ? m[1]! : null
}

/** The stamp of an answer the watcher gave for a running agent, else null. */
export function answeredRunningAccount(text: string): string | null {
  try {
    const { outcome, answeredAt } = JSON.parse(text)
    return outcome === 'answered' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(answeredAt) ? answeredAt : null
  } catch {
    return null
  }
}

export type AccountNoticeTick = { reason: 'none' | 'duplicate' | 'stale' | 'posted' | 'shared' | 'post_failed' | 'retry_later' }

/** One return of this agent, until the change it belongs to is on record and everybody who waited has the line. */
type Return = {
  stamp: string
  postedPath: string
  change: string
  atMs: number
  /** This daemon started with it, so what it was handed at its start waited through the change. */
  started: boolean
  /** The change is on record (or told from here): the mark may be written. */
  recorded: boolean
  marked: boolean
  /** The chats that wait for the line, and those that have it. */
  waiting: Set<string>
  lined: Set<string>
  lineRetryAtMs: number
}

export function createAccountNoticeIntake(deps: {
  statusPaths: readonly string[]
  postedPath: string
  running: { path: string; postedPath: string }
  readFile: (path: string) => string | null
  mtimeMs: (path: string) => number | null
  writeFile: (path: string, text: string) => void
  /** The folder the agents of this owner share on this computer (accountNoteFolder). */
  sharedDir: string
  /** The account folder this agent runs on (noteAccountKey) and the login on it now, as a one way name. */
  account: () => { key: string; login: string | null }
  /** The saved account behind such a key, if it is one (savedAccountOfKey). */
  savedAccount: (key: string) => SavedAccount | null
  /** The owner's own chat with this agent, or null while none is known. */
  noteChat: () => string | null
  /** The main chats where a person waits for an answer now, and those whose messages this daemon was handed at its start. */
  waitingChats: () => string[]
  waitingSinceStart: () => string[]
  /** Sends one message; false or a throw is a failed send. */
  post: (text: string, chatId: string) => Promise<boolean>
  /** The longest a send can take. */
  postLimitMs?: number
  now: () => number
  log: (line: string) => void
}): { tick: () => Promise<AccountNoticeTick> } {
  const claimMs = (deps.postLimitMs ?? 30_000) + CLAIM_MARGIN_MS
  // Longer than a claim, so after a failed send the other agents have their turn first.
  const retryMs = Math.max(ACCOUNT_NOTICE_RETRY_MS, claimMs + CLAIM_MARGIN_MS)
  const share = accountNoteShare({ dir: deps.sharedDir, now: deps.now, claimMs })
  const quiet = <T>(read: () => T, otherwise: T): T => {
    try {
      return read()
    } catch {
      return otherwise
    }
  }
  const read = (path: string): string | null => quiet(() => deps.readFile(path), null)
  const mtimeMs = (path: string): number | null => quiet(() => deps.mtimeMs(path), null)
  const send = async (text: string, chatId: string): Promise<boolean> => {
    try {
      return await deps.post(text, chatId)
    } catch {
      return false
    }
  }
  let returns: Return[] = []

  /** `newest`: the file that may say so and the stamp in it. `started`: this daemon started with that return, so there
   *  is one in its life; else the watcher freed a running agent. */
  const look = (newest: () => { stamp: string | null; mtime: number } | null, postedPath: string, started: boolean) => {
    // Kept here as well as in the file, which a full disk may refuse.
    let seen: string | null = null
    let unread = 0
    return (): 'none' | 'duplicate' | 'stale' | 'shared' => {
      if (started && seen) return 'duplicate'
      const { stamp, mtime } = newest() ?? { stamp: null, mtime: 0 }
      if (!stamp) return 'none'
      if (seen === stamp || (read(postedPath) ?? '').trim() === stamp) return 'duplicate'
      if (deps.now() - mtime > ACCOUNT_NOTICE_MAX_AGE_MS) return 'stale'
      const { key, login } = quiet(deps.account, { key: '0'.repeat(12), login: null })
      if (login === null && ++unread < LOGIN_LOOKS) return 'none'
      unread = 0
      seen = stamp
      returns.push({
        stamp,
        postedPath,
        change: share.changeOf(key, login),
        atMs: deps.now(),
        started,
        recorded: false,
        marked: false,
        waiting: new Set(quiet(deps.waitingChats, [])),
        lined: new Set(),
        lineRetryAtMs: 0,
      })
      return 'shared'
    }
  }

  const lineSaid = (r: Return, chatId: string): void => {
    r.waiting.delete(chatId)
    r.lined.add(chatId)
  }

  let noteRetryAtMs = 0
  /** What this daemon has sent, kept here too: the folder may refuse the mark. */
  const toldHere = new Set<string>()
  /** Sends every note that is due and that nobody else is sending. */
  const tellOwner = async (): Promise<AccountNoticeTick['reason']> => {
    let reason: AccountNoticeTick['reason'] = 'none'
    for (const change of new Set([...returns.filter((r) => !r.recorded).map((r) => r.change), ...share.untold()])) {
      const mine = returns.filter((r) => r.change === change)
      const recorded = () => mine.forEach((r) => (r.recorded = true))
      let state: ReturnType<typeof share.claim> | 'free' = share.look(change)
      if (state === 'held' || state === 'told') recorded()
      if (state === 'told') continue
      // With no folder to look in, changes have no numbers: a name may be a later change's.
      if (state !== 'broken' && toldHere.has(change)) {
        share.told(change)
        recorded()
        continue
      }
      if (deps.now() < noteRetryAtMs) {
        reason = 'retry_later'
        continue
      }
      if (state === 'held') continue
      const failed = () => {
        noteRetryAtMs = deps.now() + retryMs
        reason = 'post_failed'
        deps.log('account notice: the note could not be sent; it is tried again in a minute')
      }
      // Asked before the claim: an agent that knows no chat must not keep the note from one that does.
      const chatId = quiet(deps.noteChat, null)
      if (!chatId) {
        failed()
        continue
      }
      state = share.claim(change)
      // With no folder to agree in, an agent speaks for its own return only.
      if (state === 'broken' ? mine.length === 0 : state !== 'mine') continue
      if (state === 'mine') recorded()
      const waitsHere = mine.some((r) => r.waiting.has(chatId))
      const note = accountNoticeText(quiet(() => deps.savedAccount(accountOfChange(change)), null))
      if (!(await send(waitsHere ? `${note}\n\n${ACCOUNT_BACK_LINE}` : note, chatId))) {
        failed()
        continue
      }
      toldHere.add(change)
      share.told(change)
      recorded()
      if (waitsHere) mine.forEach((r) => lineSaid(r, chatId))
      reason = 'posted'
      deps.log('account notice: told the owner that the agents of this computer come back on the new Claude login')
    }
    return reason
  }

  const windowOpen = (r: Return): boolean => r.started && deps.now() - r.atMs <= WAITING_WINDOW_MS
  /** The line for everybody who wrote and waits. */
  const tellWaiting = async (r: Return): Promise<void> => {
    if (deps.now() < r.lineRetryAtMs) return
    const waitsNow = new Set([...quiet(deps.waitingChats, []), ...(r.started ? quiet(deps.waitingSinceStart, []) : [])])
    for (const chatId of [...r.waiting]) {
      if (!waitsNow.has(chatId)) r.waiting.delete(chatId)
      else if (await send(ACCOUNT_BACK_LINE, chatId)) lineSaid(r, chatId)
      else r.lineRetryAtMs = deps.now() + ACCOUNT_NOTICE_RETRY_MS
    }
  }

  const launch = look(
    () => {
      const newest = deps.statusPaths
        .map((path) => ({ line: read(path) ?? '', mtime: mtimeMs(path) }))
        .filter((file): file is { line: string; mtime: number } => file.mtime !== null && LAUNCH_LINE.test(file.line))
        .sort((a, b) => b.mtime - a.mtime)[0]
      return newest ? { stamp: answeredAccountLaunch(newest.line), mtime: newest.mtime } : null
    },
    deps.postedPath,
    true,
  )
  const running = look(
    () => {
      const mtime = mtimeMs(deps.running.path)
      return mtime === null ? null : { stamp: answeredRunningAccount(read(deps.running.path) ?? ''), mtime }
    },
    deps.running.postedPath,
    false,
  )
  return {
    async tick() {
      const seen = [running(), launch()]
      for (const r of returns) {
        if (!windowOpen(r)) continue
        for (const chatId of quiet(deps.waitingSinceStart, [])) if (!r.lined.has(chatId)) r.waiting.add(chatId)
      }
      const note = await tellOwner()
      for (const r of returns) {
        await tellWaiting(r)
        if (!r.recorded || r.marked) continue
        r.marked = true
        try {
          deps.writeFile(r.postedPath, r.stamp)
        } catch {
          // unmarked: a daemon started again on this launch looks at it once more, and finds the note told
        }
      }
      returns = returns.filter((r) => deps.now() - r.atMs <= ACCOUNT_NOTICE_MAX_AGE_MS && (!r.recorded || r.waiting.size > 0 || windowOpen(r)))
      if (note !== 'none') return { reason: note }
      return { reason: seen.find((reason) => reason === 'shared') ?? (seen[1] === 'none' ? seen[0]! : seen[1]!) }
    },
  }
}
