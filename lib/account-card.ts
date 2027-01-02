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
/** `window`: this stop cannot be offered as a card, so the owner is told to finish in the agent's window (its words name the agent). */
type Why = keyof typeof USED_UP | 'window'
/** What the owner is still told once the question itself is over: how their own tap ended. Everything else would send them to a
 *  question that is not there any more. */
const ONCE_OVER: Partial<Record<Why, Why>> = { failed: 'failed', late: 'over', over: 'over' }
/** How often, a minute apart, a chat that is not the owner's main chat any more may refuse to be read, before its notice is said in the one that is. */
const LOST_CHAT_LOOKS = 3
type Posted = { key: string; chat: string; id: number; digest: string; serial?: number; attemptedAt?: number }
type Receipt = Posted & {
  settled: boolean
  rejected?: boolean; manualNotice?: boolean
  /** When this card was used up. Not on a receipt of an older version. */
  usedAt?: number
  /** Its copy went well, so nobody has been told anything: a stop that stands on is still to be told (OUTLIVED_MS). */
  outlives?: boolean
  /** What the owner has still to be told, the first one first: taken off once the server took it, or once it was found in the chat. */
  owed?: Why[]
  /** The first of `owed` was sent, and nobody knows yet whether it arrived: its chat, its words, the newest message there before it,
   *  when it was sent, and how often that chat could not be read since. */
  doubt?: { chat: string; text: string; after: number; atMs: number; misses?: number }
  /** Earlier cards nobody tapped while their question stood. */
  over?: Posted[]
  /** Only on a receipt of 0.92.76, which could post a stop's card again after an expired tap: that card's number, in its callback. */
  serial?: number
  /** The owner tapped this card too late and was told; the card is retired (settled). */
  expired?: boolean
  /** The owner was told, or is owed it (`window`), to finish in the agent's window, because this stop could not be offered as a card. */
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

/**
 * Is a notice with these words among the agent's messages after the one numbered `after`? The server gives the newest rows of what is
 * asked for, so the chat is read page by page, down to there. Throws when it cannot be read that far: then nobody knows.
 */
export async function noticeArrived(
  text: string,
  after: number,
  page: (beforeId: number | null) => Promise<{ rows: Pick<CardRow, 'id' | 'sender' | 'text'>[]; mayHaveOlder: boolean }>,
): Promise<boolean> {
  for (let before: number | null = null; ;) {
    const { rows, mayHaveOlder } = await page(before)
    const since = rows.filter(({ id }) => id > after && (before === null || id < before))
    if (since.some((row) => row.sender === 'assistant' && row.text?.trim() === text.trim())) return true
    if (!mayHaveOlder || rows.some(({ id }) => id <= after)) return false
    if (!since.length) throw new Error('the chat could not be read down to the notice')
    before = Math.min(...since.map(({ id }) => id))
  }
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
  /** The number of this chat's newest message, read from the server (0: it has none). Throws when it gives no good answer. */
  reach: (chat: string) => Promise<number>
  /** Did a notice with these words arrive in this chat after that message (noticeArrived)? Throws when its history cannot be read. */
  said: (chat: string, text: string, after: number) => Promise<boolean>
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
   * Does the server answer for this chat now, and what is the newest message there? Asked before every card and every notice, for a
   * request that fails while the server is away may have arrived all the same (a proxy's 503, a deadline). So nothing is sent until a
   * read went well. Null: it does not answer, or the owner's main chat changed meanwhile and this is not the one to send to.
   */
  const answers = async (chat: string): Promise<number | null> => {
    try {
      const newest = await deps.reach(chat)
      return deps.ownerChat() === chat ? newest : null
    } catch {
      return null
    }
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
  /** Is this card used, or was the owner told that it may not have arrived? Then they know that they have to look in the window. */
  const heardOf = (card: Receipt) => !!card.manualNotice || (card.id !== 0 && card.settled)
  /** Can this stop stand behind a card: are its login, conversation and screen known, and the ones here? */
  const isHere = (stop: NonNullable<ReturnType<typeof readAccountStop>>, login = deps.login()) =>
    sameAccountSession(stop, deps.session()) && !!stop.frame && Number.isFinite(stop.validFrom) && !!login && loginToken(login) === stop.login
  /** Is this stop surely of another conversation than the one here? Then it is not this one's to speak of. */
  const isElsewhere = (stop: NonNullable<ReturnType<typeof readAccountStop>>) => {
    const session = deps.session()
    return !!stop.sessionId && !!session && !sameAccountSession(stop, session)
  }
  /** Can no card be offered for this stop, and does none stand that the owner could use? */
  const needsWindow = (stop: NonNullable<ReturnType<typeof readAccountStop>>, card: Receipt) => {
    if (stop.claudePid !== deps.claude() || heardOf(card)) return false
    return isHere(stop) ? stop.actionable !== true && card.rejected === true : !isElsewhere(stop)
  }
  /** The words of the first notice this card owes, as things are now. Null: there is nothing left to say. */
  const dueWords = (card: Receipt): string | null => {
    const stop = readAccountStop(deps.fs, deps.dir)
    const claude = deps.claude()
    // A stop nobody can read, or a claude nobody can name, ends no question.
    const over = stop ? stop.key !== card.key || (claude !== null && stop.claudePid !== claude) : !deps.fs.exists(join(deps.dir, ACCOUNT_STOP_FILE_NAME))
    const why = over ? ONCE_OVER[card.owed![0]!] : card.owed![0]
    if (!why || (why === 'undelivered' && (card.id !== 0 || card.settled))) return null
    if (why !== 'window') return USED_UP[why] ?? null
    return stop && needsWindow(stop, card)
      ? `${agentLabel()} may be waiting on Claude's account screen. I could not verify that screen, so I cannot offer the choice here. Nothing was copied, and automatic typing is paused. Open the agent window to check the account and choose there.`
      : null
  }
  let nextOwed = 0
  const owedLater = () => { nextOwed = deps.now() + RETRY_MS }
  /**
   * Sends what the owner is owed, to their main chat of now, one a time, once the server answers, until it is surely said, and never
   * twice. Before it goes out the receipt says that it may have arrived (`doubt`). A server that took it ends that, and so does one
   * that surely did not (refused, or no connection): that one is tried again. After anything else (a 503, a deadline, a cut line, a
   * daemon that ended) the chat itself is asked, a minute later: a notice that stands there is done, and one that does not is sent
   * again. As long as the chat cannot be read, nobody knows, and it is kept.
   */
  const tellOwed = async () => {
    for (let card = readReceipt()?.card; card?.owed?.length && deps.now() >= nextOwed; card = readReceipt()?.card) {
      const chat = deps.ownerChat()
      if (!chat) return
      const { doubt, ...known } = card
      const done: Receipt = { ...known, owed: card.owed.slice(1) }
      /** The newest message from before this notice was ever sent: a late one is found after it too. */
      let after: number | null = null
      if (doubt) {
        const waited = deps.now() - doubt.atMs
        // A clock that was set back: the minute is counted from now on.
        if (waited < 0) save({ ...card, doubt: { ...doubt, atMs: deps.now() } })
        if (waited < RETRY_MS) return
        let arrived: boolean | null = null
        try {
          arrived = await deps.said(doubt.chat, doubt.text, doubt.after)
        } catch {
          deps.log('account screen: cannot look for a notice in the chat')
        }
        if (arrived) {
          save(done)
          continue
        }
        if (arrived === false && doubt.chat === chat) after = doubt.after
        if (arrived === null) {
          const misses = (doubt.misses ?? 0) + 1
          // The main chat is another one now, and it can be read: the old one will not come back for this notice.
          const moved = doubt.chat !== chat && (await answers(chat)) !== null
          if (!moved || misses < LOST_CHAT_LOOKS) {
            if (moved) save({ ...card, doubt: { ...doubt, misses } })
            owedLater()
            return
          }
        }
      }
      after ??= await answers(chat)
      if (after === null || deps.ownerChat() !== chat) {
        owedLater()
        return
      }
      const text = dueWords(card)
      if (text === null) {
        const [why] = card.owed
        save({ ...done, ...(why === 'window' ? { told: false } : why === 'undelivered' ? { manualNotice: false } : {}) })
        continue
      }
      const sending = (): Receipt => ({ ...card!, doubt: { chat, text, after: after!, atMs: deps.now() } })
      save(sending())
      let sent: void | 'rejected' = undefined
      try {
        sent = await deps.notify(chat, text)
      } catch (err) {
        if (!neverConnected(err)) {
          deps.log(`account screen: notice unconfirmed (${card.owed[0]})`)
          save(sending())
          return
        }
        sent = 'rejected'
      }
      if (sent === 'rejected') {
        owedLater()
        save(card)
        return
      }
      save(done)
    }
  }
  /** What a new receipt takes along from the one it replaces. Of a question that is over, only what is still said then. */
  const carried = (card: Receipt | null, key: string): Pick<Receipt, 'owed' | 'doubt' | 'over'> => {
    const over = overCards(card, key).slice(-OVER_CARDS)
    const still = (why: Why) => (card?.key === key ? why : ONCE_OVER[why])
    const owed = (card?.owed ?? []).flatMap((why) => still(why) ?? [])
    return {
      ...(owed.length ? { owed } : {}),
      ...(card?.doubt && card.owed?.length && still(card.owed[0]!) ? { doubt: card.doubt } : {}),
      ...(over.length ? { over } : {}),
    }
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
   * look again every minute), the owner is owed one notice where to finish (`window`), and the receipt says so before it goes out.
   * It is not said if the card can be offered after all by then (dueWords); a later card for the same stop stays possible.
   */
  const tellManually = async (stop: { key: string }) => {
    const now = deps.now()
    if (unoffered?.key !== stop.key) unoffered = { key: stop.key, sinceMs: now, nextMs: now + UNOFFERED_MS }
    if (now < unoffered.nextMs) return
    const chat = deps.ownerChat()
    const receipt = readReceipt()
    if (!chat || !receipt) return
    const card = receipt.card?.key === stop.key ? receipt.card : null
    if (card && (card.told || heardOf(card))) return
    unoffered.nextMs = now + RETRY_MS
    const before: Receipt = card ?? { key: stop.key, id: 0, chat, digest: '', settled: false, rejected: true, ...carried(receipt.card, stop.key) }
    save({ ...before, told: true, owed: [...(before.owed ?? []), 'window'] })
    nextOwed = 0
    await tellOwed()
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
      const login = deps.login()
      if (!login || !stop.frame || !isHere(stop, login)) {
        if (!isElsewhere(stop)) await tellManually(stop)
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
        if ((await answers(chat)) === null || !unchanged(stop, chat, login) || readAccountStop(deps.fs, deps.dir)?.actionable !== true) return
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
