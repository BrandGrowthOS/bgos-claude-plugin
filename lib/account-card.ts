/** One owner-only offer per observed account stop. A watcher file can trigger a card.
 * Only the answer on the original server row can authorize copying history. */
import { join } from 'node:path'
import { accountScreenText } from './agent-checkup.mjs'
import { readTapperUserId } from './inbound-channel.ts'
import { sha256Hex } from './limit-keys.mjs'
import { isHumanClick } from './skill-origins.ts'
import { loginToken, readAccountStop } from './watcher-account.mjs'
import { readRaw, writeWhole } from './watcher-limit.mjs'

const RETRY_MS = 60_000
const POLL_MS = 10_000
const TAP_MAX_AGE_MS = 90_000
type Receipt = { key: string; chat: string; id: number; digest: string; settled: boolean }
type CardRow = {
  id: number
  chatId: number
  sender: string | null
  text: string | null
  answeredAt?: string | null
  answerPayload?: { callbackData?: string; callback_data?: string; customText?: string; custom_text?: string; skipped?: boolean } | null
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
  post: (chat: string, text: string, button: { text: string; callbackData: string }) => Promise<number | null>
  readMessage: (chat: string, id: number) => Promise<CardRow | null>
  copy: (key: string) => Promise<void>
  log: (line: string) => void
}) {
  const path = join(deps.dir, 'account-card.json')
  let card: Receipt | null = null
  let nextTry = 0
  const save = (receipt: Receipt) => {
    card = receipt
    writeWhole(deps.fs, path, JSON.stringify(receipt), { mode: 0o600 })
  }
  return {
    async tick() {
      if (deps.now() < nextTry) return
      const stop = readAccountStop(deps.fs, deps.dir)
      if (!stop || deps.claude() !== stop.claudePid) return
      if (!card) {
        const { raw, unreadable } = readRaw(deps.fs, path)
        if (unreadable) return
        try {
          card = JSON.parse(raw ?? 'null')
        } catch {
          deps.log('account screen: discarded an invalid card receipt')
        }
      }
      if (card?.key === stop.key && card.settled) return
      const chat = deps.ownerChat()
      if (!chat) return
      const login = deps.login()
      if (!login || loginToken(login) !== stop.login) return
      // login: is reserved for daemon buttons. A generic tap event never reaches the session.
      const callbackData = `login:copy:${stop.key}`
      if (card?.key !== stop.key) {
        const text = accountScreenText(deps.agentName() || 'Your agent', login)
        nextTry = deps.now() + RETRY_MS
        try {
          const id = await deps.post(chat, text, { text: 'Copy and continue', callbackData })
          // A successful POST with no usable id still sent a card. Never send a second
          // card or act on a tap we cannot bind to the first one.
          const messageId = id && Number.isSafeInteger(id) && id > 0 ? id : 0
          save({ key: stop.key, id: messageId, chat, digest: sha256Hex(text), settled: !messageId })
          nextTry = 0
        } catch {
          deps.log('account screen: could not post or save the owner card')
        }
        return
      }
      if (card.chat !== chat || !Number.isSafeInteger(card.id) || card.id <= 0) return
      nextTry = deps.now() + POLL_MS
      const row = await deps.readMessage(chat, card.id)
      if (!row?.answeredAt || row.id !== card.id || String(row.chatId) !== chat || row.sender !== 'assistant') return
      const payload = row.answerPayload
      const age = deps.now() - Date.parse(row.answeredAt)
      if (!payload || !isHumanClick(row) || !deps.ownerId || readTapperUserId(payload) !== deps.ownerId ||
          (payload.callbackData ?? payload.callback_data) !== callbackData ||
          (payload.callback_data != null && payload.callback_data !== callbackData) ||
          payload.skipped || payload.customText || payload.custom_text ||
          !row.text || sha256Hex(row.text) !== card.digest || !Number.isFinite(age) || age < 0 || age > TAP_MAX_AGE_MS) return
      // A login, session, owner chat or lock can change while the request is in flight.
      if (deps.ownerChat() !== chat || deps.claude() !== stop.claudePid || deps.login() !== login ||
          readAccountStop(deps.fs, deps.dir)?.key !== stop.key) return
      save({ ...card, settled: true })
      await deps.copy(stop.key)
    },
  }
}
