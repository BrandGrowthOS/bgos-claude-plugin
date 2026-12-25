/**
 * THE EMAIL THIS AGENT'S SESSION WAS ACTUALLY HANDED, SAVED PER CHAT.
 *
 * Restart recovery (lib/poll-core.ts selectRestartRecoveryIds) re-offers a row
 * below the cursor that nobody answered. Mail is read, never answered, so
 * without a rule every restart offered old mail again. But "below the cursor"
 * does not mean "handed": socket delivery moves the cursor before the card is
 * written to the session, and a card held for an owner turn can be dropped on
 * exit. So recovery skips an email only when its id is in this list (Data's
 * review of #479, 2026-12-14).
 *
 * server.ts notes an id from the one place a card counts as handed: the write
 * to Claude Code, once it resolved (the transport.send wrapper, beside
 * emailReadAck.handed). A held, dropped or failed card never gets there.
 *
 * The file is `{ "<chatId>": [messageId, ...] }` beside the cursor file, each
 * chat keeping its newest HANDED_EMAIL_PER_CHAT_MAX ids. Written whole on each
 * new id (temp file, then rename). A missing or broken file reads as empty,
 * which only means an old mail may be offered once more, never that one is
 * lost. Nothing here throws into the send.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { emailReadAckMessageId } from './email-read-ack.ts'
import { cardMessage } from './delivery-proof.ts'

/** Far more mail than restart recovery's window can hold below one cursor. */
export const HANDED_EMAIL_PER_CHAT_MAX = 200

const FILE_NAME = 'handed-email.json'

/** Where this agent's list lives: beside its cursor file. */
export function handedEmailFilePath(cursorFilePath: string): string {
  return join(dirname(cursorFilePath), FILE_NAME)
}

export interface HandedEmailStore {
  /** Was this email handed to a session of this agent? */
  has(chatId: string, messageId: number): boolean
  /** Remember an email handed to the session (saved at once). */
  note(chatId: string, messageId: number): void
  /** Read the file again: another daemon of this agent handed mail over since. */
  reload(): void
}

function readList(path: string): Map<string, number[]> {
  const lists = new Map<string, number[]>()
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return lists
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return lists
  for (const [chatId, ids] of Object.entries(parsed as Record<string, unknown>)) {
    if (!Array.isArray(ids)) continue
    const kept = ids.filter((id): id is number => typeof id === 'number' && Number.isInteger(id) && id > 0)
    if (kept.length) lists.set(chatId, kept.slice(-HANDED_EMAIL_PER_CHAT_MAX))
  }
  return lists
}

function writeList(path: string, lists: Map<string, number[]>): void {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const tmp = `${path}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(lists)), { mode: 0o600 })
    renameSync(tmp, path)
  } catch {
    /* kept for this run; a later note tries the file again */
  }
}

/** Open the store: the file is read now, and again on reload. Never throws. */
export function openHandedEmailStore(path: string): HandedEmailStore {
  let lists = readList(path)
  return {
    reload() {
      const saved = readList(path)
      // A file that is gone or broken takes nothing away from this process.
      if (saved.size > 0) lists = saved
    },
    has: (chatId, messageId) => lists.get(chatId)?.includes(messageId) ?? false,
    note(chatId, messageId) {
      const ids = lists.get(chatId) ?? []
      if (ids.includes(messageId)) return
      ids.push(messageId)
      lists.set(chatId, ids.slice(-HANDED_EMAIL_PER_CHAT_MAX))
      writeList(path, lists)
    },
  }
}

/**
 * Note this write to the session when it is an email card (the same test the
 * read ack uses). Anything else, a person, an agent, a non card, is left alone.
 */
export function noteHandedEmail(store: HandedEmailStore, notification: unknown): void {
  const messageId = emailReadAckMessageId(notification)
  if (messageId === null) return
  const handed = cardMessage(notification as { method?: string; params?: unknown })
  if (!handed) return
  store.note(handed.chatId, messageId)
}
