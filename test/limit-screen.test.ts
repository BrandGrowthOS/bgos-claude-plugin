/**
 * The PURE half of "the watcher frees an agent stuck on the usage limit screen" (lib/limit-screen.mjs).
 *
 * The screens are hand written in the shape Claude Code 2.1.316 paints its rate limit options dialog
 * (docs/notes/feat/watcher-frees-limit-stuck.md section 1): the limit line, then a box titled
 * "What do you want to do?", the options with ONE pointer, and the "Enter to confirm" footer. No real
 * session is read; every screen here is a literal.
 *
 * Run: npx tsx --test test/limit-screen.test.ts
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  LIMIT_ENTER_MIN_INTERVAL_MS,
  LIMIT_TO_TITLE_MAX_ROWS,
  UNSAFE_DIALOG_REASONS,
  accountAtLimitFrom,
  createReadLog,
  decideLimitFree,
  limitNoticeText,
  parseLimitNotice,
  readLimitScreen,
  usageBackFrom,
} from '../lib/limit-screen.mjs'
import { seatToken } from './helpers/claude-auth-status.ts'
import { limitScreen } from './helpers/limit-screens.ts'

const T0 = Date.parse('2026-11-01T16:39:03.000Z')
const MIN = 60_000
const HOUR = 60 * MIN
const RESETS_AT = Date.parse('2026-11-06T16:00:00.000Z')

const LIMIT_LINE = "  ⎿  You've hit your weekly limit · resets Nov 6, 8pm (Asia/Dubai)"
const DEFAULT_OPTIONS = ['Stop and wait for limit to reset', 'Wait here, then continue automatically at Nov 6, 8pm', 'Add funds to continue with usage credits']

/** The dialog as tmux capture-pane prints it: box borders, one pointer, numbered options. */
function picker(opts: { options?: string[]; selected?: number[]; pointer?: string; limit?: string | null; title?: string | null; footer?: string | null; eol?: string } = {}) {
  const options = opts.options ?? DEFAULT_OPTIONS
  const selected = opts.selected ?? [0]
  const pointer = opts.pointer ?? '❯'
  const rows = [
    ...(opts.limit === null ? [] : [opts.limit ?? LIMIT_LINE, '']),
    '╭──────────────────────────────────────────────────────╮',
    ...(opts.title === null ? [] : [`│ ${opts.title ?? 'What do you want to do?'}                              │`]),
    '│                                                      │',
    ...options.map((o, i) => `│ ${selected.includes(i) ? pointer : ' '} ${i + 1}. ${o}  │`),
    '│                                                      │',
    ...(opts.footer === null ? [] : [`│ ${opts.footer ?? 'Enter to confirm · Esc to cancel'}                     │`]),
    '╰──────────────────────────────────────────────────────╯',
  ]
  return rows.join(opts.eol ?? '\n')
}

// -- readLimitScreen: only the limit dialog with the pointer on "Stop and wait" is a screen to press ----

