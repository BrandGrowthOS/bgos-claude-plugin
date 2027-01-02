/**
 * limit-screen: the PURE rules for freeing an agent stuck on Claude Code's usage limit screen
 * (Kc 2026-11-01, chat 4465 msg 180081; docs/notes/feat/watcher-frees-limit-stuck.md).
 *
 * When a claude.ai usage limit rejects a turn, Claude Code 2.1.316 writes a synthetic `rate_limit`
 * record into the transcript and opens its rate limit options dialog: a modal picker titled
 * "What do you want to do?". While it is open every queued message waits, and typed text goes to the
 * picker (so /login cannot be typed). ONE Enter on its default, "Stop and wait for limit to reset",
 * closes it and the queue drains. Behind a CLI flag the order flips and the first choice buys usage
 * credits, so the key is never blind: it is derived from the screen, as lib/gate-block.tcl does.
 *
 *   readLimitScreen(text)         is this screen the limit picker with the pointer on the safe choice?
 *   usageBackFrom(...)            is usage available again, by proof (the reset passed, or the signed
 *                                 in Claude account is another one than at the limit)?
 *   decideLimitFree(...)          the gates in order: limit, usage back, one Enter per hour, a key
 *                                 path, a screen that was read and is safe.
 *   parseLimitNotice(raw)         the watcher's note to the daemon: tokens and times only.
 *   limitNoticeText(notice)       the owner's words, from fixed templates.
 *
 * Nothing here touches a file, a process, a clock or the network: every input is a value, so every
 * rule is a row in test/limit-screen.test.ts. Plain JavaScript, node >= 18, no imports.
 */

/** Never more than one Enter per agent per hour. */
export const LIMIT_ENTER_MIN_INTERVAL_MS = 60 * 60_000
/** The reset time counts as passed a minute after it (clock skew between this computer and Claude's). */
export const RESET_GRACE_MS = 60_000

