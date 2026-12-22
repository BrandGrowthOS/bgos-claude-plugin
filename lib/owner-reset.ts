import { freshPinnedSessionId, joinDir, RESET_TAKEN_FILE_NAME } from '../bin/hoai-core.mjs'
import { sessionPinPath } from './session-pin.ts'
import { agentStateDir, parseSupervisorFile, restartMarkerPath, supervisorFilePath } from './update-readiness.ts'

/**
 * The owner's /new: what was decided about each command, and where an accepted
 * one stands. All of it is one file beside the session pin.
 *
 * ONE VERDICT PER COMMAND, KEPT. The poll, the socket, the stream and every
 * later daemon can replay the same row. A command is decided once, by chat and
 * message, and the verdict is saved before anyone is told, so a replay finds it
 * and stays quiet. A refusal moves neither the pin nor the history cutoff, and
 * says nothing about a command in any other chat.
 *
 * A HANDOFF IS CONFIRMED, NEVER ASSUMED. Accepting a command only asks the
 * launcher for a fresh session. Until that session runs, the request is
 *
 *   waiting   the restart marker is on disk, the launcher has not read it
 *   taken     the launcher has it and is ending claude
 *   gone      neither file is there: the old claude has exited
 *
 * and the daemon holds every message meanwhile. The launcher moves the request
 * on, or the daemon calls it off, by deleting the same file: only one of the
 * two deletes succeeds, so a request called off can never run later.
 */

const FILE_NAME = 'owner-reset.json'
const CHAT_ID = /^[1-9]\d*$/
/** An older command must never interrupt a conversation that moved on. */
const FRESH_MS = 120_000
/** Past this many in one chat, the older half is kept as one number: all settled. */
const VERDICTS_PER_CHAT = 200

/** How long each step of a handoff may take before it is called off. The
 *  launcher reads the marker every 3 s and claude ends within seconds, so this
 *  is for a launcher that is stuck, not for a slow one. */
export const RESET_WAIT_SECONDS = 120

export type ResetOutcome =
  | 'duplicate' | 'unsaved' | 'stale' | 'no_launcher' | 'upgrade_launcher' | 'failed' | 'restarting'
type ResetVerdict = 'accepted' | 'cancelled' | 'refused' | 'unknown_chat' | Exclude<ResetOutcome, 'duplicate' | 'unsaved'>

/** What the owner reads, one line per outcome that says anything. */
export const RESET_REPLIES = {
  restarting: 'Starting a fresh session in this chat. Your files and previous conversation are saved.',
  refused: "Only the owner can use /new in this agent's main chat.",
  unknown_chat: 'I could not find this chat in my list of chats, so this session continues. Please send /new again.',
  upgrade_launcher: 'This launcher cannot handle /new yet. Restart hoai to load the update, then send /new again.',
  // tmux can type /clear but cannot tell us when the next session is ready.
  // A question sent with the command could be cleared with the old one.
  no_launcher: '/new needs the hoai launcher. This session is unchanged. Run /clear in Claude Code or start the agent with hoai --new.',
  failed: 'I could not start a fresh session, so this session continues. Please send /new again.',
  unsaved: 'I could not save /new on this computer, so this session continues. Check its disk space, then send /new again.',
  cancelled: 'The fresh session did not start, so this session continues. Please send /new again.',
} as const

interface ChatResets {
  /** Every command up to this message is settled. */
  through: number
  /** The last confirmed reset. No later session reads a row up to it. */
  floor: number
  verdicts: Record<string, string>
}

export interface ResetHandoff {
  chatId: string
  messageId: number
  previousPin: string | null
  freshPin: string
  /** The session that asked, as Claude Code names it to its own daemon. */
  sessionId: string | null
}

interface ResetFile {
  chats: Record<string, ChatResets>
  handoff: ResetHandoff | null
}

const messageIdOf = (value: unknown): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
const textOf = (value: unknown): string | null => (typeof value === 'string' && value ? value : null)