test('the limit dialog with the pointer on "Stop and wait for limit to reset" is the screen one Enter frees', () => {
  const seen = readLimitScreen(picker())
  assert.equal(seen.ok, true, seen.reason)
  assert.match(String(seen.limitLine), /You've hit your weekly limit/)
})

test('the Windows console paint: the ">" pointer fallback, CRLF rows, trailing spaces trimmed', () => {
  const text = picker({ pointer: '>', eol: '\r\n' })
    .split('\r\n')
    .map((row) => row.replace(/\s+$/, ''))
    .join('\r\n')
  assert.equal(readLimitScreen(text).ok, true)
})

test('the flipped order (flag tengu_jade_anvil_4): the pointer on "Add funds" is NOT pressed', () => {
  const seen = readLimitScreen(picker({ options: ['Add funds to continue with usage credits', 'Upgrade your plan', 'Stop and wait for limit to reset'], selected: [0] }))
  assert.equal(seen.ok, false)
  assert.equal(seen.reason, 'selection_elsewhere')
})

test('the pointer on "Wait here, then continue automatically" is not pressed either', () => {
  const seen = readLimitScreen(picker({ selected: [1] }))
  assert.deepEqual([seen.ok, seen.reason], [false, 'selection_elsewhere'])
})

test('two pointers, or none, inside the dialog: the selection cannot be read, no key', () => {
  assert.deepEqual(pick(readLimitScreen(picker({ selected: [0, 2] }))), [false, 'selection_unreadable'])
  assert.deepEqual(pick(readLimitScreen(picker({ selected: [] }))), [false, 'selection_unreadable'])
})

test('the dialog without the limit line above it is not called the limit screen', () => {
  assert.deepEqual(pick(readLimitScreen(picker({ limit: null }))), [false, 'no_limit_line'])
})

test('the limit line at an idle prompt (no dialog) is not the picker: no key', () => {
  const idle = [LIMIT_LINE, '', '╭────────────────────────────╮', '│ > ', '╰────────────────────────────╯', '  bypass permissions on'].join('\n')
  assert.deepEqual(pick(readLimitScreen(idle)), [false, 'no_picker'])
})

test('the spend limit menu (same title, other options) is not the usage limit picker', () => {
  const spend = picker({
    limit: "  ⎿  You've hit your monthly spend limit · your limit resets Dec 1",
    options: ['Adjust monthly spend limit: $50', 'Wait for limit to reset'],
    selected: [1],
  })
  assert.deepEqual(pick(readLimitScreen(spend)), [false, 'no_safe_option'])
})

test('no "Enter to confirm" footer: the words alone (an agent quoting the dialog in a reply) are not a screen to press', () => {
  const quoted = [LIMIT_LINE, '', '● The dialog said:', '  What do you want to do?', '  ❯ 1. Stop and wait for limit to reset'].join('\n')
  assert.deepEqual(pick(readLimitScreen(quoted)), [false, 'no_footer'])
})

test('an empty, missing or non text screen is never a screen to press', () => {
  for (const text of ['', '   \n  ', null, undefined, 42]) {
    assert.deepEqual(pick(readLimitScreen(text as any)), [false, 'empty'], String(text))
  }
})

test('the automatic continue line ("continuing automatically ... esc to cancel") is not the picker', () => {
  const armed = [LIMIT_LINE, '', '  Usage limit reached · continuing automatically at Nov 6, 8pm · esc to cancel'].join('\n')
  assert.equal(readLimitScreen(armed).ok, false)
})

// Review 1, item 2: the dialog must be the newest thing under the newest limit line, close to it,
// with nothing dialog-like below its footer.

test('a full quoted dialog, footer and all, ABOVE the newest limit line is not the picker', () => {
  const quoted = picker()
  const screen = [quoted, '', '● Here is the dialog you asked about.', '', LIMIT_LINE, '', '╭────────────────────────────╮', '│ > ', '╰────────────────────────────╯'].join('\n')
  assert.deepEqual(pick(readLimitScreen(screen)), [false, 'no_picker'])
})

test('the dialog far below the newest limit line is not taken for its picker', () => {
  const rows = picker().split('\n')
  const far = [rows[0], ...Array.from({ length: 12 }, (_, i) => `  line ${i} of something else`), ...rows.slice(1)].join('\n')
  assert.deepEqual(pick(readLimitScreen(far)), [false, 'limit_line_far'])
})

test('the lowercase footer of Claude Code 2.1.341 ("enter to confirm · esc to cancel") is the same dialog', () => {
  const seen = readLimitScreen(picker({ footer: 'enter to confirm · esc to cancel' }))
  assert.equal(seen.ok, true, seen.reason)
  assert.deepEqual(pick(readLimitScreen([picker(), '  esc to cancel'].join('\n'))), [false, 'below_footer'])
  assert.deepEqual(pick(readLimitScreen([picker({ footer: 'enter to confirm · esc to cancel' }), picker({ limit: null, footer: 'enter to confirm' })].join('\n'))), [false, 'below_footer'])
})

test('anything dialog like below the footer (another choice list, another footer) is not pressed', () => {
  const second = ['╭──────────────────────────╮', '│ Do you trust this folder? │', '│ ❯ 1. Yes                  │', '│   2. No                   │', '│ Enter to confirm          │', '╰──────────────────────────╯']
  assert.deepEqual(pick(readLimitScreen([picker(), ...second].join('\n'))), [false, 'below_footer'])
  assert.deepEqual(pick(readLimitScreen([picker(), '  Esc to cancel'].join('\n'))), [false, 'below_footer'])
})

test('a row the Windows console did not hand over (U+FFFD alone) between the limit line and the footer is a row nobody read: no key, and the owner is told', () => {
  const rows = picker().split('\n')
  const footer = rows.findIndex((row) => row.includes('Enter to confirm'))
  const withUnread = (at: number) => [...rows.slice(0, at), '\ufffd', ...rows.slice(at)].join('\n')
  for (let at = 1; at <= footer; at++) assert.deepEqual(pick(readLimitScreen(withUnread(at))), [false, 'row_unread'], `before row ${at}`)
  assert.ok(UNSAFE_DIALOG_REASONS.includes('row_unread'), 'the owner is told')
  // Above the limit line and under the footer it is no whole screen either (round 4): no key, by another name.
  assert.deepEqual([0, footer + 1, rows.length].map((at) => pick(readLimitScreen(withUnread(at)))), [[false, 'two_dialogs'], [false, 'below_footer'], [false, 'below_footer']])
  // A sign in a row that was read is no such row, and its words are not the recorded ones.
  assert.deepEqual(pick(readLimitScreen(picker().replace('Wait here, then', 'Wait here \ufffd then'))), [false, 'two_dialogs'])
})

test('recorded on 2.1.354: the menu under the command that opens it is pressed as it stands, and with any one row of the dialog changed, more or gone it is not', async () => {
  const { paintedBy, screenRows } = (await import('../scripts/helper-check-questions.mjs')) as any
  const { size, parts } = JSON.parse(readFileSync(new URL('./fixtures/helper-check-questions.json', import.meta.url), 'utf8')).starts.limit
  const rows: string[] = screenRows(paintedBy(parts, 0), size)
  assert.deepEqual(pick(readLimitScreen(rows.join('\n'))), [true, 'limit_picker_on_safe_option'])
  assert.ok(rows.includes('─'.repeat(100)) && rows.some((row) => row.includes('/rate-limit-options')), 'the layout as recorded')
  // Above the limit line stands the conversation, in any words. The command that opened the menu and the rule may be gone or shorter
  // (another window), and the last choice may be missing: that is a whole menu too, of a plan with fewer choices. Every other row counts.
  const limit = rows.findIndex((row) => row.includes("You've hit your"))
  for (let at = limit; at < rows.length; at++) {
    if (!rows[at]!.trim()) continue
    const drawn = rows[at]!.includes('/rate-limit-options') || /^─+$/.test(rows[at]!) || /^\s+3\. Upgrade your plan$/.test(rows[at]!)
    for (const changed of [...(drawn ? [] : [[]]), ['One more row nobody read.'], [rows[at]!, 'One more row nobody read.'], ...(at > limit ? [['One more row nobody read.', rows[at]!]] : [])]) {
      assert.equal(readLimitScreen([...rows.slice(0, at), ...changed, ...rows.slice(at + 1)].join('\n')).ok, false, `row ${at}: ${changed.join(' | ') || 'gone'}`)
    }
  }
})

test('two limit dialogs on one screen are never pressed: the newest copy could hide the real one (pointer on "Add funds")', () => {
  // A real picker with the flipped order and its pointer on "Add funds", and under it a copy with its
  // own limit line and its pointer on "Stop and wait" (text painted below an open dialog).
  const flipped = picker({ options: ['Add funds to continue with usage credits', 'Upgrade your plan', 'Stop and wait for limit to reset'], selected: [0] })
  const screen = [flipped, picker()].join('\n')
  assert.deepEqual(pick(readLimitScreen(screen)), [false, 'two_dialogs'])
  assert.ok(UNSAFE_DIALOG_REASONS.includes('two_dialogs'), 'the owner is told, not left with a silent "not up"')
  // A title alone (a reply quoting it) above the real picker is a second dialog too: refused, never guessed.
  assert.deepEqual(pick(readLimitScreen(['  The CLI asks: What do you want to do?', picker()].join('\n'))), [false, 'two_dialogs'])
})

test('the composer and the status line below the picker do not count as a dialog', () => {
  const screen = [picker(), '', '╭────────────────────────────╮', '│ > ', '╰────────────────────────────╯', '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n')
  assert.equal(readLimitScreen(screen).ok, true, readLimitScreen(screen).reason)
})

function pick(seen: { ok: boolean; reason: string }) {
  return [seen.ok, seen.reason]
}

// -- usageBackFrom: usage is back only on proof, never a guess -------------------------------------------

// The proof a login gives is the ACCOUNT (lib/claude-account-id.mjs tokens), never a file's mtime.
// Two seats of one Team organization, in the CLI's real key set (orgId and email).
const ACCT_A = seatToken('a')
const ACCT_B = seatToken('b')

test('usage is back once the reset time from the transcript has passed (with a minute of grace)', () => {
  const limit = { atMs: T0, resetsAtMs: RESETS_AT }
  assert.deepEqual(usageBackFrom({ now: RESETS_AT + 30_000, limit, accountAtLimit: null, accountNow: null }), { back: false, how: null })
  assert.deepEqual(usageBackFrom({ now: RESETS_AT + 61_000, limit, accountAtLimit: null, accountNow: null }), { back: true, how: 'reset_passed' })
})

test('usage is back on a login only when the signed in ACCOUNT differs from the one at the limit', () => {
  const limit = { atMs: T0, resetsAtMs: RESETS_AT }
  const now = T0 + 20 * MIN
  assert.deepEqual(usageBackFrom({ now, limit, accountAtLimit: ACCT_A, accountNow: ACCT_B }), { back: true, how: 'login_changed' })
  // The same account again, or a token refresh that rewrote the credential file: no proof.
  assert.deepEqual(usageBackFrom({ now, limit, accountAtLimit: ACCT_A, accountNow: ACCT_A }), { back: false, how: null })
})

test('a failed or timed out status read (no account now, or none seen at the limit) is no proof: wait for the reset', () => {
  const limit = { atMs: T0, resetsAtMs: RESETS_AT }
  assert.deepEqual(usageBackFrom({ now: T0 + 20 * MIN, limit, accountAtLimit: ACCT_A, accountNow: null }), { back: false, how: null })
  assert.deepEqual(usageBackFrom({ now: T0 + 20 * MIN, limit, accountAtLimit: null, accountNow: ACCT_B }), { back: false, how: null })
  assert.deepEqual(usageBackFrom({ now: RESETS_AT + 2 * MIN, limit, accountAtLimit: ACCT_A, accountNow: null }), { back: true, how: 'reset_passed' })
})

test('no reset time and no account read: still limited, on every platform', () => {
  assert.deepEqual(usageBackFrom({ now: T0 + 30 * 24 * HOUR, limit: { atMs: T0, resetsAtMs: null }, accountAtLimit: null, accountNow: null }), { back: false, how: null })
})

// Ares's ruling (option A, 2026-11-02): once a press on the login proof was followed by the limit
// again, only the reset time counts for that agent until the reset passes.
test('a spent login proof is not proof: another account does not count, the reset time still does', () => {
  const limit = { atMs: T0, resetsAtMs: RESETS_AT }
  const moved = T0 + 2 * HOUR
  assert.deepEqual(usageBackFrom({ now: moved + MIN, limit, accountAtLimit: ACCT_A, accountNow: ACCT_B, loginProofSpent: true }), { back: false, how: null })
  assert.deepEqual(usageBackFrom({ now: moved + MIN, limit, accountAtLimit: ACCT_A, accountNow: ACCT_B, loginProofSpent: false }), { back: true, how: 'login_changed' })
  assert.deepEqual(usageBackFrom({ now: RESETS_AT + 2 * MIN, limit, accountAtLimit: ACCT_A, accountNow: ACCT_B, loginProofSpent: true }), { back: true, how: 'reset_passed' })
})

test('usageBackFrom takes no file time: an mtime alone is never proof', () => {
  const limit = { atMs: T0, resetsAtMs: RESETS_AT }
  assert.deepEqual(usageBackFrom({ now: T0 + 20 * MIN, limit, credentialsMtimeMs: T0 + 10 * MIN } as any), { back: false, how: null })
})

// -- decideLimitFree: the gates, in order ----------------------------------------------------------------

const LIMIT = { atMs: T0, resetsAtMs: RESETS_AT }
const BACK = { back: true, how: 'login_changed' }
const TMUX = { ok: true, kind: 'tmux' }
const SAFE = { ok: true, reason: 'limit_picker_on_safe_option' }

test('no limit in the transcript: nothing to do', () => {
  assert.equal(decideLimitFree({ now: T0, limit: null, usage: BACK, lastEnterAtMs: null, keyPath: TMUX, screen: SAFE }).act, 'none')
})

test('the limit is still on: C9 is reported, the screen is not even read, no key', () => {
  const d = decideLimitFree({ now: T0 + MIN, limit: LIMIT, usage: { back: false, how: null }, lastEnterAtMs: null, keyPath: TMUX, screen: undefined })
  assert.deepEqual([d.act, d.reason], ['report', 'still_limited'])
})

test('usage back and nothing read yet: read the screen first', () => {
  assert.equal(decideLimitFree({ now: T0 + MIN, limit: LIMIT, usage: BACK, lastEnterAtMs: null, keyPath: TMUX, screen: undefined }).act, 'read_screen')
})

test('usage back and the limit dialog on the safe choice: press ONE Enter', () => {
  const d = decideLimitFree({ now: T0 + MIN, limit: LIMIT, usage: BACK, lastEnterAtMs: null, keyPath: TMUX, screen: SAFE })
  assert.deepEqual([d.act, d.reason], ['press', 'login_changed'])
})

test('usage back, but the screen is unclear or unreadable: no key, the owner is told', () => {
  const unclear = decideLimitFree({ now: T0 + MIN, limit: LIMIT, usage: BACK, lastEnterAtMs: null, keyPath: TMUX, screen: { ok: false, reason: 'selection_elsewhere' } })
  assert.deepEqual([unclear.act, unclear.reason], ['report', 'screen_unclear:selection_elsewhere'])
  const unread = decideLimitFree({ now: T0 + MIN, limit: LIMIT, usage: BACK, lastEnterAtMs: null, keyPath: TMUX, screen: null })
  assert.deepEqual([unread.act, unread.reason], ['report', 'screen_unreadable'])
})

test('usage back but no way to send a key here (no tmux): no key, the owner gets the one tap fix', () => {
  const d = decideLimitFree({ now: T0 + MIN, limit: LIMIT, usage: BACK, lastEnterAtMs: null, keyPath: { ok: false, reason: 'no_tmux' }, screen: undefined })
  assert.deepEqual([d.act, d.reason], ['report', 'no_key_path:no_tmux'])
})

test('a clock that is not a number never opens the hour gate: wait, nothing read, no key', () => {
  for (const now of [Number.NaN, undefined, Number.POSITIVE_INFINITY]) {
    for (const lastEnterAtMs of [null, T0]) {
      const d = decideLimitFree({ now: now as any, limit: LIMIT, usage: BACK, lastEnterAtMs, keyPath: TMUX, screen: SAFE })
      assert.deepEqual([d.act, d.reason], ['wait', 'no_clock'], `now ${now}, last Enter ${lastEnterAtMs}`)
    }
  }
})

test('a second Enter inside the hour is refused, with the time the next one is allowed; at the hour it is allowed', () => {
  const pressedAt = T0 + 10 * MIN
  const held = decideLimitFree({ now: pressedAt + 59 * MIN, limit: LIMIT, usage: BACK, lastEnterAtMs: pressedAt, keyPath: TMUX, screen: SAFE })
  assert.deepEqual([held.act, held.reason, held.retryAtMs], ['wait', 'one_enter_per_hour', pressedAt + HOUR])
  const again = decideLimitFree({ now: pressedAt + HOUR, limit: LIMIT, usage: BACK, lastEnterAtMs: pressedAt, keyPath: TMUX, screen: SAFE })
  assert.equal(again.act, 'press')
  assert.equal(LIMIT_ENTER_MIN_INTERVAL_MS, HOUR)
})

test('invariant: press is decided ONLY with a limit, usage back, a key path, a safe screen and the hour spent (every combination)', () => {
  const limits = [null, LIMIT]
  const usages = [{ back: false, how: null }, BACK, { back: true, how: 'reset_passed' }]
  const enters = [null, T0, T0 - 2 * HOUR]
  const paths = [TMUX, { ok: true, kind: 'console' }, { ok: false, reason: 'no_tmux' }]
  const screens = [undefined, null, SAFE, { ok: false, reason: 'no_picker' }, { ok: false, reason: 'selection_elsewhere' }]
  let presses = 0
  for (const limit of limits)
    for (const usage of usages)
      for (const lastEnterAtMs of enters)
        for (const keyPath of paths)
          for (const screen of screens) {
            const d = decideLimitFree({ now: T0 + 5 * MIN, limit, usage, lastEnterAtMs, keyPath, screen })
            if (d.act !== 'press') continue
            presses += 1
            assert.ok(limit && usage.back && keyPath.ok && screen && (screen as any).ok === true, JSON.stringify({ limit, usage, lastEnterAtMs, keyPath, screen }))
            assert.ok(lastEnterAtMs === null || T0 + 5 * MIN - lastEnterAtMs >= HOUR)
          }
  assert.ok(presses > 0, 'some combination presses')
})

// -- the owner's notice: fixed words, built from tokens and times only ------------------------------------

const notice = (over: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  key: '912:2026-11-01T16:54:00.000Z',
  outcome: 'freed',
  how: 'login_changed',
  why: null,
  limitAt: '2026-11-01T16:39:03.000Z',
  resetsAt: '2026-11-06T16:00:00.000Z',
  pressedAt: '2026-11-01T16:54:00.000Z',
  ...over,
})

