import { freshPinnedSessionId, joinDir, PENDING_PIN_FILE_NAME, RESET_TAKEN_FILE_NAME } from '../bin/hoai-core.mjs'
import { STARTING_LINE } from './session-gate.ts'
import { sessionPinPath } from './session-pin.ts'
import { type OwedAnswer, oweIn, type ResetHandoff, settledChat, type SettledFile, settleIn, type SettledStore } from './settled-store.ts'
import { agentStateDir, parseSupervisorFile, restartMarkerPath, supervisorFilePath } from './update-readiness.ts'

export type { ResetHandoff } from './settled-store.ts'

/**
 * The owner's /new: what was decided about each command, and where an accepted
 * one stands. The verdicts and the handoff live in the settled store
 * (lib/settled-store.ts), so both reach the disk in one write.
 *
 * ONE VERDICT PER COMMAND, KEPT. The poll, the socket, the stream and every
 * later daemon can replay the same row. A command is decided once, by chat and
 * message, and the verdict is saved before anyone is told, so a replay finds it
 * and stays quiet. A refusal moves neither the pin nor the history cutoff, and
 * says nothing about a command in any other chat. What the owner has to be told
 * is owed from that same write on, until it has been posted.
 *
 * A HANDOFF IS CONFIRMED, NEVER ASSUMED. Accepting a command only asks the
 * launcher for a fresh session. Until that session runs, the request is
 *
 *   waiting   the restart marker is on disk, the launcher has not read it
 *   taken     the launcher has it and is ending claude
 *   gone      neither file is there: the old claude has exited
 *
 * and the daemon hands nothing to any session meanwhile (lib/session-gate.ts).
 * The launcher moves the request on, or the daemon calls it off, by deleting
 * the same file: only one of the two deletes succeeds, so a request called off
 * can never run later.
 *
 * CONFIRMED BY NAME. The request names the session it asks for, and only that
 * session's daemon confirms it. Another session that is open beside the old one
 * leaves the channel to it, for as long as a step may take.
 */

/** An older command must never interrupt a conversation that moved on. */
const FRESH_MS = 120_000

/** How long each step of a handoff may take before it is called off. The
 *  launcher reads the marker every 3 s and claude ends within seconds, so this
 *  is for a launcher that is stuck, not for a slow one. */
export const RESET_WAIT_SECONDS = 120

export type ResetOutcome =
  | 'duplicate' | 'unsaved' | 'stale' | 'no_launcher' | 'upgrade_launcher' | 'failed' | 'restarting'
type ResetVerdict =
  | 'accepted' | 'cancelled' | 'refused' | 'unknown_chat' | 'starting' | Exclude<ResetOutcome, 'duplicate' | 'unsaved'>

/** What the sender reads, one line per outcome that says anything. */
export const RESET_REPLIES: Readonly<Record<string, string>> = {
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
  stale: 'I saw /new too late to run it, so this session continues. Please send /new again.',
  /** To anything that was sent while the fresh session starts, another /new included. */
  starting: STARTING_LINE,
}

function decide(file: SettledFile, chatId: string, messageId: number, verdict: ResetVerdict, peer = false): void {
  settleIn(file, chatId, messageId, verdict)
  const outcome = verdict === 'accepted' ? 'restarting' : verdict
  if (Object.hasOwn(RESET_REPLIES, outcome)) oweIn(file, { chatId, messageId, outcome, ...(peer && { peer }) })
}

export type OwnerResets = ReturnType<typeof ownerResets>

