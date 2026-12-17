/**
 * The daemon's half of "the owner reads why a Restart did not restart" (lib/restart-notice.mjs says
 * why there is one). The Helper drops ~/.bgos-agent/<id>/restart-notice.json with tokens and the names
 * of settings only; the daemon of that agent reads it every few seconds, refuses it whole unless every
 * field is one the Helper writes (parseRestartNotice), builds the words from fixed templates
 * (restartNoticeText) and posts them into the owner's own chat, once. Nothing in the file reaches the
 * owner as text.
 *
 *   posted        the words went out; the file is taken
 *   duplicate     the same press as the last one told; taken, not said again
 *   stale         older than RESTART_NOTICE_MAX_AGE_MS; taken, never said (the agent was down when its
 *                 Restart failed, and comes up long after)
 *   invalid       not a note; taken, never said
 *   post_failed   the post failed or threw; the file stays for a retry
 *   retry_later   inside a minute of a failed post
 *   none          no file
 *
 * The limit notice's ticks (lib/limit-notice.ts), with one more: a note has an age.
 */

import type { ChatOwnership } from './chat-ownership.js'
import { RESTART_NOTICE_FILE_NAME, parseRestartNotice, restartNoticeFresh, restartNoticeText } from './restart-notice.mjs'

export { RESTART_NOTICE_FILE_NAME }
/** How often the daemon looks for a note (the limit notice's cadence). */
export const RESTART_NOTICE_POLL_MS = 3_000
/** After a failed post, the next try is at least this far away. */
export const RESTART_NOTICE_RETRY_MS = 60_000

export type RestartNoticeTick = { reason: 'none' | 'invalid' | 'stale' | 'duplicate' | 'posted' | 'post_failed' | 'retry_later' }

/**
 * The owner's own main chat, and never a guess between two: a chat known to be the owner's, or the only
 * main chat there is when nobody says it is somebody else's. A reason that names the settings an agent
 * runs with is for its owner alone. Null keeps the note for a later tick.
 */
export function restartNoticeChat({ mainChatIds, ownership }: { mainChatIds: readonly string[]; ownership: Pick<ChatOwnership, 'ownerChats' | 'isOthers'> }): string | null {
  const known = ownership.ownerChats().find((chatId) => mainChatIds.includes(chatId) && !ownership.isOthers(chatId))
  if (known) return known
  const [only, ...more] = mainChatIds
  return only !== undefined && more.length === 0 && !ownership.isOthers(only) ? only : null
}

export function createRestartNoticeIntake(deps: {
  path: string
  readFile: (path: string) => string | null
  removeFile: (path: string) => void
  post: (text: string) => Promise<boolean>
  now: () => number
  log: (line: string) => void
}): { tick: () => Promise<RestartNoticeTick> } {
  let lastKey: string | null = null
  let lastFailAtMs: number | null = null
  const take = () => {
    try {
      deps.removeFile(deps.path)
    } catch {
      // already gone
    }
  }
  return {
    async tick() {
      let raw: string | null = null
      try {
        raw = deps.readFile(deps.path)
      } catch {
        raw = null
      }
      if (raw == null) return { reason: 'none' }
      const notice = parseRestartNotice(raw)
      if (!notice) {
        take()
        deps.log('restart notice: dropped a file that is not a restart notice')
        return { reason: 'invalid' }
      }
      if (!restartNoticeFresh(notice, deps.now())) {
        take()
        deps.log(`restart notice: dropped one of ${notice.at}, too old to say (${notice.reason})`)
        return { reason: 'stale' }
      }
      if (notice.key === lastKey) {
        take()
        return { reason: 'duplicate' }
      }
      if (lastFailAtMs !== null && deps.now() - lastFailAtMs < RESTART_NOTICE_RETRY_MS) return { reason: 'retry_later' }
      let ok = false
      try {
        ok = await deps.post(restartNoticeText(notice))
      } catch {
        ok = false
      }
      if (!ok) {
        lastFailAtMs = deps.now()
        deps.log(`restart notice: the post failed (${notice.reason}); trying again in a minute`)
        return { reason: 'post_failed' }
      }
      lastFailAtMs = null
      lastKey = notice.key
      take()
      deps.log(`restart notice: told the owner (${notice.reason}${notice.what.length ? `:${notice.what.join(',')}` : ''})`)
      return { reason: 'posted' }
    },
  }
}