test('freed: the owner reads when it stopped, why usage is back, that ONE Enter was pressed, and that it works again', () => {
  const text = limitNoticeText(parseLimitNotice(JSON.stringify(notice()))!)
  assert.match(text, /2026-11-01 16:39 UTC/)
  assert.match(text, /login on this computer changed/)
  assert.match(text, /pressed Enter once/)
  assert.match(text, /16:54 UTC/)
  assert.match(text, /working again/)
})

test('still limited after the Enter: the owner is told Claude still refuses and when the limit resets', () => {
  const text = limitNoticeText(parseLimitNotice(JSON.stringify(notice({ outcome: 'still_limited' })))!)
  assert.match(text, /still/)
  assert.match(text, /2026-11-06 16:00 UTC/)
  assert.doesNotMatch(text, /working again/)
})

test('still limited after a press on the login proof: the owner is told the watcher now waits for the reset time, and is never asked to resend', () => {
  const text = limitNoticeText(parseLimitNotice(JSON.stringify(notice({ outcome: 'still_limited', how: 'login_changed' })))!)
  assert.match(text, /waits for the limit to reset at 2026-11-06 16:00 UTC/)
  assert.doesNotMatch(text, /send|another Claude account|sign it in/i)
  const unknown = limitNoticeText(parseLimitNotice(JSON.stringify(notice({ outcome: 'still_limited', how: 'login_changed', resetsAt: null })))!)
  assert.match(unknown, /waits for the limit to reset/)
})

