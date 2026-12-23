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
/** Fresh cards for one stop after taps that came too late; then the card is retired (round 5, S1). */
export const MAX_ACCOUNT_REPOSTS = 2
/** The owner's own tap on this card, too late to authorize a key: what they are told, and what follows. */
export const TAP_EXPIRED_REPOST = 'Your tap on the account choice came too late to use safely, so nothing was copied. I posted a fresh choice below: tap it to copy and continue.'
export const TAP_EXPIRED_RETIRED = 'Your tap on the account choice came too late to use safely, so nothing was copied. Open the agent window to check the account and choose there.'
type Receipt = {
  key: string; chat: string; id: number; digest: string; settled: boolean
  rejected?: boolean; attemptedAt?: number; manualNotice?: boolean
  /** Which card for this stop: 0 the first, then one more for each repost after an expired tap. */
  serial?: number
  /** The owner tapped this card too late and was told; the next tick posts a fresh one. */
  expired?: boolean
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
  notify: (chat: string, text: string) => Promise<void>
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
  return {
    async tick() {
      const stop = readAccountStop(deps.fs, deps.dir)
      if (!stop?.login || deps.claude() !== stop.claudePid || !sameAccountSession(stop, deps.session()) ||
          !stop.frame || !Number.isFinite(stop.validFrom)) return
      if (stop.key === pollingKey && deps.now() < nextTry) return
      pollingKey = stop.key
      const { raw, unreadable } = readRaw(deps.fs, path)
      if (unreadable) return
      let card: Receipt | null
      try {
        card = JSON.parse(raw ?? 'null')
      } catch {
        deps.log('account screen: cannot verify card receipt')
        return
      }
      // Older installations marked acknowledgements without an id settled.
      // They have never read an answer and can still reconcile the original.
      if (card?.key === stop.key && card.id !== 0 && card.settled) return
      const chat = deps.ownerChat()
      if (!chat) return
      const login = deps.login()
      if (!login || loginToken(login) !== stop.login) return
      // login: is reserved for daemon buttons. A generic tap event never reaches the session. A card
      // posted again for the same stop has its own (":<serial>"), so each row in history is found alone.
      const callbackOf = (serial: number) => (serial ? `login:copy:${stop.key}:${serial}` : `login:copy:${stop.key}`)
      const serial = card?.key === stop.key && Number.isSafeInteger(card.serial) && card.serial! > 0 ? card.serial! : 0
      const callbackData = callbackOf(serial)
      if (card?.key !== stop.key || card.rejected === true || card.expired === true) {
        if (stop.actionable !== true) return
        const name = deps.agentName()
        const text = accountScreenText(name && !name.includes('@') ? name : 'Your agent')
        nextTry = deps.now() + RETRY_MS
        // a fresh card after an expired tap; a card the server refused is posted again as it was
        const next = card?.key === stop.key && card.expired === true ? serial + 1 : serial
        // Persist intent before handing anything to the network. An id of zero and
        // no acknowledgement means reconcile, even after a crash or a lost reply.
        const pending: Receipt = { key: stop.key, id: 0, chat, digest: sha256Hex(text), settled: false, attemptedAt: deps.now(), ...(next ? { serial: next } : {}) }
        save(pending)
        let id
        try {
          id = await deps.post(chat, text, { text: 'Copy and continue', callbackData: callbackOf(next) })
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
            await deps.notify(chat, 'I could not verify delivery of the account choice. Open the agent window to check the account and choose there.')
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
      // act on stood: it never authorizes a key. Say so once, then post a fresh card (its own callback),
      // or retire this one when the screen cannot be answered or enough cards were posted.
      if (age > TAP_MAX_AGE_MS || Date.parse(row.answeredAt) < stop.validFrom) {
        const again = stop.actionable === true && serial < MAX_ACCOUNT_REPOSTS
        save(again ? { ...card, expired: true } : { ...card, settled: true, expired: true })
        nextTry = 0
        try {
          await deps.notify(chat, again ? TAP_EXPIRED_REPOST : TAP_EXPIRED_RETIRED)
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
