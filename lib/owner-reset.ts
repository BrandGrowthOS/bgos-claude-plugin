import {
  freshPinnedSessionId, joinDir, PENDING_PIN_FILE_NAME, RESET_CONFIRMED_FILE_NAME, RESET_READY_FILE_NAME, RESET_TAKEN_FILE_NAME,
} from '../bin/hoai-core.mjs'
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
 * THE OLD SESSION WORKS UNTIL THE FRESH ONE RUNS. Accepting a command ends
 * nothing and turns nobody away. The session that is there keeps the channel,
 * gets everything that is sent, and answers it. Where the launcher can start
 * the fresh session beside it, the request moves on in one file:
 *
 *   waiting     the restart marker is on disk, the launcher has not read it
 *   taken       the launcher has it and is starting the fresh session
 *   ready       the fresh session is up (up). The old one finishes what it was
 *               given, and then lets go of the channel (lib/reset-work.ts)
 *   confirmed   the fresh one has the channel (confirm), and the old one ends
 *   gone        no file is there: the fresh session ended before it was up
 *
 * Where two cannot run at once (Windows, or no `expect`), the old session first
 * finishes what it was given (`finishing`), and only then is its restart asked
 * for (release). `gone` then says that the old claude has exited, and the fresh
 * session confirms by coming up.
 *
 * Each step takes the file of the step before it, and calling the request off
 * (cancel) deletes that same file. Only one of the two succeeds, so a request
 * called off can never run later, and one that is confirmed is never called off.
 *
 * CONFIRMED BY NAME. The request names the session it asks for, and only that
 * session's daemon confirms it. Another session that is open beside the old one
 * leaves the channel to it, for as long as a step may take.
 */

/** An older command must never interrupt a conversation that moved on. */
const FRESH_MS = 120_000

/** How long each step of a handoff may take before it is called off. The
 *  launcher reads the marker every 3 s and claude starts within seconds, so this
 *  is for a launcher that is stuck, not for a slow one. */
export const RESET_WAIT_SECONDS = 120

export type ResetStage = 'waiting' | 'taken' | 'ready' | 'confirmed' | 'gone'
export type ResetOutcome =
  | 'duplicate' | 'unsaved' | 'stale' | 'no_launcher' | 'upgrade_launcher' | 'failed' | 'restarting'
type ResetVerdict =
  | 'accepted' | 'joined' | 'cancelled' | 'refused' | 'unknown_chat' | 'starting' | Exclude<ResetOutcome, 'duplicate' | 'unsaved'>

const RESTARTING = 'Starting a fresh session in this chat. Your files and previous conversation are saved.'
/** What the sender reads, one line per outcome that says anything. */
export const RESET_REPLIES: Readonly<Record<string, string>> = {
  restarting: RESTARTING,
  /** Another /new for the same fresh session. */
  joined: RESTARTING,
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
  /** To what would be lost between the old session and the fresh one. */
  starting: STARTING_LINE,
}

function decide(file: SettledFile, chatId: string, messageId: number, verdict: ResetVerdict, peer = false): void {
  settleIn(file, chatId, messageId, verdict)
  const outcome = verdict === 'accepted' ? 'restarting' : verdict
  if (Object.hasOwn(RESET_REPLIES, outcome)) oweIn(file, { chatId, messageId, outcome, ...(peer && { peer }) })
}

