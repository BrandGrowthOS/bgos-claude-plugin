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
 * login ever reaches the owner, and a line that is older than ACCOUNT_NOTICE_MAX_AGE_MS when it is first
 * seen is an old launch, never announced late.
 *
 * An agent on a saved account of the app runs on that account's own folder. Its notice
 * names the account the way the app does, by the name the owner gave it there (savedClaudeAccount),
 * never by a login.
 *
 * An agent that was RUNNING when the login changed is answered by the watcher (lib/watcher-account.mjs),
 * which leaves account-answer.json beside those files: `outcome: "answered"` and when. The same words
 * without "When it started again" (it did not), once per answer, with a mark of its own.
 *
 * ONE NOTE PER LOGIN CHANGE. Every agent on this computer comes back on the new login, each with a daemon of its own. The
 * first daemon to see it claims the change in a folder they share (lib/login-notice-claim.mjs), waits ACCOUNT_NOTICE_GATHER_MS
 * for the others that are back too, if there are others, and tells the owner for all of them. The others stay quiet and
 * write down why, also an agent that comes back a day later. A claim whose post failed, or whose daemon ended, goes to
 * another after a minute. While the login is another one than the agent came back on, its note would not be true, so it
 * waits; the agents that come back on the next login bring theirs. An agent that was last back on the login before, and
 * whose daemon started again since, is not counted in that note. Where no claim can be made for a minute and a half,
 * each agent tells the owner itself: rather twice than never. An agent on a saved account of the app moved by its owner's own
 * switch, not with the computer's login: it keeps a note of its own.
 *
 *   posted        the words went out; the launch is marked
 *   duplicate     this launch was already told, or this daemon has spoken
 *   stale         the status line is too old to be this launch, or the post failed too often
 *   post_failed   the post failed or threw; tried again in a minute
 *   retry_later   inside a minute of a failed post
 *   gathering     this daemon holds the claim and waits for the other agents that are back
 *   held          another daemon holds the claim and has not told the owner yet, or the claim cannot be read right now
 *   told_for_computer    the owner has been told that agents here are back on this login; the launch is marked
 *   login_changed_again  the login of now is not the one this agent came back on; it says nothing unless that one is back
 *   none          no file, or a launch that did not copy the chat
 */

import { resolve } from 'node:path'
import { isManagedProfile } from './helper-account-launch.mjs'
import { profileDirectory, readAccountRegistry } from './helper-accounts.mjs'
import { type ComputerInput, createLoginNoticeClaim } from './login-notice-claim.mjs'

/** The supervised launch's status file (bin/hoai-core.mjs LAUNCH_STATUS_FILE_NAME). */
export const LAUNCH_STATUS_FILE = 'launch-status'
/** What a hoai a person started records instead (bin/hoai-core.mjs ACCOUNT_LAUNCH_FILE_NAME). */
export const ACCOUNT_LAUNCH_FILE = 'account-launch'
/** What the watcher answered for a running agent (lib/watcher-account.mjs ACCOUNT_ANSWER_FILE_NAME). */
export const ACCOUNT_ANSWER_FILE = 'account-answer.json'
/** The stamp of the last launch the owner was told about, or this agent stayed quiet about, with why on a second line. */
export const ACCOUNT_NOTICE_POSTED_FILE_NAME = 'account-notice-posted'
/** The same for the last answer of a running agent. */
export const ACCOUNT_ANSWER_POSTED_FILE_NAME = 'account-answer-posted'
export const ACCOUNT_NOTICE_POLL_MS = 3_000
export const ACCOUNT_NOTICE_RETRY_MS = 60_000
export const ACCOUNT_NOTICE_MAX_AGE_MS = 15 * 60_000
/** How long the daemon that claimed a login change waits for the other agents, so its words can name them. */
export const ACCOUNT_NOTICE_GATHER_MS = 30_000
/** So long without a claim, and each agent tells the owner itself. Longer than a claim cut short holds the others off
 *  (75 s at most, lib/login-notice-claim.mjs), or the owner hears it from this agent and from the next one to claim it. */
export const ACCOUNT_NOTICE_TROUBLE_MS = 90_000
/** An agent is back some seconds after a sign in, never this long before it, whatever a file's time is rounded to. */
const BEFORE_SIGN_IN_MS = 1_000
/** So many failed posts, a minute and more apart, and it is no news any more. */
const ACCOUNT_NOTICE_TRIES = 15

