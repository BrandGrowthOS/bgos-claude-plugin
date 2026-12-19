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
 * late to be read. It posts fixed words into the owner's own chat, the deaf warning's way, once: one
 * daemon is one launch (claude starts it and ends it), and the launch's stamp, kept in
 * account-notice-posted, tells a daemon started again on it. No word of the file, the screen or the
 * login ever reaches the owner, and a line older than ACCOUNT_NOTICE_MAX_AGE_MS is an old launch,
 * never announced late.
 *
 * An agent on a saved account of the app runs on that account's own folder. Its notice
 * names the account the way the app does, by the name the owner gave it there (savedClaudeAccount),
 * never by a login.
 *
 * An agent that was RUNNING when the login changed is answered by the watcher (lib/watcher-account.mjs),
 * which leaves account-answer.json beside those files: `outcome: "answered"` and when. The same words
 * without "When it started again" (it did not), once per answer, with a mark of its own.
 *
 *   posted        the words went out; the launch is marked
 *   duplicate     this launch was already told, or this daemon has spoken
 *   stale         the status line is too old to be this launch
 *   post_failed   the post failed or threw; tried again in a minute
 *   retry_later   inside a minute of a failed post
 *   none          no file, or a launch that did not copy the chat
 */

import { resolve } from 'node:path'
import { isManagedProfile } from './helper-account-launch.mjs'
import { profileDirectory, readAccountRegistry } from './helper-accounts.mjs'

/** The supervised launch's status file (bin/hoai-core.mjs LAUNCH_STATUS_FILE_NAME). */
export const LAUNCH_STATUS_FILE = 'launch-status'
/** What a hoai a person started records instead (bin/hoai-core.mjs ACCOUNT_LAUNCH_FILE_NAME). */
export const ACCOUNT_LAUNCH_FILE = 'account-launch'
/** What the watcher answered for a running agent (lib/watcher-account.mjs ACCOUNT_ANSWER_FILE_NAME). */
export const ACCOUNT_ANSWER_FILE = 'account-answer.json'
/** The stamp of the last launch the owner was told about. */
export const ACCOUNT_NOTICE_POSTED_FILE_NAME = 'account-notice-posted'
/** The same for the last answer of a running agent. */
export const ACCOUNT_ANSWER_POSTED_FILE_NAME = 'account-answer-posted'
export const ACCOUNT_NOTICE_POLL_MS = 3_000
export const ACCOUNT_NOTICE_RETRY_MS = 60_000
export const ACCOUNT_NOTICE_MAX_AGE_MS = 15 * 60_000

export const ACCOUNT_NOTICE_TEXT =
  'Your agent is back on the new Claude login on this computer, with its chat. When it started again, Claude Code asked which login to continue this chat on, and HOAI chose the one this computer uses now, so the chat was copied to that login.'
/** The same for an agent that was running when the login changed: it did not start again. */
export const RUNNING_ACCOUNT_NOTICE_TEXT =
  'Your agent is back on the new Claude login on this computer, with its chat. Claude Code asked which login to continue this chat on, and HOAI chose the one this computer uses now, so the chat was copied to that login.'

/** A saved account, by the name its owner gave it in the app; null when that could not be read. */
export type SavedAccount = { label: string | null }

/** The notice's words, for an agent on a saved account or on the computer's own login (null). `running`: the
 *  watcher freed an agent that was running, so nothing says it started again. */
export function accountNoticeText(saved: SavedAccount | null, { running = false }: { running?: boolean } = {}): string {
  if (!saved) return running ? RUNNING_ACCOUNT_NOTICE_TEXT : ACCOUNT_NOTICE_TEXT
  const account = saved.label ? `the saved Claude account "${saved.label}"` : 'its saved Claude account'
  const asked = running ? 'Claude Code asked' : 'When it started again, Claude Code asked'
  return `Your agent is back on ${account}, with its chat. ${asked} which account to continue this chat on, and HOAI chose the one this agent runs on now, so the chat was copied to it.`
}

/** The saved account whose folder this agent runs on, or null. The app allows no @ in such a name, so it
 *  is never a login, and the registry's reader drops an entry that breaks that. */
