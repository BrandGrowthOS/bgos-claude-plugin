/**
 * The daemon's half of "tell the owner" after an account switch (lib/account-refusal.mjs). The
 * launcher (bin/hoai-core.mjs) drops ~/.bgos-agent/<id>/account-notice.json with tokens and a time
 * only; the daemon of the new session posts the fixed words into the owner's chat, once. The same
 * intake as the limit notice: see lib/limit-notice.ts for the ticks.
 */
import { accountNoticeText, parseAccountNotice } from './account-refusal.mjs'
import type { ChatOwnership } from './chat-ownership.js'
import { type LimitNoticeTick, type NoticeIntakeDeps, createNoticeIntake } from './limit-notice.js'

export { ACCOUNT_NOTICE_FILE_NAME } from './account-refusal.mjs'

/**
 * The owner's own main chat, by the rule of the launcher's half (ownerMainChat): a chat known to be
 * the owner's, or the only main chat there is when nobody says it is somebody else's. Two main chats
 * and nobody named is no answer: deafNoticeChat takes the first, which can be another person's. Null
 * keeps the notice for a later tick.
 */
export function accountNoticeChat({ mainChatIds, ownership }: { mainChatIds: readonly string[]; ownership: Pick<ChatOwnership, 'ownerChats' | 'isOthers'> }): string | null {
  const known = ownership.ownerChats().find((chatId) => mainChatIds.includes(chatId))
  if (known) return known
  const [only, ...more] = mainChatIds
  return only !== undefined && more.length === 0 && !ownership.isOthers(only) ? only : null
}

export function createAccountNoticeIntake(deps: NoticeIntakeDeps): { tick: () => Promise<LimitNoticeTick> } {
  return createNoticeIntake(deps, { name: 'account notice', parse: parseAccountNotice, text: accountNoticeText })
}
