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

/**
 * The daemon's watch for the note, whole: where the file is, who reads and takes it, which chat it is
 * said in, and the look every RESTART_NOTICE_POLL_MS. server.ts starts it once and holds nothing of it
 * but this call, so that what it does can be tested here: round 6 had these lines inside server.ts,
 * where no test reached them, and a daemon that never looked for the note passed every test
 * (RESTARTFIX7, the review's point 9).
 *   no state folder   nothing is watched (null)
 *   a look still running when the next is due   that one is skipped, never a second beside it
 *   no chat known to be the owner's   nothing is said, and the file stays for a later look
 *   a look that throws   logged, and the next one comes as ever
 * `every` is setInterval by default; the timer never keeps the daemon alive.
 */
export function watchRestartNotices(deps: {
  stateDir: string | null | undefined
  join: (dir: string, name: string) => string
  /** Throws, or gives null, for a file that is not there. */
  readFile: (path: string) => string | null
  removeFile: (path: string) => void
  mainChatIds: () => readonly string[]
  ownership: Pick<ChatOwnership, 'ownerChats' | 'isOthers'>
  send: (chatId: string, text: string) => Promise<unknown>
  now?: () => number
  log: (line: string) => void
  every?: (look: () => void, ms: number) => unknown
}): { look: () => Promise<RestartNoticeTick | null> } | null {
  if (!deps.stateDir) return null
  const intake = createRestartNoticeIntake({
    path: deps.join(deps.stateDir, RESTART_NOTICE_FILE_NAME),
    readFile: deps.readFile,
    removeFile: deps.removeFile,
    post: async (text) => {
      const chat = restartNoticeChat({ mainChatIds: deps.mainChatIds(), ownership: deps.ownership })
      if (!chat) return false
      await deps.send(chat, text)
      return true
    },
    now: deps.now ?? (() => Date.now()),
    log: deps.log,
  })
  let busy = false
  const look = async (): Promise<RestartNoticeTick | null> => {
    if (busy) return null
    busy = true
    try {
      return await intake.tick()
    } catch (err) {
      deps.log(`restart notice failed: ${err}`)
      return null
    } finally {
      busy = false
    }
  }
  const every =
    deps.every ??
    ((fn: () => void, ms: number) => {
      const timer = setInterval(fn, ms)
      timer.unref?.()
      return timer
    })
  every(() => void look(), RESTART_NOTICE_POLL_MS)
  return { look }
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