export function savedClaudeAccount(input: { env: Record<string, string | undefined>; home: string }): SavedAccount | null {
  const dir = input.env.CLAUDE_CONFIG_DIR
  if (!dir || !isManagedProfile(input.home, dir)) return null
  try {
    const accounts: { id: string; label: string }[] = readAccountRegistry(input.home)?.accounts ?? []
    return { label: accounts.find((a) => resolve(profileDirectory(input.home, a.id)) === resolve(dir))?.label ?? null }
  } catch {
    return { label: null }
  }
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

export type AccountNoticeTick = { reason: 'none' | 'duplicate' | 'stale' | 'posted' | 'post_failed' | 'retry_later' }

export function createAccountNoticeIntake(deps: {
  statusPaths: readonly string[]
  postedPath: string
  running: { path: string; postedPath: string }
  readFile: (path: string) => string | null
  mtimeMs: (path: string) => number | null
  writeFile: (path: string, text: string) => void
  post: (text: string) => Promise<boolean>
  /** The saved account this agent runs on, if any (savedClaudeAccount). */
  savedAccount?: () => SavedAccount | null
  now: () => number
  log: (line: string) => void
}): { tick: () => Promise<AccountNoticeTick> } {
  const read = (path: string): string | null => {
    try {
      return deps.readFile(path)
    } catch {
      return null
    }
  }
  const mtimeMs = (path: string): number | null => {
    try {
      return deps.mtimeMs(path)
    } catch {
      return null
    }
  }
  const savedAccount = (): SavedAccount | null => {
    try {
      return deps.savedAccount?.() ?? null
    } catch {
      return null
    }
  }
  /** `newest`: the file that may say so and the stamp in it. `once`: one word in this daemon's life. `running`: an
   *  agent the watcher freed, which did not start again. */
  const notice = (newest: () => { stamp: string | null; mtime: number } | null, postedPath: string, once: boolean, running: boolean) => {
    let lastFailAtMs: number | null = null
    // Kept here as well as in the file, which a full disk may refuse.
    let told: string | null = null
    return async (): Promise<AccountNoticeTick> => {
      if (once && told) return { reason: 'duplicate' }
      const { stamp, mtime } = newest() ?? { stamp: null, mtime: 0 }
      if (!stamp) return { reason: 'none' }
      if (told === stamp || (read(postedPath) ?? '').trim() === stamp) return { reason: 'duplicate' }
      if (deps.now() - mtime > ACCOUNT_NOTICE_MAX_AGE_MS) return { reason: 'stale' }
      if (lastFailAtMs !== null && deps.now() - lastFailAtMs < ACCOUNT_NOTICE_RETRY_MS) return { reason: 'retry_later' }
      let ok = false
      try {
        ok = await deps.post(accountNoticeText(savedAccount(), { running }))
      } catch {
        ok = false
      }
      if (!ok) {
        lastFailAtMs = deps.now()
        deps.log('account notice: the post failed; trying again in a minute')
        return { reason: 'post_failed' }
      }
      told = stamp
      try {
        deps.writeFile(postedPath, stamp)
      } catch {
        // unmarked: a daemon started again on this launch may say it once more
      }
      deps.log('account notice: told the owner the agent came back on the new Claude login')
      return { reason: 'posted' }
    }
  }
  const launch = notice(
    () => {
      const newest = deps.statusPaths
        .map((path) => ({ line: read(path) ?? '', mtime: mtimeMs(path) }))
        .filter((file): file is { line: string; mtime: number } => file.mtime !== null && LAUNCH_LINE.test(file.line))
        .sort((a, b) => b.mtime - a.mtime)[0]
      return newest ? { stamp: answeredAccountLaunch(newest.line), mtime: newest.mtime } : null
    },
    deps.postedPath,
    true,
    false,
  )
  const running = notice(
    () => {
      const mtime = mtimeMs(deps.running.path)
      return mtime === null ? null : { stamp: answeredRunningAccount(read(deps.running.path) ?? ''), mtime }
    },
    deps.running.postedPath,
    false,
    true,
  )
  return {
    async tick() {
      const out = await running()
      if (out.reason === 'posted' || out.reason === 'post_failed' || out.reason === 'retry_later') return out
      const started = await launch()
      return started.reason === 'none' ? out : started
    },
  }
}
