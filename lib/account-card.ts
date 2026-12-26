/** One owner-only offer per observed account stop. A watcher file can trigger a card.
 * Only the answer on the original server row can authorize copying history. */
import { join } from 'node:path'
import { accountScreenText } from './agent-checkup.mjs'
import { readTapperUserId } from './inbound-channel.ts'
import { sha256Hex } from './limit-keys.mjs'
import { isHumanClick } from './skill-origins.ts'
import { loginToken, readAccountStop, sameAccountSession } from './watcher-account.mjs'
import { readRaw, writeWhole } from './watcher-limit.mjs'

const RETRY_MS = 60_000
const POLL_MS = 10_000
const TAP_MAX_AGE_MS = 90_000
/** How long a stop that cannot be offered stands before the owner is told to look in the window: long enough for a
 *  redraw or a wrong read to pass, and short enough that they hear of it within five minutes of the question. */
const UNOFFERED_MS = 3 * 60_000
/**
 * The owner's own tap on this card, too late to authorize a key: what they are told. One card per stop
 * (round 6, rvacctscreen5 N1): the card is retired then, never posted again, so the notice promises none.
 */
export const TAP_EXPIRED_RETIRED = 'Your tap on the account choice came too late to use safely, so nothing was copied. Open the agent window to check the account and choose there.'
type Receipt = {
  key: string; chat: string; id: number; digest: string; settled: boolean
  rejected?: boolean; attemptedAt?: number; manualNotice?: boolean
  /** Only on a receipt of 0.92.76, which could post a stop's card again after an expired tap: that card's number, in its callback. */
  serial?: number
  /** The owner tapped this card too late and was told; the card is retired (settled). */
  expired?: boolean
  /** The owner was told to finish in the agent's window, because this stop could not be offered as a card. */
  told?: boolean
}

// Only a failed connection establishment proves the request never arrived.
// Resets, deadlines, invalid replies and empty history are all inconclusive.
function neverConnected(error: unknown): boolean {
  const failure = (error instanceof Error && error.cause ? error.cause : error) as NodeJS.ErrnoException | null
  return (failure?.syscall === 'connect' && failure.code === 'ECONNREFUSED') ||
    (failure?.syscall === 'getaddrinfo' && (failure.code === 'ENOTFOUND' || failure.code === 'EAI_AGAIN'))
}

type CardRow = {
  id: number
  chatId: number
  sender: string | null
  text: string | null
  answeredAt?: string | null
  answerPayload?: { callbackData?: string; callback_data?: string; customText?: string; custom_text?: string; freeText?: string; free_text?: string; skipped?: boolean } | null
}

// The options come from the history service. A callback on its own, a quoted
// message or a choice belonging to a different row cannot identify the post.
export function findAccountCardRow<T extends CardRow>(
  rows: { message: T; messageOptions?: { messageId: number; callbackData: string }[] }[],
  callbackData: string,
): T | null {
  const matches = rows.filter(({ message, messageOptions }) => messageOptions?.some(option =>
    option.messageId === message.id && option.callbackData === callbackData))
  return matches.length === 1 ? matches[0]!.message : null
}