export function ownerResets(deps: {
  home: string
  assistantId: string | number
  store: SettledStore
  /** CLAUDE_CODE_SESSION_ID, or null when Claude Code did not name one. */
  sessionId: string | null
  /** When this daemon started. */
  startedAt(): number
  alive(pid: number): boolean
  read(path: string): string | null
  write(path: string, body: string): boolean
  /** True only when this call removed the file. */
  remove(path: string): boolean
}) {
  const { home, assistantId, sessionId, store, read, write, remove } = deps
  const dir = agentStateDir(home, assistantId)
  const pin = sessionPinPath(home, assistantId)
  const supervisor = supervisorFilePath(home, assistantId)
  const marker = restartMarkerPath(home, assistantId)
  const taken = dir && joinDir(dir, RESET_TAKEN_FILE_NAME)
  const pendingPin = dir && joinDir(dir, PENDING_PIN_FILE_NAME)

  const parsed = (path: string | null): Record<string, unknown> | null => {
    try {
      return JSON.parse((path && read(path)) || 'null')
    } catch {
      return null
    }
  }
  const restorePin = (asked: Pick<ResetHandoff, 'previousPin' | 'freshPin'>) => {
    if (!pin || read(pin) !== asked.freshPin) return
    if (asked.previousPin === null) remove(pin)
    else write(pin, asked.previousPin)
  }
  /** A pin that names the old session again. */
  const calledOff = (asked: ResetHandoff) => !!pin && read(pin) === asked.previousPin
  /**
   * Does this daemon serve the session the request asked for? Its launcher can
   * have started it under another id than the one asked for, and names that one
   * in the pin or, until it has stayed up, in the pending pin. A Claude Code
   * that names no session proves itself by the time: it started afterwards.
   */
  const isFresh = (asked: ResetHandoff): boolean => {
    if (sessionId === null) return deps.startedAt() >= asked.at
    if (isOld(asked)) return false
    return sessionId === asked.freshPin || sessionId === (pin && read(pin)?.trim()) || sessionId === parsed(pendingPin)?.sessionId
  }
  const isOld = (asked: ResetHandoff): boolean => sessionId !== null && (sessionId === asked.sessionId || sessionId === asked.previousPin)

  const stage = (): 'waiting' | 'taken' | 'gone' => {
    if (marker && read(marker) !== null) return 'waiting'
    return taken && read(taken) !== null ? 'taken' : 'gone'
  }

  /** Save the verdict on a message nobody will get. False when it was not saved. */
  const settle = (chatId: string, messageId: number, verdict: ResetVerdict, { keep = false, peer = false } = {}): boolean =>
    store.valid(chatId, messageId) && store.update((file) => decide(file, chatId, messageId, verdict, peer), { keep })

  return {
    stage,
    settle,
    settled: store.hasCommand,
    handoff: (): ResetHandoff | null => store.current().handoff,

    /** The caller has checked the sender and the owner's main chat. */
    request(input: { chatId: string; messageId: number; sentDate: unknown; now: number }): ResetOutcome {
      const { chatId, messageId, sentDate, now } = input
      if (!pin || !supervisor || !marker || !store.valid(chatId, messageId)) return 'unsaved'
      if (store.hasCommand(chatId, messageId)) return 'duplicate'
      const close = <V extends ResetVerdict>(verdict: V) => (settle(chatId, messageId, verdict) ? verdict : 'unsaved')

      const sent = typeof sentDate === 'number' ? sentDate : typeof sentDate === 'string' ? Date.parse(sentDate) : NaN
      if (!Number.isFinite(sent) || Math.abs(now - sent) > FRESH_MS) {
        // It can never run now, saved or not.
        settle(chatId, messageId, 'stale', { keep: true })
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
      const handoff: ResetHandoff = { chatId, messageId, previousPin, freshPin, sessionId, at: now }
      const saved = store.update((file) => {
        decide(file, chatId, messageId, 'accepted')
        // Older commands in this chat are answered by this one.
        const chat = settledChat(file, chatId)
        chat.through = Math.max(chat.through, messageId)
        file.handoff = handoff
      })
      if (!saved) {
        restorePin(handoff)
        return 'unsaved'
      }
      // Publish the marker last. Its reader can end this process immediately.
      if (write(marker, JSON.stringify({ reason: 'owner_reset', requestedAt: new Date(now).toISOString() }))) {
        return 'restarting'
      }
      restorePin(handoff)
      store.update((file) => {
        file.handoff = null
        decide(file, chatId, messageId, 'failed')
      }, { keep: true })
      return 'failed'
    },

    /** An answer beside the verdict that is saved, or could not be. */
    owe(owed: OwedAnswer): void {
      store.update((file) => oweIn(file, owed), { keep: true })
    },

    /** Is the channel for another session than this one? Asked before the
     *  channel is taken. The session that asked keeps it until it ends. */
    awaitsAnother(): boolean {
      store.reload()
      const asked = store.current().handoff
      return !!asked && !calledOff(asked) && !isFresh(asked) && !isOld(asked)
    },

    /**
     * Read once per arm, before anything is delivered: the request that is not
     * finished yet, and each chat's history cutoff. The session it asked for,
     * with neither file left, confirms it, and only then does the cutoff move.
     */
    resume(): { handoff: ResetHandoff | null; floors: Map<string, number> } {
      const asked = store.current().handoff
      const off = !!asked && calledOff(asked)
      if (asked && stage() === 'gone' && (off || isFresh(asked))) {
        store.update((file) => {
          const chat = settledChat(file, asked.chatId)
          if (off) decide(file, asked.chatId, asked.messageId, 'cancelled')
          else chat.floor = Math.max(chat.floor, asked.messageId)
          file.handoff = null
        }, { keep: true })
      }
      const { handoff, chats } = store.current()
      const floors = Object.entries(chats).filter(([, chat]) => chat.floor > 0)
      return { handoff, floors: new Map(floors.map(([chatId, chat]) => [chatId, chat.floor])) }
    },

    /**
     * Call an unconfirmed request off: it can no longer run, and the pin names
     * the session that stays. False when the launcher moved first, so the
     * request is one step further than it was. A marker that another restart
     * wrote over ours is left for the launcher.
     */
    cancel(asked: ResetHandoff): boolean {
      const at = stage()
      if (at === 'waiting' && parsed(marker)?.reason === 'owner_reset' && !remove(marker!)) return false
      if (at === 'taken' && !remove(taken!)) return false
      restorePin(asked)
      store.update((file) => {
        file.handoff = null
        decide(file, asked.chatId, asked.messageId, 'cancelled')
      }, { keep: true })
      return true
    },
  }
}