test('still limited never contradicts itself or promises a press: usage only LOOKED available, and the watcher waits before it presses again', () => {
  for (const how of ['reset_passed', 'login_changed'] as const) {
    const text = limitNoticeText(parseLimitNotice(JSON.stringify(notice({ outcome: 'still_limited', how })))!)
    assert.doesNotMatch(text, /usage is available again/, how)
    assert.match(text, /looked available again/, how)
    assert.match(text, /waits for the limit to reset at 2026-11-06 16:00 UTC before it presses again/, how)
    assert.doesNotMatch(text, /then presses|presses Enter once more/, `${how}: no promise the sweep may not keep (keep-alive off, the picker gone)`)
  }
})

test('round 17: the row an Enter may land on is on the screen twice, once in the chat: nothing is pressed, since nobody could tell the two apart when the pointer moves', () => {
  for (const quote of ['> 1. Stop and wait for limit to reset', '  It says "❯ 1. Stop and wait for limit to reset", what now?']) assert.deepEqual(pick(readLimitScreen([quote, picker()].join('\n'))), [false, 'two_dialogs'], quote)
  // Its words alone are no such row.
  assert.deepEqual(pick(readLimitScreen(['  Choose Stop and wait for limit to reset there.', picker()].join('\n'))), [true, 'limit_picker_on_safe_option'])
})