/** When a message was sent, in ms, or NaN. */
export const sentAtMs = (sentDate: unknown): number =>
  typeof sentDate === 'number' ? sentDate : typeof sentDate === 'string' ? Date.parse(sentDate) : NaN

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
  /** True only when this call moved the file. */
  rename(from: string, to: string): boolean
}) {
  const { home, assistantId, sessionId, store, read, write, remove, rename } = deps
  const dir = agentStateDir(home, assistantId)
  const pin = sessionPinPath(home, assistantId)
  const supervisor = supervisorFilePath(home, assistantId)
  const marker = restartMarkerPath(home, assistantId)
  const taken = dir && joinDir(dir, RESET_TAKEN_FILE_NAME)
  const ready = dir && joinDir(dir, RESET_READY_FILE_NAME)
  const confirmed = dir && joinDir(dir, RESET_CONFIRMED_FILE_NAME)
  const pendingPin = dir && joinDir(dir, PENDING_PIN_FILE_NAME)

  const parsed = (path: string | null): Record<string, unknown> | null => {
    try {
      return JSON.parse((path && read(path)) || 'null')
    } catch {
      return null
    }
  }
  const restorePin = (asked: Pick<ResetHandoff, 'previousPin' | 'freshPin'>) => {
    if (!pin || !asked.freshPin || read(pin) !== asked.freshPin) return
    if (asked.previousPin === null) remove(pin)
    else write(pin, asked.previousPin)
  }
  /** A pin that names the old session again. While that one is finishing, its pin was never touched. */
  const calledOff = (asked: ResetHandoff) => !asked.finishing && !!pin && read(pin) === asked.previousPin
  /**
   * Does this daemon serve the session the request asked for? Its launcher can
   * have started it under another id than the one asked for, and names that one
   * in the pin or, until it has stayed up, in the pending pin. A Claude Code
   * that names no session proves itself by the time: it started afterwards.
   */
  const isFresh = (asked: ResetHandoff): boolean => {
    if (asked.finishing) return false
    if (sessionId === null) return deps.startedAt() >= asked.at
    if (isOld(asked)) return false
    return sessionId === asked.freshPin || sessionId === (pin && read(pin)?.trim()) || sessionId === parsed(pendingPin)?.sessionId
  }
  const isOld = (asked: ResetHandoff): boolean => sessionId !== null && (sessionId === asked.sessionId || sessionId === asked.previousPin)

  /** Read in the order the file moves, so a step taken in between is still seen. The marker is every restart's: one that
   *  another restart wrote while the launcher has this request says nothing about it. */
  const stage = (): ResetStage => {
    const waiting = !!marker && read(marker) !== null
    for (const [at, path] of [['taken', taken], ['ready', ready], ['confirmed', confirmed]] as const) {
      if (path && read(path) !== null) return at
    }
    return waiting ? 'waiting' : 'gone'
  }

  /** Save the verdict on a message nobody will get. False when it was not saved. */
  const settle = (chatId: string, messageId: number, verdict: ResetVerdict, { keep = false, peer = false } = {}): boolean =>
    store.valid(chatId, messageId) && store.update((file) => decide(file, chatId, messageId, verdict, peer), { keep })

  /** Ask the launcher for the fresh session: its pin first, then the handoff, and the marker last, because its
   *  reader can end this process at once. */
  const askLauncher = (asked: Omit<ResetHandoff, 'previousPin' | 'freshPin'>, now: number, accept = (_file: SettledFile) => {}): 'restarting' | 'failed' | 'unsaved' => {
    const previousPin = read(pin!)
    const freshPin = freshPinnedSessionId({ path: pin!, writeFile: write })
    if (!freshPin) return 'failed'
    const handoff: ResetHandoff = { ...asked, previousPin, freshPin }
    const saved = store.update((file) => {
      accept(file)
      file.handoff = handoff
    })
    if (!saved) {
      restorePin(handoff)
      return 'unsaved'
    }
    if (write(marker!, JSON.stringify({ reason: 'owner_reset', requestedAt: new Date(now).toISOString() }))) return 'restarting'
    restorePin(handoff)
    return 'failed'
  }
  const drop = (asked: Pick<ResetHandoff, 'chatId' | 'messageId'>, verdict: 'failed' | 'cancelled') => {
    store.update((file) => {
      file.handoff = null
      decide(file, asked.chatId, asked.messageId, verdict)
    }, { keep: true })
  }

  /** Is this the fresh session, beside an old one that still works? */
  const awaited = (): boolean => {
    store.reload()
    const asked = store.current().handoff
    return !!asked?.beside && !calledOff(asked) && isFresh(asked) && ['taken', 'ready'].includes(stage())
  }
  /** It says so, once: the old one may finish now. */
  const up = (): boolean => awaited() && (stage() === 'ready' || rename(taken!, ready!))
  /** Read off the disk, because the session that let go no longer hears of it: the fresh one has the channel. */
  const over = (asked: ResetHandoff): boolean =>
    stage() === 'confirmed' || (store.saved().chats[asked.chatId]?.floor ?? 0) >= asked.messageId

  return {
    stage,
    settle,
    awaited,
    up,
    over,
    settled: store.hasCommand,
    handoff: (): ResetHandoff | null => store.current().handoff,

    /** The caller has checked the sender and the owner's main chat. */
    request(input: { chatId: string; messageId: number; sentDate: unknown; now: number }): ResetOutcome {
      const { chatId, messageId, sentDate, now } = input
      if (!pin || !supervisor || !marker || !store.valid(chatId, messageId)) return 'unsaved'
      if (store.hasCommand(chatId, messageId)) return 'duplicate'
      const close = <V extends ResetVerdict>(verdict: V) => (settle(chatId, messageId, verdict) ? verdict : 'unsaved')

      const sent = sentAtMs(sentDate)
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

      const beside = launcher.capabilities.includes('owner_reset_beside')
      const accept = (file: SettledFile) => {
        decide(file, chatId, messageId, 'accepted')
        // Older commands in this chat are answered by this one.
        const chat = settledChat(file, chatId)
        chat.through = Math.max(chat.through, messageId)
      }
      const asked = { chatId, messageId, sessionId, at: now }
      if (!beside) {
        const saved = store.update((file) => {
          accept(file)
          file.handoff = { ...asked, previousPin: read(pin), freshPin: '', finishing: true }
        })
        return saved ? 'restarting' : 'unsaved'
      }
      const outcome = askLauncher({ ...asked, beside }, now, accept)
      if (outcome !== 'failed') return outcome
      // Told as failed whether or not the verdict reached the disk before the marker did not.
      if (store.current().handoff) {
        drop(asked, 'failed')
        return 'failed'
      }
      return close('failed')
    },

    /** The session has finished what it was given and lets go of the channel. Where its launcher could not start the
     *  fresh one beside it, the restart is asked for now. False when that failed: the session stays. */
    release(asked: ResetHandoff, now: number): boolean {
      if (!asked.finishing) return true
      const { chatId, messageId, sessionId: by } = asked
      if (askLauncher({ chatId, messageId, sessionId: by, at: now }, now) === 'restarting') return true
      drop(asked, 'failed')
      return false
    },

    /** An answer beside the verdict that is saved, or could not be. */
    owe(owed: OwedAnswer): void {
      store.update((file) => oweIn(file, owed), { keep: true })
    },

    /** Is the channel for another session than this one? Asked before the
     *  channel is taken. The session that asked keeps it until it lets go. Where its own claude ends first, a daemon
     *  that comes back inside it after that is on its way out, and the fresh session finds no file. */
    awaitsAnother(): boolean {
      store.reload()
      const asked = store.current().handoff
      if (!asked || asked.finishing || calledOff(asked)) return false
      return asked.beside ? !isFresh(asked) && !isOld(asked) : !isFresh(asked) || stage() !== 'gone'
    },

    /**
     * Read once per arm, before anything is delivered: the request that is not
     * finished yet, and each chat's history cutoff. The session it asked for
     * goes by the new cutoff from here on. Beside an old session it is still
     * `confirming`: the cutoff is saved, and the old one ended, by confirm.
     * `fresh`: this arm is the first of the session it asked for, with the old
     * one gone.
     */
    resume(): { handoff: ResetHandoff | null; floors: Map<string, number>; confirming?: ResetHandoff; fresh?: true } {
      const beside = up()
      const asked = store.current().handoff
      const off = !!asked && calledOff(asked)
      const alone = !!asked && !beside && ['gone', 'confirmed'].includes(stage()) && (off || isFresh(asked))
      if (alone) {
        store.update((file) => {
          const chat = settledChat(file, asked.chatId)
          if (off) decide(file, asked.chatId, asked.messageId, 'cancelled')
          else chat.floor = Math.max(chat.floor, asked.messageId)
          file.handoff = null
        }, { keep: true })
      }
      const { handoff, chats } = store.current()
      const floors = new Map(Object.entries(chats).filter(([, chat]) => chat.floor > 0).map(([chatId, chat]) => [chatId, chat.floor]))
      if (!beside || !asked) return { handoff, floors, ...(alone && !off && { fresh: true as const }) }
      floors.set(asked.chatId, Math.max(floors.get(asked.chatId) ?? 0, asked.messageId))
      return { handoff: null, floors, confirming: asked }
    },

    /** The fresh session has the channel and hears everything: the old one may end. False when the request was
     *  called off meanwhile, and then the channel is not this session's. */
    confirm(asked: ResetHandoff): boolean {
      if (!rename(ready!, confirmed!)) return false
      store.update((file) => {
        const chat = settledChat(file, asked.chatId)
        chat.floor = Math.max(chat.floor, asked.messageId)
        file.handoff = null
      }, { keep: true })
      return true
    },

    /**
     * Call an unconfirmed request off: it can no longer run, and the pin names
     * the session that stays. False when the launcher or the fresh session
     * moved first, so the request is one step further than it was. A marker
     * that another restart wrote over ours is left for the launcher.
     */
    cancel(asked: ResetHandoff): boolean {
      if (over(asked)) return false
      const at = stage()
      if (at === 'waiting' && parsed(marker)?.reason === 'owner_reset' && !remove(marker!)) return false
      if (at === 'taken' && !remove(taken!)) return false
      if (at === 'ready' && !remove(ready!)) return false
      restorePin(asked)
      drop(asked, 'cancelled')
      return true
    },
  }
}