export function createAccountCardIntake(deps: {
  dir: string
  fs: { exists(path: string): boolean; readFile(path: string): string | null; writeFile(path: string, text: string, opts?: { mode?: number }): void; rename(from: string, to: string): void }
  now: () => number
  ownerId: string
  ownerChat: () => string | null
  agentName: () => string
  login: () => string | null
  claude: () => number | null
  session: () => { sessionId: string; sessionGeneration: string } | null
  post: (chat: string, text: string, button: { text: string; callbackData: string }) => Promise<number | null | 'rejected'>
  findCard: (chat: string, callbackData: string) => Promise<CardRow | null>
  readMessage: (chat: string, id: number) => Promise<CardRow | null>
  copy: (key: string, approval: { frame: string; validFrom: number }) => Promise<{ outcome: string }>
  /** 'rejected': the server refused it, for certain. */
  notify: (chat: string, text: string) => Promise<void | 'rejected'>
  log: (line: string) => void
}) {
  const path = join(deps.dir, 'account-card.json')
  let nextTry = 0
  let pollingKey = ''
  const save = (receipt: Receipt) => {
    const text = JSON.stringify(receipt)
    writeWhole(deps.fs, path, text, { mode: 0o600 })
    if (readRaw(deps.fs, path).raw !== text) throw new Error('account card receipt was not saved')
  }
  const readReceipt = (): { card: Receipt | null } | null => {
    const { raw, unreadable } = readRaw(deps.fs, path)
    if (unreadable) return null
    try {
      return { card: JSON.parse(raw ?? 'null') }
    } catch {
      deps.log('account screen: cannot verify card receipt')
      return null
    }
  }
  const agentLabel = () => {
    const name = deps.agentName()
    return name && !name.includes('@') ? name : 'Your agent'
  }
  /** The stop that cannot be offered now, since when, and when its notice may be tried (again). */
  let unoffered: { key: string; sinceMs: number; nextMs: number } | null = null
  /**
   * rvplug533 (finding 3): a stop that cannot stand behind a card is never kept from the owner. Once it has
   * stood for UNOFFERED_MS (a redraw or a screen read wrong is over by then: the watcher and this daemon both
   * look again every minute), the owner is told once where to finish. The receipt says so before the notice
   * goes out, so a daemon that restarts does not say it again; a later card for the same stop stays possible.
   */
  const tellManually = async (stop: { key: string }) => {
    const now = deps.now()
    if (unoffered?.key !== stop.key) unoffered = { key: stop.key, sinceMs: now, nextMs: now + UNOFFERED_MS }
    if (now < unoffered.nextMs) return
    const chat = deps.ownerChat()
    const receipt = readReceipt()
    if (!chat || !receipt) return
    const card = receipt.card?.key === stop.key ? receipt.card : null
    if (card && (card.told || card.manualNotice || (card.id !== 0 && card.settled))) return
    unoffered.nextMs = now + RETRY_MS
    const before: Receipt = card ?? { key: stop.key, id: 0, chat, digest: '', settled: false, rejected: true }
    save({ ...before, told: true })
    let sent: void | 'rejected' = undefined
    try {
      sent = await deps.notify(chat, `${agentLabel()} may be waiting on Claude's account screen. I could not verify that screen, so I cannot offer the choice here. Nothing was copied, and automatic typing is paused. Open the agent window to check the account and choose there.`)
    } catch (err) {
      if (neverConnected(err)) sent = 'rejected'
      else deps.log('account screen: window notice unconfirmed')
    }
    if (sent === 'rejected') save(before)
  }
  return {
    async tick() {
      const stop = readAccountStop(deps.fs, deps.dir)
      if (!stop || deps.claude() !== stop.claudePid) return
      const session = deps.session()
      const login = deps.login()
      const same = sameAccountSession(stop, session)
      // Whether this stop can stand behind a card: its login, conversation and screen are known and are the ones here.
      if (!same || !stop.frame || !Number.isFinite(stop.validFrom) || !login || loginToken(login) !== stop.login) {
        if (!stop.sessionId || !session || same) await tellManually(stop)
        return
      }
      if (stop.actionable) unoffered = null
      if (stop.key === pollingKey && deps.now() < nextTry) return
      const receipt = readReceipt()
      if (!receipt) return
      let { card } = receipt
      if (stop.actionable !== true && (card?.key !== stop.key || card.rejected === true)) {
        await tellManually(stop)
        return
      }
      pollingKey = stop.key
      // Older installations marked acknowledgements without an id settled.
      // They have never read an answer and can still reconcile the original.
      if (card?.key === stop.key && card.id !== 0 && card.settled) return
      const chat = deps.ownerChat()
      if (!chat) return
      // login: is reserved for daemon buttons. A generic tap event never reaches the session. A card that
      // 0.92.76 posted again for the same stop kept its own (":<serial>"): its tap is read by that callback.
      const serial = card?.key === stop.key && Number.isSafeInteger(card.serial) && card.serial! > 0 ? card.serial! : 0
      const callbackData = serial ? `login:copy:${stop.key}:${serial}` : `login:copy:${stop.key}`
      // An expired card is settled, so it never comes here: a stop's card is posted once, and again only
      // when the server refused it (as it was). A receipt that 0.92.76 left expired and unsettled, waiting
      // for a fresh card, is read again below and retired with the window instructions.
      if (card?.key !== stop.key || card.rejected === true) {
        const text = accountScreenText(agentLabel())
        nextTry = deps.now() + RETRY_MS
        // Persist intent before handing anything to the network. An id of zero and
        // no acknowledgement means reconcile, even after a crash or a lost reply.
        const pending: Receipt = { key: stop.key, id: 0, chat, digest: sha256Hex(text), settled: false, attemptedAt: deps.now(), ...(serial ? { serial } : {}), ...(card?.key === stop.key && card.told ? { told: true } : {}) }
        save(pending)
        let id
        try {
          id = await deps.post(chat, text, { text: 'Copy and continue', callbackData })
        } catch (err) {
          if (neverConnected(err)) save({ ...pending, rejected: true })
          else deps.log('account screen: owner card delivery unconfirmed')
          return
        }
        if (id === 'rejected') {
          save({ ...pending, rejected: true })
          return
        }
        try {
          if (id && Number.isSafeInteger(id) && id > 0) save({ ...pending, id })
          nextTry = 0
        } catch {
          // The original intent survives even if saving the response failed.
          deps.log('account screen: owner card delivery unconfirmed')
        }
        return
      }
      if (card.chat !== chat || !Number.isSafeInteger(card.id) || card.id < 0) return
      nextTry = deps.now() + POLL_MS
      if (card.id === 0) {
        const found = await deps.findCard(chat, callbackData).catch(() => null)
        if (!found || !Number.isSafeInteger(found.id) || found.id <= 0 || String(found.chatId) !== chat ||
            found.sender !== 'assistant' || !found.text || sha256Hex(found.text) !== card.digest) {
          // Keep looking even after giving the owner a way out. An uncertain
          // delivery never permits another card or a key.
          if (!card.manualNotice && deps.now() - (card.attemptedAt ?? 0) >= RETRY_MS &&
              deps.ownerChat() === chat && deps.claude() === stop.claudePid && deps.login() === login &&
              sameAccountSession(stop, deps.session()) && readAccountStop(deps.fs, deps.dir)?.key === stop.key) {
            nextTry = deps.now() + RETRY_MS
            if (await deps.notify(chat, 'I could not verify delivery of the account choice. Open the agent window to check the account and choose there.') === 'rejected') return
            save({ ...card, manualNotice: true })
          }
          return
        }
        card = { ...card, id: found.id, settled: false }
        save(card)
      }
      const row = await deps.readMessage(chat, card.id)
      if (!row?.answeredAt || row.id !== card.id || String(row.chatId) !== chat || row.sender !== 'assistant') return
      const payload = row.answerPayload
      const age = deps.now() - Date.parse(row.answeredAt)
      if (!payload || !isHumanClick(row) || !deps.ownerId || readTapperUserId(payload) !== deps.ownerId ||
          (payload.callbackData ?? payload.callback_data) !== callbackData ||
          (payload.callback_data != null && payload.callback_data !== callbackData) ||
          payload.skipped || payload.customText || payload.custom_text || payload.freeText || payload.free_text ||
          !row.text || sha256Hex(row.text) !== card.digest || !Number.isFinite(age) || age < 0) return
      // The owner's own tap on this very card, too old to act on now, or made before the screen it would
      // act on stood: it never authorizes a key. One card per stop: say so once, with the window
      // instructions, and retire the card (settled, so no tick reads or posts for this stop again).
      if (age > TAP_MAX_AGE_MS || Date.parse(row.answeredAt) < stop.validFrom) {
        save({ ...card, settled: true, expired: true })
        nextTry = 0
        try {
          await deps.notify(chat, TAP_EXPIRED_RETIRED)
        } catch {
          deps.log('account screen: expired tap notice unconfirmed')
        }
        return
      }
      // A login, session, owner chat or lock can change while the request is in flight.
      const current = readAccountStop(deps.fs, deps.dir)
      if (deps.ownerChat() !== chat || deps.claude() !== stop.claudePid || deps.login() !== login ||
          current?.key !== stop.key || current.login !== stop.login || current.claudePid !== stop.claudePid ||
          !sameAccountSession(stop, deps.session()) || !sameAccountSession(stop, current) ||
          current.source !== stop.source || current.frame !== stop.frame || current.validFrom !== stop.validFrom ||
          Date.parse(row.answeredAt) < current.validFrom) return
      save({ ...card, settled: true })
      try {
        if (current.actionable === true && ['answered', 'recovered'].includes((await deps.copy(stop.key, { frame: stop.frame, validFrom: stop.validFrom })).outcome)) return
      } catch {
        deps.log('account screen: copy attempt failed')
      }
      if (deps.ownerChat() === chat) {
        await deps.notify(chat, 'I could not confirm that the conversation resumed. Open the agent window to check the account and finish there.')
      }
    },
  }
}