test('round 16: held at its reset by another limit: the owner reads which login holds it and until when, or that it may be so', () => {
  const held = notice({ outcome: 'still_limited', otherLimit: true, how: 'reset_passed', resetsAt: '2026-11-09T08:30:00.000Z', pressedAt: null })
  assert.equal(
    limitNoticeText(parseLimitNotice(JSON.stringify(held))!),
    'Your agent stopped at 2026-11-01 16:39 UTC on the Claude usage limit screen. That limit has reset, but the Claude login signed in right now is at a usage limit of its own until 2026-11-09 08:30 UTC. Sign in to another Claude login, or wait for that.',
  )
  // With no time nobody knows that for sure, and the owner is told so, with a way to try that login all the same.
  assert.equal(
    limitNoticeText(parseLimitNotice(JSON.stringify({ ...held, resetsAt: null }))!),
    'Your agent stopped at 2026-11-01 16:39 UTC on the Claude usage limit screen. That limit has reset, but the Claude login signed in right now may be at a usage limit of its own, so the Helper waits. Sign in to another Claude login, or tap Restart now in the app to try this one.',
  )
  // The mark is refused anywhere else, and so is the name an earlier draft gave this outcome, which no older version knows.
  for (const bad of [{ how: 'login_changed' }, { outcome: 'not_taken' }, { outcome: 'freed' }, { otherLimit: 'yes' }, { otherLimit: false }, { outcome: 'other_limit' }]) assert.equal(parseLimitNotice(JSON.stringify({ ...held, ...bad })), null, JSON.stringify(bad))
})

test('cannot press (no tmux): the owner gets the one tap fix, Restart now, or Enter in the window', () => {
  const text = limitNoticeText(parseLimitNotice(JSON.stringify(notice({ outcome: 'cannot_press', why: 'no_tmux', pressedAt: null })))!)
  assert.match(text, /Restart now/)
  assert.match(text, /Stop and wait for limit to reset/)
  assert.doesNotMatch(text, /pressed Enter/)
})

