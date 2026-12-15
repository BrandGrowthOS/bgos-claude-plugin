/**
 * The daemon's half of "tell the owner" after an account switch (lib/account-refusal.mjs). The
 * launcher (bin/hoai-core.mjs) drops ~/.bgos-agent/<id>/account-notice.json with tokens and a time
 * only; the daemon of the new session posts the fixed words into the owner's chat, once. The same
 * intake as the limit notice: see lib/limit-notice.ts for the ticks.
 */
import { accountNoticeText, parseAccountNotice } from './account-refusal.mjs'
import { type LimitNoticeTick, type NoticeIntakeDeps, createNoticeIntake } from './limit-notice.js'

export { ACCOUNT_NOTICE_FILE_NAME } from './account-refusal.mjs'

export function createAccountNoticeIntake(deps: NoticeIntakeDeps): { tick: () => Promise<LimitNoticeTick> } {
  return createNoticeIntake(deps, { name: 'account notice', parse: parseAccountNotice, text: accountNoticeText })
}