function parse(raw: string | null): ResetFile {
  const file: ResetFile = { chats: {}, handoff: null }
  let body: { chats?: Record<string, Partial<ChatResets> | null>; handoff?: Partial<ResetHandoff> | null } | null
  try {
    body = JSON.parse(raw ?? 'null')
  } catch {
    return file
  }
  for (const [chatId, chat] of Object.entries(body?.chats ?? {})) {
    if (!CHAT_ID.test(chatId) || !chat) continue
    file.chats[chatId] = {
      through: messageIdOf(chat.through),
      floor: messageIdOf(chat.floor),
      verdicts: chat.verdicts && typeof chat.verdicts === 'object' ? { ...chat.verdicts } : {},
    }
  }
  const asked = body?.handoff
  if (asked && CHAT_ID.test(String(asked.chatId)) && messageIdOf(asked.messageId) && textOf(asked.freshPin)) {
    file.handoff = {
      chatId: String(asked.chatId),
      messageId: messageIdOf(asked.messageId),
      previousPin: textOf(asked.previousPin),
      freshPin: String(asked.freshPin),
      sessionId: textOf(asked.sessionId),
    }
  }
  return file
}

function chatOf(file: ResetFile, chatId: string): ChatResets {
  return (file.chats[chatId] ??= { through: 0, floor: 0, verdicts: {} })
}

function record(file: ResetFile, chatId: string, messageId: number, verdict: ResetVerdict): void {
  const chat = chatOf(file, chatId)
  chat.verdicts[messageId] = verdict
  const ids = Object.keys(chat.verdicts).map(Number).sort((a, b) => a - b)
  if (ids.length <= VERDICTS_PER_CHAT) return
  for (const id of ids.slice(0, ids.length - VERDICTS_PER_CHAT / 2)) {
    chat.through = Math.max(chat.through, id)
    delete chat.verdicts[id]
  }
}

export type OwnerResets = ReturnType<typeof ownerResets>