export const ACCOUNT_NOTICE_TEXT =
  'Your agent is back on the new Claude login on this computer, with its chat. When it started again, Claude Code asked which login to continue this chat on, and HOAI chose the one this computer uses now, so the chat was copied to that login.'
/** The same for an agent that was running when the login changed: it did not start again. */
export const RUNNING_ACCOUNT_NOTICE_TEXT =
  'Your agent is back on the new Claude login on this computer, with its chat. Claude Code asked which login to continue this chat on, and HOAI chose the one this computer uses now, so the chat was copied to that login.'

/** A saved account, by the name its owner gave it in the app; null when that could not be read. */
export type SavedAccount = { label: string | null }

/** Several agents in a few words: by name where every name is known and they fit, else how many or just "agents". */
function agentsInWords(back: ReadonlyArray<string | null>): string {
  const names = back.filter((name): name is string => name !== null)
  const listed = `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
  if (back.length > 5 || listed.length > 120) return `${back.length} of your agents`
  return names.length === back.length ? `Your agents ${listed}` : 'Your agents'
}

/** The notice's words, for an agent on a saved account or on the computer's own login (null). `running`: the
 *  watcher freed an agent that was running, so nothing says it started again. `back`: the names of all agents that
 *  are back on the computer's own login, null for one not known. */
export function accountNoticeText(saved: SavedAccount | null, { running = false, back = [] }: { running?: boolean; back?: ReadonlyArray<string | null> } = {}): string {
  if (!saved && back.length > 1)
    return `${agentsInWords(back)} are back on the new Claude login on this computer, with their chats. Claude Code asked which login to continue each chat on, and HOAI chose the one this computer uses now, so the chats were copied to that login.`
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

export type AccountNoticeTick = {
  reason: 'none' | 'duplicate' | 'stale' | 'posted' | 'post_failed' | 'retry_later' | 'gathering' | 'held' | 'told_for_computer' | 'login_changed_again'
}

/** One agent's return: `login` is the one of the first look at it, by a one way name kept in memory only. `older`: this
 *  agent was last back before the sign in to that login (a daemon started again looks at a return on the login before),
 *  so the note does not count it. Null until that login could be read. */
type Event = { stamp: string; login: string | null; older: boolean | null; troubleSinceMs: number | null; failures: number; waits: boolean }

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
  /** This computer, where all its agents' daemons agree who tells the owner. Without it each tells its own. */
  computer?: ComputerInput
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
  /** What says that this agent is back, and when: the newest launch, and the watcher's answer. */
  const launched = () => {
    const newest = deps.statusPaths
      .map((path) => ({ line: read(path) ?? '', mtime: mtimeMs(path) }))
      .filter((file): file is { line: string; mtime: number } => file.mtime !== null && LAUNCH_LINE.test(file.line))
      .sort((a, b) => b.mtime - a.mtime)[0]
    return newest ? { stamp: answeredAccountLaunch(newest.line), mtime: newest.mtime } : null
  }
  const freed = () => {
    const mtime = mtimeMs(deps.running.path)
    return mtime === null ? null : { stamp: answeredRunningAccount(read(deps.running.path) ?? ''), mtime }
  }
  const lastBackAtMs = () => Math.max(...[launched(), freed()].map((it) => (it?.stamp ? it.mtime : 0)))
  const claim = deps.computer ? createLoginNoticeClaim({ ...deps.computer, now: deps.now }) : null
  /** Is it this daemon that tells the owner about this event, for the agents that are `back`? */
  const mayTell = (event: Event): { reason: 'gathering' | 'held' | 'told_for_computer' | 'login_changed_again' } | { back: Array<string | null> } => {
    if (!claim) return { back: [] }
    let why = 'no login could be read'
    try {
      const login = claim.login()
      // Signed out since the agent came back: the next login says whether its note is still true.
      if (login === null && event.login !== null) return { reason: 'held' }
      event.login ??= login
      if (login !== event.login) return { reason: 'login_changed_again' }
      if (login !== null && event.older !== false) event.older = lastBackAtMs() < claim.signedInAtMs() - BEFORE_SIGN_IN_MS
      const seen = login === null ? null : claim.take(login, !event.older)
      if (seen && seen.who !== 'unsure') {
        event.troubleSinceMs = null
        if (seen.who !== 'mine') return { reason: seen.who === 'told' ? 'told_for_computer' : 'held' }
        if (deps.now() - seen.sinceMs < ACCOUNT_NOTICE_GATHER_MS && !claim.alone()) return { reason: 'gathering' }
        const back = claim.back(!event.older)
        claim.posting()
        return { back }
      }
      if (seen) why = 'the last claim was cut short'
    } catch (err) {
      why = String((err as NodeJS.ErrnoException)?.code ?? 'error')
    }
    event.troubleSinceMs ??= deps.now()
    if (deps.now() - event.troubleSinceMs < ACCOUNT_NOTICE_TROUBLE_MS) return { reason: 'held' }
    deps.log(`account notice: the login change could not be claimed for this computer (${why}), so this agent tells the owner itself`)
    return { back: [] }
  }
  /** `newest`: the file that may say so and the stamp in it. `once`: one word in this daemon's life. `running`: an
   *  agent the watcher freed, which did not start again. */
  const notice = (newest: () => { stamp: string | null; mtime: number } | null, postedPath: string, once: boolean, running: boolean) => {
    let lastFailAtMs: number | null = null
    // Kept here as well as in the file, which a full disk may refuse.
    let told: string | null = null
    let event: Event | null = null
    return async (): Promise<AccountNoticeTick> => {
      if (once && told) return { reason: 'duplicate' }
      const { stamp, mtime } = newest() ?? { stamp: null, mtime: 0 }
      if (!stamp) return { reason: 'none' }
      if (told === stamp || (read(postedPath) ?? '').split('\n')[0]!.trim() === stamp) return { reason: 'duplicate' }
      if (event?.stamp !== stamp) {
        // Asked once, at the first sight: a computer may sleep while its agents agree who tells the owner.
        if (deps.now() - mtime > ACCOUNT_NOTICE_MAX_AGE_MS) return { reason: 'stale' }
        event = { stamp, login: null, older: null, troubleSinceMs: null, failures: 0, waits: false }
      }
      if (event.failures >= ACCOUNT_NOTICE_TRIES) return { reason: 'stale' }
      if (lastFailAtMs !== null && deps.now() - lastFailAtMs < ACCOUNT_NOTICE_RETRY_MS) return { reason: 'retry_later' }
      const saved = savedAccount()
      const mark = (text: string) => {
        told = stamp
        try {
          deps.writeFile(postedPath, text)
        } catch {
          // unmarked: a daemon started again on this launch may say it once more
        }
      }
      const turn = saved ? { back: [] } : mayTell(event)
      if ('reason' in turn) {
        if (turn.reason === 'told_for_computer') {
          const quiet = 'the owner has been told that agents on this computer are back on this login'
          mark(`${stamp}\nquiet: ${quiet}`)
          deps.log(`account notice: this agent stays quiet: ${quiet}`)
        } else if (turn.reason === 'login_changed_again' && !event.waits) {
          event.waits = true
          deps.log('account notice: the Claude login changed again before the owner was told; this agent stays quiet unless it changes back')
        }
        return turn
      }
      let ok = false
      try {
        ok = await deps.post(accountNoticeText(saved, { running: running || event.older === true, back: turn.back }))
      } catch {
        ok = false
      }
      if (!ok) {
        lastFailAtMs = deps.now()
        event.failures += 1
        if (!saved) claim?.failed()
        deps.log('account notice: the post failed; it is tried again, by this agent or another one on this computer')
        return { reason: 'post_failed' }
      }
      mark(stamp)
      if (!saved) claim?.told()
      deps.log('account notice: told the owner the agent came back on the new Claude login')
      return { reason: 'posted' }
    }
  }
  const launch = notice(launched, deps.postedPath, true, false)
  const running = notice(freed, deps.running.postedPath, false, true)
  return {
    async tick() {
      claim?.settle()
      const out = await running()
      if (!['none', 'duplicate', 'stale', 'login_changed_again'].includes(out.reason)) return out
      const started = await launch()
      return started.reason === 'none' ? out : started
    },
  }
}
