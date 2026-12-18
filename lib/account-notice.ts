/**
 * The owner's word after the start up gate answered Claude Code's account screen.
 *
 * When the Claude login on this computer changes, a resumed agent stops on "This session belongs to
 * another account". The gate (lib/gate-block.tcl, the account rule) answers it with Copy to <the
 * login this computer uses now> and continue, then Continue, only when the screen names that login,
 * and records "account" among the gates it answered in the launch status line
 * (~/.bgos-agent/<id>/launch-status: `<stamp> outcome=live answered=[channels account copy] ...`).
 *
 * This daemon reads that line every few seconds, as tokens only: outcome=live and "account" among
 * the answered gates. Once per launch (its stamp, kept in account-notice-posted so a restarted
 * daemon says nothing twice) it posts fixed words into the owner's own chat, the deaf warning's
 * way. No word of the file, the screen or the login ever reaches the owner, and a line older than
 * ACCOUNT_NOTICE_MAX_AGE_MS is an old launch, never announced late.
 *
 *   posted        the words went out; the launch is marked
 *   duplicate     this launch was already told
 *   stale         the status line is too old to be this launch
 *   post_failed   the post failed or threw; tried again in a minute
 *   retry_later   inside a minute of a failed post
 *   none          no file, or a launch that did not answer the account screen
 */

/** The supervised launch's status file (bin/hoai-core.mjs LAUNCH_STATUS_FILE_NAME). */
export const LAUNCH_STATUS_FILE = 'launch-status'
/** The stamp of the last launch the owner was told about. */
export const ACCOUNT_NOTICE_POSTED_FILE_NAME = 'account-notice-posted'
export const ACCOUNT_NOTICE_POLL_MS = 3_000
export const ACCOUNT_NOTICE_RETRY_MS = 60_000
export const ACCOUNT_NOTICE_MAX_AGE_MS = 15 * 60_000

export const ACCOUNT_NOTICE_TEXT =
  'Your agent is back on the new Claude login on this computer, with its chat. When it started again, Claude Code asked which login to continue this chat on, and HOAI chose the one this computer uses now, so the chat was copied to that login.'

/** The stamp of a launch that went live after the gate answered the account screen, else null. */
export function answeredAccountLaunch(line: string): string | null {
  const m = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) outcome=live(?: why=[a-z:-]+)? answered=\[([a-z ]*)\](?: |$)/.exec(String(line ?? '').trim())
  if (!m) return null
  return m[2]!.split(' ').includes('account') ? m[1]! : null
}

export type AccountNoticeTick = { reason: 'none' | 'duplicate' | 'stale' | 'posted' | 'post_failed' | 'retry_later' }

export function createAccountNoticeIntake(deps: {
  statusPath: string
  postedPath: string
  readFile: (path: string) => string | null
  mtimeMs: (path: string) => number | null
  writeFile: (path: string, text: string) => void
  post: (text: string) => Promise<boolean>
  now: () => number
  log: (line: string) => void
}): { tick: () => Promise<AccountNoticeTick> } {
  let lastFailAtMs: number | null = null
  const read = (path: string): string | null => {
    try {
      return deps.readFile(path)
    } catch {
      return null
    }
  }
  return {
    async tick() {
      const raw = read(deps.statusPath)
      const stamp = raw == null ? null : answeredAccountLaunch(raw)
      if (!stamp) return { reason: 'none' }
      if ((read(deps.postedPath) ?? '').trim() === stamp) return { reason: 'duplicate' }
      let mtime: number | null = null
      try {
        mtime = deps.mtimeMs(deps.statusPath)
      } catch {
        mtime = null
      }
      if (mtime === null || deps.now() - mtime > ACCOUNT_NOTICE_MAX_AGE_MS) return { reason: 'stale' }
      if (lastFailAtMs !== null && deps.now() - lastFailAtMs < ACCOUNT_NOTICE_RETRY_MS) return { reason: 'retry_later' }
      let ok = false
      try {
        ok = await deps.post(ACCOUNT_NOTICE_TEXT)
      } catch {
        ok = false
      }
      if (!ok) {
        lastFailAtMs = deps.now()
        deps.log('account notice: the post failed; trying again in a minute')
        return { reason: 'post_failed' }
      }
      lastFailAtMs = null
      try {
        deps.writeFile(deps.postedPath, stamp)
      } catch {
        // unmarked: a daemon started again on this launch may say it once more
      }
      deps.log('account notice: told the owner the agent came back on the new Claude login')
      return { reason: 'posted' }
    },
  }
}