test('no restart went out: the owner is told that the Helper could not restart the agent, and to tap Restart now, on both outcomes a daemon from before that mark knows, which still asks for that tap', () => {
  for (const over of [{ outcome: 'not_taken' }, { outcome: 'cannot_press', why: 'screen_unclear', pressedAt: null }]) {
    const parsed = parseLimitNotice(JSON.stringify(notice({ how: 'login_changed', ...over, notRestarted: true })))!
    assert.equal(parsed.notRestarted, true, over.outcome)
    const text = limitNoticeText(parsed)
    assert.match(text, /The Helper tried three times to restart the agent on another Claude login, and that did not work\. Tap Restart now in the app\.$/, over.outcome)
    assert.doesNotMatch(text, /still refuses|limit screen did not close|waits/, over.outcome)
    const { notRestarted: _unknownToIt, ...older } = parsed
    assert.match(limitNoticeText(older as typeof parsed), /Tap Restart now in the app/, `${over.outcome}, an older daemon`)
  }
  assert.equal('notRestarted' in parseLimitNotice(JSON.stringify(notice({ outcome: 'not_taken' })))!, false)
})

test('a notice with an unknown token or a bad time is refused whole, so no text ever comes from the file', () => {
  for (const bad of [
    notice({ outcome: 'typed /login' }),
    notice({ how: 'guess' }),
    notice({ why: 'anything at all' , outcome: 'cannot_press' }),
    notice({ limitAt: 'yesterday' }),
    notice({ schemaVersion: 2 }),
    notice({ key: '' }),
    // The mark of a restart that never went out, where no such restart is told.
    notice({ outcome: 'not_taken', how: 'login_changed', notRestarted: 'yes' }),
    notice({ outcome: 'not_taken', how: 'reset_passed', notRestarted: true }),
    notice({ outcome: 'still_limited', how: 'login_changed', notRestarted: true }),
  ]) {
    assert.equal(parseLimitNotice(JSON.stringify(bad)), null, JSON.stringify(bad))
  }
  assert.equal(parseLimitNotice('not json'), null)
  assert.equal(parseLimitNotice(null), null)
})

test('every notice is plain words: bounded, one paragraph, no dashes', () => {
  const outcomes = ['freed', 'closed', 'still_limited', 'not_taken']
  const whys = ['no_tmux', 'no_console', 'screen_unreadable', 'screen_unclear', 'selection_elsewhere', 'unsupported']
  const all = [...outcomes.map((outcome) => notice({ outcome })), ...whys.map((why) => notice({ outcome: 'cannot_press', why, pressedAt: null })), notice({ how: 'reset_passed' }), notice({ resetsAt: null })]
  for (const n of all) {
    const parsed = parseLimitNotice(JSON.stringify(n))
    assert.ok(parsed, JSON.stringify(n))
    const text = limitNoticeText(parsed)
    assert.ok(text.length > 40 && text.length <= 600, `${text.length}: ${text}`)
    assert.doesNotMatch(text, new RegExp('[\\u2013\\u2014]'))
    assert.doesNotMatch(text, /\n/)
  }
})

test('house style: no em or en dashes in the module or this test', () => {
  for (const path of ['../lib/limit-screen.mjs', './limit-screen.test.ts']) {
    const source = readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8')
    assert.doesNotMatch(source, new RegExp('[\\u2013\\u2014]'), path)
  }
})

