import { createHash } from 'node:crypto'
import { joinDir } from '../bin/hoai-core.mjs'
import { STARTING_LINE } from './session-gate.ts'
import { agentStateDir } from './update-readiness.ts'

/**
 * SETTLED: every message this daemon dealt with itself, by chat and message.
 *
 * The daemon answers /new, /status, /login and /compact, takes the owner's
 * sign-in code and a typed permission answer, refuses guests, and posts texts
 * of its own. None of that is the session's business, and history alone cannot
 * tell it apart from a question nobody answered. So it is written down here,
 * once, and everything that hands a message over or runs a command asks this
 * one file first. A command that ran is in it too, so no replay runs it twice.
 *
 * Saved BEFORE the act or the post: a restart can end this process at any
 * moment. A text is saved by its hash until the server has given its row an id.
 *
 * An answer nobody has been given yet is `owed`, beside its verdict and in the
 * same write, until its post succeeds. Each message has its own.
 *
 * Keyed by chat: a guest's message can never settle one in the owner's chat.
 * A missing or broken file reads as empty. Nothing here throws.
 */

const FILE_NAME = 'settled.json'
const CHAT_ID = /^[1-9]\d*$/
/** More than one history page holds, so a row a restart can read back is never forgotten. */
export const SETTLED_PER_CHAT = 400

export interface ResetHandoff {
  chatId: string
  messageId: number
  previousPin: string | null
  freshPin: string
  /** The session that asked, as Claude Code names it to its own daemon. */
  sessionId: string | null
  /** When it was accepted. */
  at: number
  /** The fresh session starts while the old one still runs. */
  beside?: true
  /** The two cannot run at once here, and the old one first finishes what it was given: nothing is asked of the
   *  launcher yet, and there is no fresh pin. */
  finishing?: true
}

export interface OwedAnswer {
  chatId: string
  messageId: number
  outcome: string
  /** Another agent asked, so the answer is a reply to that very message. */
  peer?: true
}

export interface SettledChat {
  /** Every COMMAND up to this message is settled. It says nothing about a question. */
  through: number
  /** The last confirmed reset. No later session reads a row up to it. */
  floor: number
  /** What became of a message, by its id. */
  messages: Record<string, string>
  /** Hashes of texts whose rows have no known id yet. */
  said: string[]
}

