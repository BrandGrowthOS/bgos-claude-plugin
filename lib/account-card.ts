/** One owner-only offer per observed account stop. A watcher file can trigger a card.
 * Only the answer on the original server row can authorize copying history. */
import { join } from 'node:path'
import { accountScreenText } from './agent-checkup.mjs'
import { readTapperUserId } from './inbound-channel.ts'
import { sha256Hex } from './limit-keys.mjs'
import { isHumanClick } from './skill-origins.ts'
import { ACCOUNT_STOP_FILE_NAME, loginToken, readAccountStop, sameAccountSession } from './watcher-account.mjs'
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
/** A stop that still stands this long after its card was used: the copy it asked for did not end it. A question that left the
 *  window is over by itself before that (lib/watcher-account.mjs GONE_MS). */
const OUTLIVED_MS = 6 * 60_000
/** The owner's main chat is another one for this long: it changed, and is not only away for a moment. */
const MOVED_MS = 60_000
/** How long a card whose question is over is still read for the owner's tap, and how many such cards. */
const OVER_MS = 24 * 60 * 60_000
const OVER_CARDS = 3
const LOOK_THERE = 'Open the agent window to check the account and choose there.'
/** Why a card cannot be used any more, in the owner's words. Each is said once (`owed`). */
const USED_UP = {
  foreign: `The account choice was answered by somebody else, or not with its button, so I cannot use it. Nothing was copied. ${LOOK_THERE}`,
  late: TAP_EXPIRED_RETIRED,
  failed: 'I could not confirm that the conversation resumed. Open the agent window to check the account and finish there.',
  moved: `The account choice stands in a chat that is no longer your main chat, so I cannot use it. Nothing was copied. ${LOOK_THERE}`,
  outlived: `Your choice was taken, and the agent may be still waiting on Claude's account screen. Its card cannot be used again. ${LOOK_THERE}`,
  over: 'The question behind that account choice is over: it was answered in the agent window, or Claude was started again. Nothing was copied by your tap.',
  undelivered: `I could not verify delivery of the account choice. ${LOOK_THERE}`,
}
type Why = keyof typeof USED_UP
type Posted = { key: string; chat: string; id: number; digest: string; serial?: number; attemptedAt?: number }
type Receipt = Posted & {
  settled: boolean
  rejected?: boolean; manualNotice?: boolean
  /** When this card was used up. Not on a receipt of an older version. */
  usedAt?: number
  /** Its copy went well, so nobody has been told anything: a stop that stands on is still to be told (OUTLIVED_MS). */
  outlives?: boolean
  /** What the owner has still to be told: taken off before it is sent, put back when it surely did not arrive. */
  owed?: Why[]
  /** Earlier cards nobody tapped while their question stood. */
  over?: Posted[]
  /** Only on a receipt of 0.92.76, which could post a stop's card again after an expired tap: that card's number, in its callback. */
  serial?: number
  /** The owner tapped this card too late and was told; the card is retired (settled). */
  expired?: boolean
  /** The owner was told to finish in the agent's window, because this stop could not be offered as a card. */
  told?: boolean
}

/**
 * What says that no connection came about: bun's own two codes (the daemon runs on bun), on the error itself and with no syscall, for
 * a refused connection as for a name nobody knows; and node's, on the error's cause.
 */
