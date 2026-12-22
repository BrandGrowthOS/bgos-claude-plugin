/**
 * THE TEXTS THIS DAEMON WROTE ITSELF, SAVED PER CHAT.
 *
 * The daemon answers /new, /status, /login and /compact on its own, and posts
 * its own notices. The server stores those as assistant rows, exactly like the
 * session's replies, so everything that reads "a person's message, then an
 * assistant row" as an answered question took the daemon's line for the
 * answer. A question sent right behind /new was then lost on restart: the row
 * after it was "Starting a fresh session".
 *
 * Saved BEFORE the post, by the words and not by the id the server gives back:
 * a restart can end this process before that answer arrives. The server keeps
 * these texts as sent.
 *
 * Not for a text that settles somebody's message: the refusal on the owner's
 * provider key, or "Asked to stop." after a Stop. That message must not come
 * back.
 *
 * The file is `{ "<chatId>": ["<hash>", ...] }` beside the cursor file, each
 * chat keeping its newest DAEMON_REPLIES_PER_CHAT_MAX. A missing or broken
 * file reads as empty, which only means the old reading of that row. Nothing
 * here throws.
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Far more than restart recovery's window can hold in one chat. */
export const DAEMON_REPLIES_PER_CHAT_MAX = 200

const FILE_NAME = 'daemon-replies.json'

/** Where this agent's list lives: beside its cursor file. */
export function daemonReplyFilePath(cursorFilePath: string): string {
  return join(dirname(cursorFilePath), FILE_NAME)
}

export interface DaemonReplyStore {
  /** Remember a text this daemon is about to post in the chat (saved at once). */
  note(chatId: string, text: string): void
  /** Did this daemon write the text of this assistant row? */
  has(chatId: string, text: unknown): boolean
  /** Read the file again: another daemon may have held the channel since. */
  reload(): void
}

const keyOf = (text: string): string => createHash('sha256').update(text.trim()).digest('hex').slice(0, 32)

function readList(path: string): Map<string, string[]> {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    return new Map(Object.entries(parsed).flatMap(([chatId, keys]) =>
      Array.isArray(keys) ? [[chatId, keys.filter((key): key is string => typeof key === 'string')]] : []))
  } catch {
    return new Map()
  }
}

/** Open the store: the file is read now. Never throws. */
export function openDaemonReplyStore(path: string): DaemonReplyStore {
  let lists = readList(path)
  return {
    has: (chatId, text) => typeof text === 'string' && (lists.get(chatId)?.includes(keyOf(text)) ?? false),
    note(chatId, text) {
      const key = keyOf(text)
      const kept = (lists.get(chatId) ?? []).filter((known) => known !== key)
      lists.set(chatId, [...kept, key].slice(-DAEMON_REPLIES_PER_CHAT_MAX))
      try {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
        const tmp = `${path}.${process.pid}.tmp`
        writeFileSync(tmp, JSON.stringify(Object.fromEntries(lists)), { mode: 0o600 })
        renameSync(tmp, path)
      } catch {
        /* kept for this run; a later note tries the file again */
      }
    },
    reload() {
      const saved = readList(path)
      if (saved.size > 0) lists = saved
    },
  }
}