export function ownerResets(deps: {
  home: string
  assistantId: string | number
  /** CLAUDE_CODE_SESSION_ID, or null when Claude Code did not name one. */
  sessionId: string | null
  alive(pid: number): boolean
  read(path: string): string | null
  write(path: string, body: string): boolean
  /** True only when this call removed the file. */
  remove(path: string): boolean
}) {
  const { home, assistantId, read, write, remove } = deps
  const dir = agentStateDir(home, assistantId)
  const pin = sessionPinPath(home, assistantId)
  const supervisor = supervisorFilePath(home, assistantId)
  const marker = restartMarkerPath(home, assistantId)
  const path = dir && joinDir(dir, FILE_NAME)
  const taken = dir && joinDir(dir, RESET_TAKEN_FILE_NAME)

  const load = () => parse(path ? read(path) : null)
  const save = (file: ResetFile) => !!path && write(path, JSON.stringify(file))
  const settledIn = (file: ResetFile, chatId: string, messageId: number) => {
    const chat = file.chats[chatId]
    return !!chat && (messageId <= chat.through || Object.hasOwn(chat.verdicts, String(messageId)))
  }
  const restorePin = (asked: Pick<ResetHandoff, 'previousPin' | 'freshPin'>) => {
    if (!pin || read(pin) !== asked.freshPin) return
    if (asked.previousPin === null) remove(pin)
    else write(pin, asked.previousPin)
  }
  const markerIsOurs = () => {
    try {
      return JSON.parse((marker && read(marker)) || 'null')?.reason === 'owner_reset'
    } catch {
      return false
    }
  }

  const stage = (): 'waiting' | 'taken' | 'gone' => {
    if (marker && read(marker) !== null) return 'waiting'
    return taken && read(taken) !== null ? 'taken' : 'gone'
  }

  /** Save the verdict on a command that will not run. False when it was not saved. */
  const settle = (chatId: string, messageId: number, verdict: ResetVerdict): boolean => {
    if (!CHAT_ID.test(chatId) || !messageIdOf(messageId)) return false
    const file = load()
    record(file, chatId, messageId, verdict)
    return save(file)
  }

  return {
    stage,
    settle,
    settled: (chatId: string, messageId: number) => settledIn(load(), chatId, messageId),
    handoff: (): ResetHandoff | null => load().handoff,

    /** The caller has checked the sender and the owner's main chat. */
    request(input: { chatId: string; messageId: number; sentDate: unknown; now: number }): ResetOutcome {
      const { chatId, messageId, sentDate, now } = input
      if (!pin || !supervisor || !marker || !CHAT_ID.test(chatId) || !messageIdOf(messageId)) return 'unsaved'
      const file = load()
      if (settledIn(file, chatId, messageId)) return 'duplicate'
      const close = <V extends ResetVerdict>(verdict: V) => (settle(chatId, messageId, verdict) ? verdict : 'unsaved')

      const sent = typeof sentDate === 'number' ? sentDate : typeof sentDate === 'string' ? Date.parse(sentDate) : NaN
      if (!Number.isFinite(sent) || Math.abs(now - sent) > FRESH_MS) {
        close('stale')
        return 'stale'
      }
      const launcher = parseSupervisorFile(read(supervisor))
      if (!launcher || !launcher.capabilities.includes('relaunch') || !deps.alive(launcher.pid)) return close('no_launcher')
      // A launcher can outlive a plugin upgrade. Older ones spend the update
      // budget on /new and can silently drop the marker after three restarts.
      if (!launcher.capabilities.includes('owner_reset')) return close('upgrade_launcher')

      const previousPin = read(pin)
      const freshPin = freshPinnedSessionId({ path: pin, writeFile: write })
      if (!freshPin) return close('failed')
      const handoff: ResetHandoff = { chatId, messageId, previousPin, freshPin, sessionId: deps.sessionId }
      record(file, chatId, messageId, 'accepted')
      // Older commands in this chat are answered by this one.
      chatOf(file, chatId).through = Math.max(chatOf(file, chatId).through, messageId)
      file.handoff = handoff
      if (!save(file)) {
        restorePin(handoff)
        return 'unsaved'
      }
      // Publish the marker last. Its reader can end this process immediately.
      if (write(marker, JSON.stringify({ reason: 'owner_reset', requestedAt: new Date(now).toISOString() }))) {
        return 'restarting'
      }
      restorePin(handoff)
      file.handoff = null
      record(file, chatId, messageId, 'failed')
      save(file)
      return 'failed'
    },

    /**
     * Read once per arm, before anything is delivered: the request this daemon
     * still has to hold for, and each chat's history cutoff. A new daemon that
     * finds neither file is the fresh session, and only then does the cutoff
     * move. `holding` is this process saying it made the request itself. A pin
     * that names the old session again means the request was called off.
     */
    resume(holding: boolean): { handoff: ResetHandoff | null; floors: Map<string, number> } {
      const file = load()
      const asked = file.handoff
      const inOldSession = holding ||
        (deps.sessionId !== null && (deps.sessionId === asked?.sessionId || deps.sessionId === asked?.previousPin))
      const calledOff = !!asked && !!pin && read(pin) === asked.previousPin
      if (asked && stage() === 'gone' && (calledOff || !inOldSession)) {
        const chat = chatOf(file, asked.chatId)
        if (calledOff) record(file, asked.chatId, asked.messageId, 'cancelled')
        else chat.floor = Math.max(chat.floor, asked.messageId)
        file.handoff = null
        save(file)
      }
      const floors = Object.entries(file.chats).filter(([, chat]) => chat.floor > 0)
      return { handoff: file.handoff, floors: new Map(floors.map(([chatId, chat]) => [chatId, chat.floor])) }
    },

    /**
     * Call an unconfirmed request off: it can no longer run, and the pin names
     * the session that stays. False when the launcher moved first, so the
     * request is one step further than it was. A marker that another restart
     * wrote over ours is left for the launcher.
     */
    cancel(asked: ResetHandoff): boolean {
      const at = stage()
      if (at === 'waiting' && markerIsOurs() && !remove(marker!)) return false
      if (at === 'taken' && !remove(taken!)) return false
      restorePin(asked)
      const file = load()
      file.handoff = null
      record(file, asked.chatId, asked.messageId, 'cancelled')
      save(file)
      return true
    },
  }
}