/** "You've hit your weekly limit", "You've hit your session limit", "You've reached your Fable limit." */
const LIMIT_LINE_RE = /You(?:'|’)ve (?:hit|reached) your\b.*\blimit\b/
const TITLE_RE = /What do you want to do\?/
/** Either case: Claude Code 2.1.341 paints "enter to confirm · esc to cancel". */
const FOOTER_RE = /\b[Ee]nter to confirm\b/
/** The one choice an Enter may land on: it closes the picker and spends nothing. */
const SAFE_CHOICE_RE = /\bStop and wait for limit to reset\b/
/** A numbered choice row that carries the pointer: the figures pointer, or ">" where the console has no glyph for it. */
const POINTED_ROW_RE = /^[\s│|]*(?:❯|>)\s+\d+\.\s/
/** Only the closing frame, an empty message box and known status rows may follow the picker: anything else is a newer screen. */
const PICKER_TAIL_RE = /^(?:[╭╰]?[─━]{4,}[╮╯]?|│?\s*[❯>]\s*│?|\? for shortcuts|[⏵▶ ]*(?:bypass permissions|accept edits) on(?: \(shift\+tab to cycle\))?)?$/
/** The one row an Enter may land on, from its pointer to the end of its words. */
const SAFE_ROW_RE = /(?:❯|>)\s+\d+\.\s.*?\bStop and wait for limit to reset\b/
/** That row as this screen shows it, or null: not there, or there twice (a quote of it in the chat), and nobody can tell them apart. */
export function safeRowOf(text) {
  const found = String(text).split(/\r?\n/).flatMap((row) => SAFE_ROW_RE.exec(row)?.[0] ?? [])
  return found.length === 1 ? found[0] : null
}
/** What means more than itself in a pattern of tmux or in one of its formats stands as "any one character". */
const asPattern = (text) => text.replace(/[*?[\]\\#{},:;]/g, '?')
/** On which row of this screen, from 1, does tmux find that pattern (`#{C:}`)? The first one from the top that has it; 0: none. */
function rowOfPattern(rows, pattern) {
  const found = new RegExp(pattern.replace(/[.+^$()|\\]/g, '\\$&').replaceAll('?', '.').replaceAll('[!', '[^'), 'u')
  return rows.findIndex((row) => found.test(row)) + 1
}
/**
 * What must still be so on the pane in the very moment the key goes out (lib/limit-keys.mjs tmuxEnterArgs), as patterns, each with the row
 * tmux finds it on now: every row of the dialog, from its limit line to its footer, right where it is, so the approved one too, with the
 * pointer; and a pointer on another choice only where the chat above shows one now. Words of that row somewhere else, a quote of it
 * in the chat, are no such row. Null: this is not the screen to press (readLimitScreen), or its approved row is there twice.
 * @param {unknown} text @returns {{ pattern: string, row: number }[] | null}
 */
export function approvedMarks(text) {
  const approved = readLimitScreen(text).ok ? safeRowOf(text) : null
  if (approved === null) return null
  const rows = String(text).split(/\r?\n/).map((row) => row.replace(/\s+$/, ''))
  const from = rows.findLastIndex((row) => LIMIT_LINE_RE.test(row))
  const dialog = rows.slice(from, rows.findIndex((row, i) => i > from && FOOTER_RE.test(row)) + 1).filter((row) => !EMPTY_ROW_RE.test(row))
  const [, pointer, number, gap, first] = /^(\S\s+)(\d+)(\.\s+)(\S)/.exec(approved)
  const others = dialog.flatMap((row) => (POINTED_ROW_RE.test(row) ? [] : (/^[\s│|]*(\d+\.\s.*)$/.exec(row)?.[1] ?? [])))
  const patterns = [
    ...dialog.map(asPattern),
    ...others.map((choice) => asPattern(`${pointer}${choice}`)),
    // A dialog this one knows nothing of, under it: another number, or other words after the same one.
    `${pointer}[!${number[0]}]. `,
    ...(/[A-Za-z0-9]/.test(first) ? [`${pointer}${number}${gap}[!${first}]`] : []),
  ]
  return patterns.map((pattern) => ({ pattern, row: rowOfPattern(rows, pattern) }))
}
/**
 * The same for the account question and its confirmation (lib/account-keys.mjs tmuxAccountScreen): every row from the heading `head`
 * (counted from 0) down to the last one. A login in a row stands as that many "any one character": none reaches a command line, which
 * everybody on the computer can read. So the one step does not see a login that changed, in the few hundredths of a second since the
 * last read, to another one as long. Such an Enter on Copy only opens the confirmation, which is read anew: when that names another
 * login than the owner was asked about, no key follows (lib/account-screen.mjs accountChoice, other_login) and nothing is shared.
 * Before the Enter on Continue only that read and this computer's own login are compared (`still`, right before tmux is asked).
 * @param {string} text @param {number} head @returns {{ pattern: string, row: number }[] | null}
 */
export function marksFrom(text, head) {
  const rows = String(text).split(/\r?\n/).map((row) => row.replace(/\s+$/, ''))
  if (head < 0 || head >= rows.length) return null
  const patterns = rows.slice(head).filter((row) => row.trim()).map((row) => asPattern(row.replace(/\S*@\S*/g, (login) => '?'.repeat(login.length))))
  return patterns.map((pattern) => ({ pattern, row: rowOfPattern(rows, pattern) }))
}
/** What a row reads as that the Windows console did not hand over (bin/win32-limit-screen.ps1 Snapshot). */
const UNREAD_ROW = '\ufffd'
/**
 * In a full chat the picker opens right under the limit line (the line, a blank row, the top border, the
 * title). In a short one Claude Code paints it at the FOOT of the pane: recorded on 2.1.357, 36 rows under
 * the line in an agent's 200 by 50 pane. So a title further down than this still belongs to the line when
 * every row between them is empty or only drawn; any words there, or a row nobody read, and it is refused.
 */
export const LIMIT_TO_TITLE_MAX_ROWS = 6
/** An empty row, or one that is only a drawn border. */
const EMPTY_ROW_RE = /^[\s\u2500-\u257f\u2580-\u259f|]*$/
/** The rest of a limit line a narrow pane wrapped: indented words right under it ("     Dec 27 at 10:06am (UTC)"). */
const WRAPPED_ROW_RE = /^\s{4,}[A-Za-z0-9(]/

/** Does nothing but empty rows lie between the newest limit line (with its wrapped rest) and the title? */
function onlyEmptyBetween(rows, limitRow, titleRow) {
  let from = limitRow + 1
  while (from < titleRow && from <= limitRow + 2 && WRAPPED_ROW_RE.test(rows[from]) && !POINTED_ROW_RE.test(rows[from])) from += 1
  return rows.slice(from, titleRow).every((row) => EMPTY_ROW_RE.test(row))
}

/**
 * Read a screen (tmux capture-pane, or the Windows console's visible rows). It is the screen to press
 * ONLY when it shows, top to bottom: the NEWEST limit line, the dialog title at most a few rows under
 * it or with only empty rows between them, the safe choice carrying the ONLY pointer inside the dialog,
 * the "Enter to confirm" footer, and nothing after that footer but the message box and its status row, no second title or footer anywhere on the screen, and no row nobody read between the limit
 * line and the footer. A dialog quoted above the newest limit line, one far under it with words between, a
 * second one below it, or two on one screen is never the picker. Nor is a dialog that is not whole (wholeDialog).
 * @param {unknown} text
 * @returns {{ ok: boolean, reason: string, limitLine: string | null }}
 */
export function readLimitScreen(text) {
  if (typeof text !== 'string' || !text.trim()) return seen(false, 'empty', null)
  const rows = text.split(/\r?\n/).map((row) => row.replace(/\s+$/, ''))
  let lastLimit = -1
  for (let i = rows.length - 1; i >= 0; i--) {
    if (LIMIT_LINE_RE.test(rows[i])) {
      lastLimit = i
      break
    }
  }
  if (lastLimit < 0) return seen(false, 'no_limit_line', null)
  const limitLine = rows[lastLimit].trim()
  // The picker the newest limit opened: its title comes after that line, and close to it.
  const title = rows.findIndex((row, i) => i > lastLimit && TITLE_RE.test(row))
  if (title < 0) return seen(false, 'no_picker', limitLine)
  if (title - lastLimit > LIMIT_TO_TITLE_MAX_ROWS && !onlyEmptyBetween(rows, lastLimit, title)) return seen(false, 'limit_line_far', limitLine)
  const footer = rows.findIndex((row, i) => i > title && FOOTER_RE.test(row))
  if (footer < 0) return seen(false, 'no_footer', limitLine)
  const below = rows.slice(footer + 1)
  if (below.some((row) => !PICKER_TAIL_RE.test(row.trim()))) return seen(false, 'below_footer', limitLine)
  // One dialog on the screen, or none is pressed: with a second title, footer or pointed safe row anywhere, the newest
  // copy (text painted under an open dialog, or a quote) may hide the real picker and its pointer.
  if ([TITLE_RE, FOOTER_RE, SAFE_ROW_RE].some((re) => rows.filter((row) => re.test(row)).length > 1)) return seen(false, 'two_dialogs', limitLine)
  if (rows.slice(lastLimit, footer).includes(UNREAD_ROW)) return seen(false, 'row_unread', limitLine)
  const dialog = rows.slice(title + 1, footer)
  if (!dialog.some((row) => SAFE_CHOICE_RE.test(row))) return seen(false, 'no_safe_option', limitLine)
  const pointed = dialog.filter((row) => /^[\s│|]*[❯>]/.test(row))
  if (pointed.length !== 1 || !POINTED_ROW_RE.test(pointed[0])) return seen(false, 'selection_unreadable', limitLine)
  if (!SAFE_CHOICE_RE.test(pointed[0])) return seen(false, 'selection_elsewhere', limitLine)
  if (!wholeDialog(rows, lastLimit, title, footer)) return seen(false, 'two_dialogs', limitLine)
  return seen(true, 'limit_picker_on_safe_option', limitLine)
}

/** The rows the account question and the confirmation after it are made of (lib/account-screen.mjs), being drawn into the picker or left over it. */
const OTHER_QUESTION_RE = /^(?:\s*>|\s+❯)\s*(?:Exit Claude Code|Change login|Copy to|Continue|Go Back|Proceed)\b|^\s*(?:This session belongs to|Started as another account|Copy this session to)\b/
/** What Claude Code 2.1.354 leaves between the limit line and the dialog: the command that opened it. */
const OPENED_BY_RE = /^❯ \/rate-limit-options$/

/**
 * Is the dialog whole, and the only question here? Under the limit line: empty or drawn rows, the wrapped rest of that line, the
 * command that opened the dialog. In it: the title, an empty row, the choices numbered from 1 on (a narrow pane wraps one onto
 * indented rows), an empty row, the footer, and where a box opens it, the box closes it. One row more, or a row with other
 * words in it, is another screen being drawn over this one: the account question comes up in the same place.
 */
function wholeDialog(rows, limit, title, footer) {
  const between = rows.slice(limit + 1, title)
  if (!between.every((row, i) => EMPTY_ROW_RE.test(row) || OPENED_BY_RE.test(row.trim()) || (i < 2 && WRAPPED_ROW_RE.test(row)))) return false
  const boxTop = between.findLast((row) => row.trim())?.trim() ?? ''
  const boxed = /^╭─+╮$/.test(boxTop)
  if (boxed && rows[footer + 1]?.trim() !== `╰${boxTop.slice(1, -1)}╯`) return false
  const body = rows.slice(title, footer + 1).map((row) => (boxed ? row.trim().replace(/^│ ?|│$/g, '') : row).trimEnd())
  if (body[0].trim() !== 'What do you want to do?' || body[1] !== '' || body.at(-2) !== '' || !/^enter to confirm\b.*\besc to cancel$/i.test(body.at(-1).trim())) return false
  let number = 0
  let words = 0
  for (const row of body.slice(2, -2)) {
    const choice = /^(\s*(?:[❯>]\s+)?)(\d+)\.(\s+)\S/.exec(row)
    if (choice) {
      if (Number(choice[2]) !== ++number) return false
      words = choice[1].length
    } else if (number === 0 || !/^\s+[^\s❯>]/.test(row) || row.search(/\S/) <= words) return false
  }
  if (body.some((row) => row.includes(UNREAD_ROW))) return false
  return number > 0 && !rows.slice(0, limit).some((row) => row === UNREAD_ROW || OTHER_QUESTION_RE.test(row))
}

function seen(ok, reason, limitLine) {
  return { ok, reason, limitLine }
}

/**
 * Is usage available again? Only on proof:
 *   reset_passed   now is at least a minute past the reset time the CLI recorded with the limit;
 *   login_changed  the signed in Claude ACCOUNT now differs from the one signed in at the limit
 *                  (lib/claude-account-id.mjs tokens, read with `claude auth status --json`). The same
 *                  account again, a token refresh, a touched credential file or a second saved login
 *                  on the same account is no proof; nor is a status read that failed or timed out
 *                  (a null token): then only the reset time counts. Every platform, macOS included.
 *                  Not while loginProofSpent: Ares's ruling (option A, 2026-11-02), once a press on
 *                  this proof was followed by the limit again, only the reset time counts for that
 *                  agent until the reset passes.
 * @param {{ now: number, limit: { atMs: number, resetsAtMs: number | null } | null,
 *   accountAtLimit: string | null, accountNow: string | null, loginProofSpent?: boolean }} input
 * @returns {{ back: boolean, how: 'reset_passed' | 'login_changed' | null }}
 */
export function usageBackFrom({ now, limit, accountAtLimit = null, accountNow = null, loginProofSpent = false }) {
  if (!limit || !finite(limit.atMs)) return { back: false, how: null }
  if (finite(limit.resetsAtMs) && finite(now) && now - limit.resetsAtMs >= RESET_GRACE_MS) return { back: true, how: 'reset_passed' }
  if (loginProofSpent !== true && accountChanged(accountAtLimit, accountNow)) return { back: true, how: 'login_changed' }
  return { back: false, how: null }
}

/** An account token (lib/claude-account-id.mjs): the kind, then a one way hash of the id. */
const ACCOUNT_TOKEN_RE = /^(account|seat):[0-9a-f]{32}$/

/** A status read says which account was AT a limit only if it started this soon after it, and only when
 *  it names the same account as the last read that answered before the limit. A later first read may
 *  already see another account (the owner signed in since), so that limit keeps the reset as its only
 *  proof. Five minutes is three heartbeats plus one missed. Every answer is logged (createReadLog), so a
 *  read started on one look is collected on any later one, however the looks are spaced. */
export const LIMIT_ACCOUNT_FRESH_MS = 5 * 60_000
/** After the window, a read begun inside it may still be answering: the looks of this long after it
 *  wait for it before the account at the limit is taken as unknown. */
export const LIMIT_ACCOUNT_SETTLE_MS = 2 * 60_000
/** A login change counts as after a limit only this much later, whatever a clock may be off by. */
export const LOGIN_AFTER_LIMIT_MS = 5_000
/** The read from before a limit says who was signed in at it only if it is this recent. */
export const BEFORE_LIMIT_READ_MS = 10 * 60_000
const READ_LOG_KEEP = 32

/** The answered status reads of each login, in the order they started, so a limit can ask who was signed
 *  in before it and who first after it. */
export function createReadLog() {
  const logs = new Map()
  const shown = (r) => ({ readAt: r.readAt, account: r.account })
  return {
    /** @param {string} key @param {unknown} readAt when the read started @param {unknown} account null for
     *  a signed out answer @param {unknown} [landedAt] when it answered (none: its start dates it) */
    note(key, readAt, account, landedAt) {
      if (!finite(readAt)) return
      // One answer per read: a read started at the same time is the same read. Its last answer counts,
      // and its first landing dates it.
      const prior = (logs.get(key) ?? []).find((r) => r.readAt === readAt)
      const log = (logs.get(key) ?? []).filter((r) => r.readAt !== readAt)
      const landed = finite(prior?.landedAt) ? prior.landedAt : finite(landedAt) ? landedAt : readAt
      log.push({ readAt, landedAt: landed, account: typeof account === 'string' ? account : null })
      log.sort((a, b) => a.readAt - b.readAt)
      logs.set(key, log.slice(-READ_LOG_KEEP))
    },
    /** The last read that ANSWERED before `atMs` (one still running at it says nothing about who was
     *  signed in before it), or null when there is none recent enough.
     *  @param {string} key @param {number} atMs @returns {{ readAt: number, account: string | null } | null} */
    before(key, atMs) {
      const log = logs.get(key) ?? []
      for (let i = log.length - 1; i >= 0; i--) {
        if (log[i].readAt < atMs && log[i].landedAt < atMs) return atMs - log[i].readAt <= BEFORE_LIMIT_READ_MS ? shown(log[i]) : null
      }
      return null
    },
    /** The first answered read started at or after `atMs` and within LIMIT_ACCOUNT_FRESH_MS of it, or null.
     *  @param {string} key @param {number} atMs @returns {{ readAt: number, account: string | null } | null} */
    after(key, atMs) {
      const first = (logs.get(key) ?? []).find((r) => r.readAt >= atMs)
      return first && first.readAt - atMs <= LIMIT_ACCOUNT_FRESH_MS ? shown(first) : null
    },
  }
}

/** The account at a limit from a read log's two answers (createReadLog before and after): the token when
 *  both name the same account, null when they differ or either is missing or names none. Two that differ are
 *  the one from before only when the change is proven to come after the limit (`changedAfter`,
 *  lib/claude-account-id.mjs loginAfterLimit). */
export function accountAtLimitFrom(before, first, changedAfter = false) {
  if (!before || !first || typeof first.account !== 'string') return null
  if (before.account === first.account) return first.account
  return changedAfter === true && accountChanged(before.account, first.account) ? before.account : null
}

/** Did the signed in account change? Only on two known tokens of the same kind that differ. */
export function accountChanged(before, after) {
  if (typeof before !== 'string' || typeof after !== 'string') return false
  const a = ACCOUNT_TOKEN_RE.exec(before)
  const b = ACCOUNT_TOKEN_RE.exec(after)
  return Boolean(a && b && a[1] === b[1] && before !== after)
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * The gates, in order; the first that says no wins:
 *   none          no limit in the transcript
 *   report        still_limited (C9 is reported elsewhere; the screen is not even read)
 *   wait          one_enter_per_hour, with retryAtMs
 *   report        no_key_path:<why> (nothing can press here: the owner gets the one tap fix)
 *   read_screen   usage is back and the screen has not been read yet
 *   report        screen_unreadable, or screen_unclear:<reason>
 *   press         ONE Enter; the reason is how usage came back
 * @param {{ now: number, limit: object | null, usage: { back: boolean, how: string | null },
 *   lastEnterAtMs: number | null, keyPath: { ok: boolean, reason?: string },
 *   screen: { ok: boolean, reason: string } | null | undefined }} input
 * @returns {{ act: 'none' | 'report' | 'wait' | 'read_screen' | 'press', reason: string, retryAtMs?: number }}
 */
export function decideLimitFree({ now, limit, usage, lastEnterAtMs, keyPath, screen }) {
  if (!limit) return { act: 'none', reason: 'no_limit' }
  if (!usage || usage.back !== true) return { act: 'report', reason: 'still_limited' }
  // No clock, no hour gate: never a key on a time that cannot be compared.
  if (!finite(now)) return { act: 'wait', reason: 'no_clock', retryAtMs: null }
  if (finite(lastEnterAtMs) && now - lastEnterAtMs < LIMIT_ENTER_MIN_INTERVAL_MS) {
    return { act: 'wait', reason: 'one_enter_per_hour', retryAtMs: lastEnterAtMs + LIMIT_ENTER_MIN_INTERVAL_MS }
  }
  if (!keyPath || keyPath.ok !== true) return { act: 'report', reason: `no_key_path:${keyPath?.reason ?? 'unknown'}` }
  if (screen === undefined) return { act: 'read_screen', reason: 'usage_back' }
  if (screen === null) return { act: 'report', reason: 'screen_unreadable' }
  if (screen.ok !== true) return { act: 'report', reason: `screen_unclear:${screen.reason}` }
  return { act: 'press', reason: String(usage.how) }
}

// -- The owner's notice ------------------------------------------------------------------------------

/** ~/.bgos-agent/<id>/limit-notice.json: the watcher writes it, the agent's daemon takes it (lib/limit-notice.ts). */
export const LIMIT_NOTICE_FILE_NAME = 'limit-notice.json'
export const NOTICE_SCHEMA_VERSION = 1
export const NOTICE_OUTCOMES = Object.freeze(['freed', 'closed', 'still_limited', 'not_taken', 'cannot_press', 'restarted', 'restart_failed'])
export const NOTICE_HOWS = Object.freeze(['login_changed', 'reset_passed'])
export const NOTICE_WHYS = Object.freeze(['no_tmux', 'no_console', 'screen_unreadable', 'screen_unclear', 'selection_elsewhere', 'unsupported'])
const KEY_RE = /^[A-Za-z0-9:._-]{1,120}$/
/** The owner's words for a login change where every restart that was tried failed: in the notice, in Fix, and in a check up.
 *  By then a login can be signed in that none of them was made on. */
export const COULD_NOT_RESTART = 'The Helper tried three times to restart the agent on another Claude login, and that did not work.'
/** The same for a reset that passed while the login signed in now is refused until later, by what is known of that (lib/watcher-limit.mjs refusedPastReset). */
export const HELD_BY_OTHER_LIMIT = {
  its_own_limit: 'The usage limit that stopped this agent has reset, but the Claude login signed in right now is at a usage limit of its own. Sign in to another Claude login, or wait for that limit to reset.',
  maybe_its_own_limit: 'The usage limit that stopped this agent has reset, but the Claude login signed in right now may be at a usage limit of its own. Sign in to another Claude login, or tap Restart to try this one.',
}

/** A dialog that is up but not safe to press: the owner is told. Anything else is not a stuck picker. */
export const UNSAFE_DIALOG_REASONS = Object.freeze(['selection_elsewhere', 'selection_unreadable', 'no_safe_option', 'limit_line_far', 'below_footer', 'two_dialogs', 'row_unread'])

/** The notice `why` for a screen reason the owner is told about. */
export function noticeWhyForScreen(reason) {
  return reason === 'selection_elsewhere' ? 'selection_elsewhere' : 'screen_unclear'
}

function isoOrNull(value) {
  if (value === null) return { ok: true, iso: null }
  if (typeof value !== 'string' || value.length > 40) return { ok: false, iso: null }
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? { ok: true, iso: new Date(ms).toISOString() } : { ok: false, iso: null }
}

/**
 * The watcher's note to the daemon, or null when ANY field is not exactly what the watcher writes:
 * no text ever comes from the file, so nothing in it can put words in front of the owner.
 * @param {unknown} raw
 */
export function parseLimitNotice(raw) {
  if (typeof raw !== 'string') return null
  let value
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  if (value.schemaVersion !== NOTICE_SCHEMA_VERSION) return null
  if (typeof value.key !== 'string' || !KEY_RE.test(value.key)) return null
  if (!NOTICE_OUTCOMES.includes(value.outcome)) return null
  if (!NOTICE_HOWS.includes(value.how)) return null
  if (value.outcome === 'cannot_press' ? !NOTICE_WHYS.includes(value.why) : value.why !== null) return null
  const limitAt = isoOrNull(value.limitAt)
  const resetsAt = isoOrNull(value.resetsAt ?? null)
  const pressedAt = isoOrNull(value.pressedAt ?? null)
  const restartedAt = isoOrNull(value.restartedAt ?? null)
  if (!limitAt.ok || limitAt.iso === null || !resetsAt.ok || !pressedAt.ok || !restartedAt.ok) return null
  // No restart went out (lib/watcher-limit.mjs noticeFor): a mark on an outcome that asks for the same tap, for a daemon that does not know it.
  if (value.notRestarted !== undefined && !(value.notRestarted === true && value.how === 'login_changed' && ['not_taken', 'cannot_press'].includes(value.outcome))) return null
  // The limit of another login holds the agent past its reset, and `resetsAt` is the reset of that one (null: that is not sure): a
  // mark too, on the outcome that says the same to a daemon that does not know it: this login is refused, and until when.
  if (value.otherLimit !== undefined && !(value.otherLimit === true && value.how === 'reset_passed' && value.outcome === 'still_limited')) return null
  // A restart is told with its time, and only where one was made.
  if ((value.outcome === 'restarted' || value.outcome === 'restart_failed') && restartedAt.iso === null) return null
  return {
    schemaVersion: NOTICE_SCHEMA_VERSION,
    key: value.key,
    outcome: value.outcome,
    how: value.how,
    why: value.outcome === 'cannot_press' ? value.why : null,
    limitAt: limitAt.iso,
    resetsAt: resetsAt.iso,
    pressedAt: pressedAt.iso,
    ...(restartedAt.iso !== null ? { restartedAt: restartedAt.iso } : {}),
    ...(value.notRestarted === true ? { notRestarted: true } : {}),
    ...(value.otherLimit === true ? { otherLimit: true } : {}),
  }
}

/** "2026-11-01 16:39 UTC" */
function utc(iso) {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`
}

const CANNOT_WORDS = {
  no_tmux: 'the watcher cannot press keys in its window on this computer (the agent does not run in tmux)',
  no_console: 'the watcher could not reach the console window it runs in',
  screen_unreadable: 'the watcher could not read its screen',
  screen_unclear: 'its screen did not show the limit choices clearly, so the watcher pressed nothing',
  selection_elsewhere: 'the highlighted choice on its screen is not Stop and wait, so the watcher pressed nothing',
  unsupported: 'the watcher cannot press keys on this computer',
}

/**
 * The owner's words for a parsed notice: fixed templates, filled with times only.
 * @param {NonNullable<ReturnType<typeof parseLimitNotice>>} n
 */
export function limitNoticeText(n) {
  const stopped = `Your agent stopped at ${utc(n.limitAt)} on the Claude usage limit screen.`
  if (n.notRestarted) return `${stopped} The login on this computer changed after that. ${COULD_NOT_RESTART} Tap Restart now in the app.`
  if (n.otherLimit) {
    const held = n.resetsAt ? `is at a usage limit of its own until ${utc(n.resetsAt)}` : 'may be at a usage limit of its own, so the Helper waits'
    return `${stopped} That limit has reset, but the Claude login signed in right now ${held}. Sign in to another Claude login, or ${n.resetsAt ? 'wait for that' : 'tap Restart now in the app to try this one'}.`
  }
  // Still limited carries the reset Claude gave with its new refusal: the time the watcher now waits for.
  // There usage only LOOKED available, whichever proof it was.
  const still = n.outcome === 'still_limited'
  const resetAt = n.resetsAt && !still ? ` at ${utc(n.resetsAt)}` : ''
  const back =
    n.how === 'reset_passed'
      ? still
        ? 'The limit reset time passed, so usage looked available again'
        : `The limit reset${resetAt}, so usage is available again`
      : 'The login on this computer changed after that, so usage looked available again'
  // After a restart that is what the watcher did, whatever it pressed before it.
  const pressed = n.restartedAt
    ? `the watcher restarted it on the new login at ${utc(n.restartedAt)}`
    : n.pressedAt
      ? `the watcher pressed Enter once at ${utc(n.pressedAt)}`
      : 'the watcher pressed Enter once'
  switch (n.outcome) {
    case 'restarted':
      return `${stopped} The login on this computer changed after that, so ${pressed}, and it is back.`
    case 'restart_failed':
      return `${stopped} The login on this computer changed after that, so ${pressed}, but it has not answered yet. If it stays quiet, tap Restart now in the app.`
    case 'freed':
      return `${stopped} ${back}: ${pressed} on Stop and wait for limit to reset, and it is working again.`
    case 'closed':
      return `${stopped} ${back}: ${pressed} on Stop and wait for limit to reset and the limit screen closed. Nothing was waiting, so it answers your next message.`
    case 'still_limited':
      // Ares (option A): say the watcher waits for the reset time; never ask the owner to resend.
      return n.resetsAt
        ? `${stopped} ${back}: ${pressed}, but Claude still refuses on this login. The watcher now waits for the limit to reset at ${utc(n.resetsAt)} before it presses again.`
        : `${stopped} ${back}: ${pressed}, but Claude still refuses on this login. The watcher now waits for the limit to reset, but Claude gave no reset time, so it cannot tell when; once your limit is over, tap Restart now in the app if it has not come back.`
    case 'not_taken':
      return `${stopped} ${back}: ${pressed}, but the limit screen did not close. Tap Restart now in the app, or open the agent window and choose Stop and wait for limit to reset.`
    default:
      return `${stopped} ${back}, but ${CANNOT_WORDS[n.why] ?? CANNOT_WORDS.unsupported}. Tap Restart now in the app, or open the agent window and press Enter on Stop and wait for limit to reset.`
  }
}