const NEVER_CONNECTED = new Set(['ConnectionRefused', 'FailedToOpenSocket', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'])

// Only a failed connection establishment proves the request never arrived.
// Resets, deadlines, invalid replies and empty history are all inconclusive.
export function neverConnected(error: unknown): boolean {
  const failure = (error instanceof Error && error.cause ? error.cause : error) as { code?: unknown } | null | undefined
  return typeof failure?.code === 'string' && NEVER_CONNECTED.has(failure.code)
}

type CardRow = {
  id: number
  chatId: number
  sender: string | null
  text: string | null
  answeredAt?: string | null
  answerPayload?: { callbackData?: string; callback_data?: string; customText?: string; custom_text?: string; freeText?: string; free_text?: string; skipped?: boolean } | null
  /** The server's own time when it gave this row, to the second (its Date header). */
  readAt?: number
}

const callbackOf = (card: { key: string; serial?: number }, serial = card.serial) => (serial ? `login:copy:${card.key}:${serial}` : `login:copy:${card.key}`)

/** Is this answered row the owner's own tap on the one button of this very card? */
function ownersTap(row: CardRow, card: Posted, callbackData: string, ownerId: string): boolean {
  const payload = row.answerPayload
  return !!payload && isHumanClick(row) && !!ownerId && readTapperUserId(payload) === ownerId &&
    (payload.callbackData ?? payload.callback_data) === callbackData &&
    (payload.callback_data == null || payload.callback_data === callbackData) &&
    !payload.skipped && !payload.customText && !payload.custom_text && !payload.freeText && !payload.free_text &&
    !!row.text && sha256Hex(row.text) === card.digest
}

/**
 * How old a tap is, and the earliest moment it can have been made by this computer's clock. The server wrote when it was tapped
 * and when it was read, so a clock that is off here changes neither; what the request itself took counts against the tap. Without
 * the server's time only this computer's clock is left.
 */
function tapTimes(row: CardRow, asked: number, now: number): { inTime: boolean; madeAt: number } {
  const answered = Date.parse(row.answeredAt ?? '')
  const known = Number.isFinite(row.readAt)
  // The Date header is cut to the second: the latest it can have been.
  const serverNow = known ? row.readAt! + 1000 : asked
  const age = serverNow + Math.max(0, now - asked) - answered
  // Two servers may write the two times: a tap a few seconds "ahead" is a fresh one. By this computer's clock it is no proof.
  return { inTime: age >= (known ? -5_000 : 0) && age <= TAP_MAX_AGE_MS, madeAt: asked - (serverNow - answered) }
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
  /** Reads something of this chat from the server, and throws when it gives no good answer. */
  reach: (chat: string) => Promise<void>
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
  /**
   * Does the server answer for this chat now? Asked before every card and every notice, for a request that fails while the server is
   * away may have arrived all the same (a proxy's 503, a deadline), and is then never sent again. So nothing is sent until a read went
   * well. The owner's main chat may have changed meanwhile: then it is not the one to send to.
   */
  const answers = async (chat: string) => {
    try {
      await deps.reach(chat)
    } catch {
      return false
    }
    return deps.ownerChat() === chat
  }
  /** Is this still the stop that stands, in the same conversation, claude, login and main chat? */
  const unchanged = (stop: NonNullable<ReturnType<typeof readAccountStop>>, chat: string, login: string) =>
    deps.ownerChat() === chat && deps.claude() === stop.claudePid && deps.login() === login &&
    sameAccountSession(stop, deps.session()) && readAccountStop(deps.fs, deps.dir)?.key === stop.key
  /**
   * The one way out for a card that cannot be used any more: it is over from here on, whatever its row says later, and the owner
   * is owed one notice. Both are on disk before anything is sent.
   */
  const useUp = async (card: Receipt, why: Why) => {
    save({ ...card, settled: true, usedAt: card.usedAt ?? deps.now(), owed: [...(card.owed ?? []), why] })
    nextOwed = 0
    await tellOwed()
  }
  let nextOwed = 0
  /**
   * Sends what the owner is owed, to their main chat of now, one a time, once the server answers. It is taken off the list first and put
   * back only when it surely never arrived (refused, or no connection): so it is tried until the server took it, and never said twice.
   */
  const tellOwed = async () => {
    for (let card = readReceipt()?.card; card?.owed?.length && deps.now() >= nextOwed; card = readReceipt()?.card) {
      const chat = deps.ownerChat()
      if (!chat) return
      if (!(await answers(chat))) {
        nextOwed = deps.now() + RETRY_MS
        return
      }
      const [why, ...rest] = card.owed
      save({ ...card, owed: rest })
      let sent: void | 'rejected' = undefined
      try {
        if (USED_UP[why!]) sent = await deps.notify(chat, USED_UP[why!])
      } catch (err) {
        if (neverConnected(err)) sent = 'rejected'
        else deps.log(`account screen: notice unconfirmed (${why})`)
      }
      if (sent === 'rejected') {
        nextOwed = deps.now() + RETRY_MS
        save(card)
      }
    }
  }
  /** What a new receipt takes along from the one it replaces. */
  const carried = (card: Receipt | null, key: string): Pick<Receipt, 'owed' | 'over'> => {
    const over = overCards(card, key).slice(-OVER_CARDS)
    return { ...(card?.owed?.length ? { owed: card.owed } : {}), ...(over.length ? { over } : {}) }
  }
  /** The cards nobody has used whose question no longer stands (`standing`: the key of the stop that does). */
  const overCards = (card: Receipt | null, standing: string | null): Posted[] => [
    ...(card?.over ?? []),
    ...(card && card.key !== standing && !card.settled && !card.rejected && card.id > 0
      ? [{ key: card.key, chat: card.chat, id: card.id, digest: card.digest, attemptedAt: card.attemptedAt, ...(card.serial ? { serial: card.serial } : {}) }] : []),
  ].filter(old => deps.now() - (old.attemptedAt ?? 0) < OVER_MS)
  let nextOver = 0
  /** The owner taps a card whose question is over: they get an answer, and nothing else happens. */
  const answerOver = async (standing: string | null) => {
    if (deps.now() < nextOver) return
    const cards = overCards(readReceipt()?.card ?? null, standing)
    if (!cards.length) return
    nextOver = deps.now() + RETRY_MS
    for (const old of cards) {
      let row: CardRow | null
      try {
        row = await deps.readMessage(old.chat, old.id)
      } catch {
        continue
      }
      if (!row?.answeredAt || row.id !== old.id || String(row.chatId) !== old.chat || row.sender !== 'assistant') continue
      const card = readReceipt()?.card
      if (!card) return
      const tapped = ownersTap(row, old, callbackOf(old), deps.ownerId)
      // Answered once is answered for good: it need not be read again, whoever it was.
      if (card.key === old.key) card.settled = true
      else card.over = card.over?.filter(({ key }) => key !== old.key)
      save(tapped ? { ...card, usedAt: card.usedAt ?? deps.now(), owed: [...(card.owed ?? []), 'over'] } : card)
    }
    await tellOwed()
  }
  /** Since when the owner's main chat is not the one a card stands in. */
  let moved: { key: string; sinceMs: number } | null = null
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
    if (!(await answers(chat))) return
    const stands = readAccountStop(deps.fs, deps.dir)
    if (stands?.key !== stop.key || stands.claudePid !== deps.claude()) return
    const before: Receipt = card ?? { key: stop.key, id: 0, chat, digest: '', settled: false, rejected: true, ...carried(receipt.card, stop.key) }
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
      await tellOwed()
      const stop = readAccountStop(deps.fs, deps.dir)
      const claude = deps.claude()
      // A stop nobody can read, or a claude nobody can name, says nothing of any card.
      if (claude === null || (!stop && deps.fs.exists(join(deps.dir, ACCOUNT_STOP_FILE_NAME)))) return
      await answerOver(stop?.claudePid === claude ? stop.key : null)
      if (!stop || claude !== stop.claudePid) return
      const used = readReceipt()?.card
      if (used?.key === stop.key && used.settled && used.usedAt) {
        // The copy went well by its own word, and the stop stands all the same: the owner hears of it, once.
        if (used.outlives && deps.now() - used.usedAt >= OUTLIVED_MS) await useUp({ ...used, outlives: false }, 'outlived')
        return
      }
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
      const callbackData = callbackOf(stop, serial)
      // An expired card is settled, so it never comes here: a stop's card is posted once, and again only
      // when the server refused it (as it was). A receipt that 0.92.76 left expired and unsettled, waiting
      // for a fresh card, is read again below and retired with the window instructions.
      if (card?.key !== stop.key || card.rejected === true) {
        const text = accountScreenText(agentLabel())
        nextTry = deps.now() + RETRY_MS
        if (!(await answers(chat)) || !unchanged(stop, chat, login) || readAccountStop(deps.fs, deps.dir)?.actionable !== true) return
        // Persist intent before handing anything to the network. An id of zero and
        // no acknowledgement means reconcile, even after a crash or a lost reply.
        const pending: Receipt = { key: stop.key, id: 0, chat, digest: sha256Hex(text), settled: false, attemptedAt: deps.now(), ...(serial ? { serial } : {}), ...(card?.key === stop.key && card.told ? { told: true } : {}), ...carried(card, stop.key) }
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
      if (card.chat !== chat) {
        if (moved?.key !== stop.key) moved = { key: stop.key, sinceMs: deps.now() }
        if (deps.now() - moved.sinceMs >= MOVED_MS) await useUp(card, 'moved')
        return
      }
      moved = null
      if (!Number.isSafeInteger(card.id) || card.id < 0) return
      nextTry = deps.now() + POLL_MS
      if (card.id === 0) {
        let found
        try {
          found = await deps.findCard(chat, callbackData)
        } catch {
          // A history nobody can read says nothing of the card.
          return
        }
        if (!found || !Number.isSafeInteger(found.id) || found.id <= 0 || String(found.chatId) !== chat ||
            found.sender !== 'assistant' || !found.text || sha256Hex(found.text) !== card.digest) {
          // Keep looking even after giving the owner a way out. An uncertain
          // delivery never permits another card or a key.
          if (!card.manualNotice && deps.now() - (card.attemptedAt ?? 0) >= RETRY_MS && unchanged(stop, chat, login)) {
            nextTry = deps.now() + RETRY_MS
            // The card may still turn up, so it is not used up.
            save({ ...card, manualNotice: true, owed: [...(card.owed ?? []), 'undelivered'] })
            await tellOwed()
          }
          return
        }
        card = { ...card, id: found.id, settled: false }
        save(card)
      }
      const asked = deps.now()
      const row = await deps.readMessage(chat, card.id)
      if (!row?.answeredAt || row.id !== card.id || String(row.chatId) !== chat || row.sender !== 'assistant') return
      // A row is answered once: by anything but the owner's own tap on its button, the card is used up.
      if (!ownersTap(row, card, callbackData, deps.ownerId)) {
        await useUp(card, 'foreign')
        return
      }
      // The owner's own tap on this very card, too old to act on now, or made before the screen it would
      // act on stood: it never authorizes a key.
      const tap = tapTimes(row, asked, deps.now())
      if (!tap.inTime || !(tap.madeAt >= stop.validFrom)) {
        await useUp({ ...card, expired: true }, 'late')
        return
      }
      // A login, session, owner chat or lock can change while the request is in flight.
      const current = readAccountStop(deps.fs, deps.dir)
      if (deps.ownerChat() !== chat || deps.claude() !== stop.claudePid || deps.login() !== login ||
          current?.key !== stop.key || current.login !== stop.login || current.claudePid !== stop.claudePid ||
          !sameAccountSession(stop, deps.session()) || !sameAccountSession(stop, current) ||
          current.source !== stop.source || current.frame !== stop.frame || current.validFrom !== stop.validFrom ||
          tap.madeAt < current.validFrom) return
      // Used from here on, and until the copy says it went well the owner is owed the notice that it did not: a daemon that ends
      // in the middle of it leaves that notice to the next one.
      card = { ...card, settled: true, usedAt: deps.now() }
      save({ ...card, owed: [...(card.owed ?? []), 'failed'] })
      try {
        if (current.actionable === true && ['answered', 'recovered'].includes((await deps.copy(stop.key, { frame: stop.frame, validFrom: stop.validFrom })).outcome)) {
          save({ ...card, outlives: true })
          return
        }
      } catch {
        deps.log('account screen: copy attempt failed')
      }
      nextOwed = 0
      await tellOwed()
    },
  }
}