export interface SettledFile {
  chats: Record<string, SettledChat>
  handoff: ResetHandoff | null
  owed: OwedAnswer[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
export const messageIdOf = (value: unknown): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
const textOf = (value: unknown): string | null => (typeof value === 'string' && value ? value : null)
const hashOf = (text: string): string => createHash('sha256').update(text.trim()).digest('hex').slice(0, 32)

function parse(raw: string | null): SettledFile {
  const file: SettledFile = { chats: {}, handoff: null, owed: [] }
  let body: unknown
  try {
    body = JSON.parse(raw ?? 'null')
  } catch {
    return file
  }
  if (!isRecord(body)) return file
  for (const [chatId, chat] of Object.entries(isRecord(body.chats) ? body.chats : {})) {
    if (!CHAT_ID.test(chatId) || !isRecord(chat)) continue
    file.chats[chatId] = {
      through: messageIdOf(chat.through),
      floor: messageIdOf(chat.floor),
      messages: Object.fromEntries(Object.entries(isRecord(chat.messages) ? chat.messages : {})
        .filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
      said: Array.isArray(chat.said) ? chat.said.filter((hash): hash is string => typeof hash === 'string') : [],
    }
  }
  for (const owed of Array.isArray(body.owed) ? body.owed : []) {
    if (!isRecord(owed) || !CHAT_ID.test(String(owed.chatId)) || !messageIdOf(owed.messageId) || !textOf(owed.outcome)) continue
    oweIn(file, {
      chatId: String(owed.chatId), messageId: messageIdOf(owed.messageId), outcome: String(owed.outcome), ...(owed.peer === true && { peer: true }),
    })
  }
  const asked = body.handoff
  const finishing = isRecord(asked) && asked.finishing === true
  if (isRecord(asked) && CHAT_ID.test(String(asked.chatId)) && messageIdOf(asked.messageId) && (finishing || textOf(asked.freshPin))) {
    file.handoff = {
      chatId: String(asked.chatId),
      messageId: messageIdOf(asked.messageId),
      previousPin: textOf(asked.previousPin),
      freshPin: finishing ? '' : String(asked.freshPin),
      sessionId: textOf(asked.sessionId),
      at: messageIdOf(asked.at),
      ...(asked.beside === true && { beside: true }),
      ...(finishing && { finishing }),
    }
  }
  return file
}

export function settledChat(file: SettledFile, chatId: string): SettledChat {
  return (file.chats[chatId] ??= { through: 0, floor: 0, messages: {}, said: [] })
}

/** Put one message in the file. The oldest go first once a chat is full. */
export function settleIn(file: SettledFile, chatId: string, messageId: number, verdict: string): void {
  const chat = settledChat(file, chatId)
  chat.messages[messageId] = verdict
  const ids = Object.keys(chat.messages).map(Number).sort((a, b) => a - b)
  for (const id of ids.slice(0, Math.max(0, ids.length - SETTLED_PER_CHAT))) {
    // Hundreds of settled messages behind it, no command runs any more.
    chat.through = Math.max(chat.through, id)
    delete chat.messages[id]
  }
}

/** An answer to post. A later one about the same message takes its place. */
export function oweIn(file: SettledFile, owed: OwedAnswer): void {
  file.owed = [...file.owed.filter((other) => other.chatId !== owed.chatId || other.messageId !== owed.messageId), owed]
}

export type SettledStore = ReturnType<typeof settledStore>

export function settledStore(deps: {
  home: string
  assistantId: string | number
  read(path: string): string | null
  write(path: string, body: string): boolean
}) {
  const dir = agentStateDir(deps.home, deps.assistantId)
  const path = dir && joinDir(dir, FILE_NAME)
  const load = () => parse(path ? deps.read(path) : null)
  let file = load()
  let left = false

  /**
   * One change, one write. `keep`: this process goes by the change even when
   * the disk refused it, and the next write saves it. Without it a change that
   * was not saved did not happen.
   */
  const update = (change: (next: SettledFile) => void, { keep = false } = {}): boolean => {
    const next = structuredClone(file)
    change(next)
    const saved = !!path && !left && deps.write(path, JSON.stringify(next))
    if (saved || keep) file = next
    return saved
  }
  const valid = (chatId: string, messageId: number) => CHAT_ID.test(chatId) && messageIdOf(messageId) > 0

  return {
    valid,
    update,
    current: (): Readonly<SettledFile> => file,
    /** Read the file again: another daemon may have held the channel since. A
     *  file that is gone or broken takes nothing away from this process. */
    reload(): void {
      const own = left ? file.owed : []
      left = false
      const saved = load()
      if (Object.keys(saved.chats).length > 0) file = saved
      for (const owed of own) oweIn(file, owed)
    },
    /** The file as it is on the disk now, whatever this process holds. */
    saved: load,
    /** The channel goes to another daemon, which writes the file and gives the answers it owes from here on. Each
     *  write is the whole file, so nothing this process still notes goes to the disk until it reads the file again. */
    leave(): void {
      left = true
      file.owed = []
    },
    /** Did the daemon deal with this message itself? Then nobody else gets it. */
    has: (chatId: string, messageId: number): boolean =>
      Object.hasOwn(file.chats[chatId]?.messages ?? {}, String(messageId)),
    /** The same for a command, which an accepted /new behind it settles too. */
    hasCommand: (chatId: string, messageId: number): boolean => {
      const chat = file.chats[chatId]
      return !!chat && (messageId <= chat.through || Object.hasOwn(chat.messages, String(messageId)))
    },
    note: (chatId: string, messageId: number, verdict: string): boolean =>
      valid(chatId, messageId) && update((next) => settleIn(next, chatId, messageId, verdict), { keep: true }),
    /** The message is open again: its command failed, or its author rewrote it. */
    reopen(chatId: string, messageId: number): void {
      if (!Object.hasOwn(file.chats[chatId]?.messages ?? {}, String(messageId))) return
      update((next) => { delete settledChat(next, chatId).messages[messageId] }, { keep: true })
    },
    /** A text this daemon is about to post. */
    willSay(chatId: string, text: string): void {
      if (!CHAT_ID.test(chatId)) return
      const hash = hashOf(text)
      update((next) => {
        const chat = settledChat(next, chatId)
        chat.said = [...chat.said.filter((known) => known !== hash), hash].slice(-SETTLED_PER_CHAT)
      }, { keep: true })
    },
    /** It was posted as this row. With no id the hash stays, and still names it. */
    didSay(chatId: string, text: string, messageId: number | null): void {
      if (messageId === null || !valid(chatId, messageId)) return
      const hash = hashOf(text)
      update((next) => {
        const chat = settledChat(next, chatId)
        chat.said = chat.said.filter((known) => known !== hash)
        settleIn(next, chatId, messageId, 'said')
      }, { keep: true })
    },
    /** Is this assistant row one of the daemon's own? The line that asks for a message again always is: a session
     *  that has let go of the channel says it too, and that one writes nothing here any more. */
    said: (chatId: string, messageId: number, text: unknown): boolean => {
      if (text === STARTING_LINE) return true
      const chat = file.chats[chatId]
      return !!chat && (chat.messages[messageId] === 'said' || (typeof text === 'string' && chat.said.includes(hashOf(text))))
    },
    owed: (): readonly OwedAnswer[] => file.owed,
    /** They have it. A later answer about the same message stays owed. */
    told({ chatId, messageId, outcome }: OwedAnswer): void {
      const given = (owed: OwedAnswer) => owed.chatId === chatId && owed.messageId === messageId && owed.outcome === outcome
      if (file.owed.some(given)) update((next) => { next.owed = next.owed.filter((owed) => !given(owed)) }, { keep: true })
    },
  }
}