test('purity: the module imports nothing and touches no file, process, clock or network', () => {
  const source = readFileSync(fileURLToPath(new URL('../lib/limit-screen.mjs', import.meta.url)), 'utf8')
  assert.deepEqual([...source.matchAll(/^\s*import\s/gm)], [])
  assert.doesNotMatch(source, /child_process|node:fs|fetch\(|process\.|Date\.now\(|setTimeout|require\(/)
})

test('M2 (r4): the read log answers the last read started BEFORE a time, the newest answer of it, at most ten minutes back', () => {
  const log = createReadLog()
  const L = Date.UTC(2026, 10, 19, 12)
  log.note('k', L - 60_000, 'seat-a')
  log.note('k', L, 'seat-b') // started at the limit itself: a read since it, never one from before
  assert.deepEqual(log.before('k', L), { readAt: L - 60_000, account: 'seat-a' })
  log.note('k', L - 60_000, null) // a later answer of the same read (signed out) is the one that counts
  assert.deepEqual(log.before('k', L), { readAt: L - 60_000, account: null })
  assert.deepEqual(log.before('k', L + 9 * 60_000), { readAt: L, account: 'seat-b' })
  assert.equal(log.before('k', L + 10 * 60_000 + 1), null, 'over ten minutes old: no proof')
  assert.equal(log.before('other', L), null)
  log.note('k', Number.NaN, 'seat-c')
  assert.deepEqual(log.before('k', L), { readAt: L - 60_000, account: null }, 'a read with no time is never logged')
})

test('R5 (m-C): a read counts as from before a limit only if it ANSWERED before it, not only began before it', () => {
  const log = createReadLog()
  const L = Date.UTC(2026, 10, 24, 12)
  log.note('k', L - 120_000, 'seat-a', L - 118_000)
  log.note('k', L - 1000, 'seat-b', L + 2000) // began a second before the limit, answered after the owner changed login
  assert.deepEqual(log.before('k', L), { readAt: L - 120_000, account: 'seat-a' })
  assert.deepEqual(log.before('k', L + 3000), { readAt: L - 1000, account: 'seat-b' }, 'it answered before this later time')
  log.note('k', L - 60_000, 'seat-c') // no landing time: as before, its start dates it
  assert.deepEqual(log.before('k', L), { readAt: L - 60_000, account: 'seat-c' })
})

test('R5 (m-C): one read noted twice (by the reader and by the switcher, on the one shared log) keeps its FIRST landing', () => {
  const log = createReadLog()
  const L = Date.UTC(2026, 10, 24, 12)
  log.note('k', L - 60_000, 'seat-a', L - 50_000)
  log.note('k', L - 60_000, 'seat-a', L + 30_000) // the same read, handed on after the limit
  assert.deepEqual(log.before('k', L), { readAt: L - 60_000, account: 'seat-a' }, 'it answered before the limit')
})

test('R5 (M-A): the read log answers the FIRST read started since a limit, within five minutes of it', () => {
  const log = createReadLog()
  const L = Date.UTC(2026, 10, 24, 12)
  log.note('k', L - 1000, 'seat-a', L - 500)
  assert.equal(log.after('k', L), null, 'none started since the limit')
  log.note('k', L + 5 * 60_000 + 1, 'seat-a')
  assert.equal(log.after('k', L), null, 'one started past the window says nothing about the limit')
  log.note('k', L + 80_000, 'seat-b')
  log.note('k', L + 20_000, null) // signed out: an answer too
  log.note('k', L + 140_000, 'seat-c')
  assert.deepEqual(log.after('k', L), { readAt: L + 20_000, account: null })
  assert.deepEqual(log.after('k', L + 21_000), { readAt: L + 80_000, account: 'seat-b' })
  assert.equal(log.after('other', L), null)
})

test('R5: the account at a limit needs both reads to name the same account; a signed out or missing one is unknown', () => {
  const at = (account: string | null) => ({ readAt: 1, account })
  assert.equal(accountAtLimitFrom(at('seat-a'), at('seat-a')), 'seat-a')
  assert.equal(accountAtLimitFrom(at('seat-a'), at('seat-b')), null)
  assert.equal(accountAtLimitFrom(null, at('seat-a')), null, 'no read from before the limit')
  assert.equal(accountAtLimitFrom(at('seat-a'), null), null)
  assert.equal(accountAtLimitFrom(at(null), at(null)), null, 'signed out (or no email) on both: still unknown')
  assert.equal(accountAtLimitFrom(at('seat-a'), at(null)), null, 'the first read since it found the login signed out')
})

// -- Recorded screens of real Claude Code at its usage limit (test/fixtures/limit-screens.json) ----------
//
// Claude Code 2.1.348, 2.1.352 and 2.1.353, by default, show no picker at the limit: "Usage limit reached ·
// set to continue automatically at <time>" and "Continuing automatically at <time> · esc to cancel", and
// they go on by themselves after the reset. With autoContinueAtUsageLimit false in their settings they show
// the picker this rule was written for, word for word. Recorded with a stand in for Claude's API on loopback.

const LIMIT_SCREENS = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/limit-screens.json', import.meta.url)), 'utf8')).screens as Record<string, { capture: string }>
const capture = (name: string) => LIMIT_SCREENS[name]!.capture
const decideOn = (text: string) => decideLimitFree({ now: T0 + MIN, limit: LIMIT, usage: BACK, lastEnterAtMs: null, keyPath: TMUX, screen: readLimitScreen(text) })

test('recorded: at the limit 2.1.352 and 2.1.353 continue by themselves, with no picker, so the Helper presses nothing and tells nobody of a stuck screen', () => {
  for (const name of ['auto-2.1.352', 'auto-2.1.353']) {
    assert.match(capture(name), /Continuing automatically at \S+ · esc to cancel/, name)
    assert.deepEqual(readLimitScreen(capture(name)), { ok: false, reason: 'no_picker', limitLine: capture(name).split('\n').find((row) => row.includes("You've hit your"))!.trim() }, name)
    assert.notEqual(decideOn(capture(name)).act, 'press', name)
  }
  assert.ok(!UNSAFE_DIALOG_REASONS.includes('no_picker'), 'not a dialog the owner must be told about')
})

test('recorded: with automatic continue turned off, 2.1.352 and 2.1.353 show the same old picker; the safe choice is pressed where it opens under the limit line, and where it opens at the foot of a short chat', () => {
  const same = (text: string) => text.replace(/2\.1\.35[23]/g, 'V').replace(/\d+:\d+am/g, 'T')
  for (const kind of ['auto', 'picker-near', 'picker-far']) assert.equal(same(capture(`${kind}-2.1.353`)), same(capture(`${kind}-2.1.352`)), kind)
  for (const version of ['2.1.352', '2.1.353']) {
    const near = capture(`picker-near-${version}`)
    assert.match(near, /What do you want to do\?[\s\S]*❯ 1\. Stop and wait for limit to reset[\s\S]*enter to confirm · esc to cancel/)
    assert.equal(readLimitScreen(near).reason, 'limit_picker_on_safe_option', version)
    assert.equal(decideOn(near).act, 'press', version)
    // Refused as limit_line_far until restartlimit1: only empty rows lie between, so it IS that limit's picker.
    const far = readLimitScreen(capture(`picker-far-${version}`))
    assert.equal(far.reason, 'limit_picker_on_safe_option', version)
    assert.equal(decideOn(capture(`picker-far-${version}`)).act, 'press', version)
  }
})

test('a stale limit picker cannot authorize Enter on a newer account prompt without a footer', () => {
  const pane = [picker(), 'This session belongs to another account', 'Logged in as your current account', '❯ Exit Claude Code', 'Change login'].join('\n')
  assert.equal(readLimitScreen(pane).ok, false)
  assert.equal(readLimitScreen(picker() + '\nCopy this session\n  to your current account?').ok, false)
})

test('partial account prompts below a limit picker prevent automatic Enter', () => {
  for (const fragment of ['This session belongs', 'Copy this session', 'Continue\nGo Back', 'Exit Claude Code\nChange login']) {
    assert.equal(readLimitScreen(picker() + '\n' + fragment).ok, false, fragment)
  }
})

test('a single unnumbered option or an unknown repaint below the picker vetoes Enter', () => {
  for (const row of ['❯ Continue', '> Copy to', 'This session', 'Copy this', 'New question?', '  ❯ Proceed']) {
    assert.equal(readLimitScreen(picker() + '\n' + row).ok, false, row)
  }
})

test('round 4 no partial picker, account repaint or extra row anywhere authorizes recovery', async () => {
  const { recordedLooks } = await import('./helpers/account-screens.ts')
  const menu = picker()
  for (let i = 1; i < menu.length; ++i) assert.equal(readLimitScreen(menu.slice(0, i)).ok, false, 'cut ' + i)
  for (const frame of recordedLooks()) {
    const cells = Array.from(frame.trim())
    for (let i = 1; i <= cells.length; i++) {
      const extra = cells.slice(0, i).join('')
      assert.equal(readLimitScreen(menu.replace(/│ +│/, '│ ' + extra + ' │')).ok, false)
    }
  }
  const lines = menu.split('\n')
  for (let i = 0; i <= lines.length; i++) {
    assert.equal(readLimitScreen([...lines.slice(0, i), '> Continue', ...lines.slice(i)].join('\n')).ok, false)
  }
})

test('round 4 no seeded cut of a recorded picker permits recovery', () => {
  let seed = 559
  for (const [name, { capture }] of Object.entries(LIMIT_SCREENS)) {
    const cells = Array.from(capture.trimEnd())
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    const cut = 1 + seed % (cells.length - 1)
    assert.equal(readLimitScreen(cells.slice(0, cut).join('')).ok, false, name)
  }
})

// -- Recorded screens of real Claude Code 2.1.357, weekly and five hour, at an agent's own pane size --------

test('recorded 2.1.357: every limit picker is read, weekly and five hour, right under the limit line, at the foot of a 200 by 50 pane, and wrapped in a narrow one', () => {
  for (const name of ['week-picker-near', 'week-picker-far', 'week-picker-narrow', 'five-picker-near', 'five-picker-far']) {
    const screen = limitScreen(name)
    assert.match(screen, name.startsWith('week') ? /You've hit your weekly limit/ : /You've hit your 5-hour limit/, name)
    const read = readLimitScreen(screen)
    assert.deepEqual([read.ok, read.reason], [true, 'limit_picker_on_safe_option'], name)
    assert.equal(decideOn(screen).act, 'press', name)
  }
})

test('recorded 2.1.357: the screens with no picker (the automatic continue, a resumed session) are never pressed', () => {
  for (const name of ['five-auto', 'week-resumed']) {
    assert.deepEqual(pick(readLimitScreen(limitScreen(name))), [false, 'no_picker'], name)
    assert.notEqual(decideOn(limitScreen(name)).act, 'press', name)
  }
})

test('the picker at the foot of the pane is still refused when anything is written between it and the limit line', () => {
  const rows = limitScreen('week-picker-far').split('\n')
  const limit = rows.findIndex((row) => row.includes("You've hit your weekly limit"))
  for (const between of ['● Here is the dialog you asked about.', '❯', '  2. Another choice', '> a typed line']) {
    const screen = [...rows.slice(0, limit + 10), between, ...rows.slice(limit + 11)].join('\n')
    assert.deepEqual(pick(readLimitScreen(screen)), [false, 'limit_line_far'], between)
  }
  // The pointer rule holds at the foot of the pane too: never an Enter on another choice.
  const moved = limitScreen('week-picker-far').replace('❯ 1. Stop', '  1. Stop').replace('  3. Upgrade', '❯ 3. Upgrade')
  assert.deepEqual(pick(readLimitScreen(moved)), [false, 'selection_elsewhere'])
})

test('the picker at the foot of the pane and a row the Windows console did not hand over (U+FFFD alone): no key anywhere between the limit line and the footer, and the owner is told', () => {
  const rows = limitScreen('week-picker-far').split('\n')
  const limit = rows.findIndex((row) => row.includes("You've hit your weekly limit"))
  const title = rows.findIndex((row) => row.includes('What do you want to do?'))
  const footer = rows.findIndex((row) => /enter to confirm/i.test(row))
  assert.ok(title - limit > LIMIT_TO_TITLE_MAX_ROWS && footer > title, 'the recorded picker is far under its limit line')
  const withUnread = (at: number) => readLimitScreen([...rows.slice(0, at), '\ufffd', ...rows.slice(at + 1)].join('\n'))
  // Above the title nobody can say that nothing is written between the two: that row is not an empty one.
  for (let at = limit + 1; at < title; at++) assert.deepEqual(pick(withUnread(at)), [false, 'limit_line_far'], `row ${at}`)
  for (let at = title + 1; at < footer; at++) assert.deepEqual(pick(withUnread(at)), [false, 'row_unread'], `row ${at}`)
  for (const reason of ['limit_line_far', 'row_unread']) assert.ok(UNSAFE_DIALOG_REASONS.includes(reason), 'the owner is told')
  assert.equal(readLimitScreen(rows.join('\n')).ok, true, 'the same screen, every row read, is pressed')
})
