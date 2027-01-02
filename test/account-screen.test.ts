/**
 * lib/account-screen.mjs: the pure rules for Claude Code's "This session belongs to another account"
 * screen and the screen after it, read as rows (a Windows console, a tmux pane).
 *
 * Only after a verified owner tap, move to "Copy to <login> and continue", then to "Continue",
 * one arrow at a time, and Enter only with the marker on that row; only when the login on the screen
 * is the one this computer's Claude uses now for the agent. Anything else is refused and named.
 *
 * Run: npx tsx --test test/account-screen.test.ts
 */
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { accountScreenInfo, planAccountScreen, sessionUp } from '../lib/account-screen.mjs'
import { CHAT, LOGIN_A, LOGIN_B, LOGIN_C, RECORDED_LOGIN, accountOptions, accountScreen, confirmScreen, recordedLooks, windowsScreen } from './helpers/account-screens'

const plan = (text: string, login: string | null = LOGIN_B): any => planAccountScreen(text, { login, ownerApproved: true })
/** What the plan does, in one word: a key, or refuse:<gate>:<why>, or none:<why>. */
const said = (p: any) => (p.act === 'press' ? p.key : p.act === 'refuse' ? `refuse:${p.gate}:${p.why}` : `none:${p.why}`)

test('read-only diagnosis extracts the recorded logins and never attributes a hidden source to a confirmation', () => {
  const [menu, , , copy] = recordedLooks()
  assert.deepEqual(accountScreenInfo(menu), { from: 'owner-a@one.test', to: RECORDED_LOGIN })
  assert.deepEqual(accountScreenInfo(copy), { from: null, to: RECORDED_LOGIN })
  assert.equal(accountScreenInfo(`${menu}\n[hoai] restarting`), null)
  assert.equal(accountScreenInfo(`${copy}\n${CHAT}`), null)
})

test('a compact menu or history warning is enough to report a stop, never enough to choose a row', () => {
  const menu = `This session belongs to another account\nStarted as    ${LOGIN_A}\nLogged in as  ${LOGIN_B}\n> Exit Claude Code / Change login / Copy to ${LOGIN_B} and continue`
  const copy = `Copy this session to ${LOGIN_B}? Continuing this conversation in a new account shares its history ... Continue / Go Back`
  assert.deepEqual(accountScreenInfo(menu), { from: LOGIN_A, to: LOGIN_B })
  assert.deepEqual(accountScreenInfo(copy), { from: null, to: LOGIN_B })
  for (const pane of [menu, copy]) {
    assert.equal(accountScreenInfo(`${pane}\n${CHAT}`), null)
    assert.notEqual(planAccountScreen(pane, { login: LOGIN_B, ownerApproved: true }).act, 'press')
  }
})

test('the recorded session, byte for byte: down, down, Enter on Copy, up, Enter on Continue', () => {
  const looks = recordedLooks()
  assert.equal(looks.length, 5)
  assert.match(looks[0]!, /❯ Exit Claude Code\n/)
  assert.match(looks[3]!, /Copy this session to owner-b-long@example\.com\?[^]*\n    Continue\n  ❯ Go Back\n[^]*enter to confirm · esc to cancel/)
  assert.deepEqual(looks.map((look, i) => said(plan(look, RECORDED_LOGIN))), ['down', 'down', 'enter', 'up', 'enter'])
  assert.deepEqual(looks.map((look, i) => plan(look, RECORDED_LOGIN).gate), ['account', 'account', 'account', 'copy', 'copy'])
  for (const [i, look] of looks.entries()) assert.equal(plan(look, LOGIN_B).act, 'refuse', `look ${i} with another login`)
})

test('the screens the other tests move a marker on are the recorded rows', () => {
  const rows = (text: string) => text.split('\n').map((row) => row.trim()).filter(Boolean)
  const [opens, , , confirm] = recordedLooks() as [string, string, string, string]
  const from = 'owner-a@one.test'
  assert.deepEqual(rows(accountScreen({ now: RECORDED_LOGIN, from, above: [] })), rows(opens).slice(1))
  assert.deepEqual(rows(confirmScreen({ to: RECORDED_LOGIN, above: [], footer: 'enter to confirm · esc to cancel' })), rows(confirm).slice(2))
})

test('a marker above the heading is the sent message, not the selection', () => {
  const screen = accountScreen({ at: 2 })
  assert.match(screen, /^❯ Next step/m)
  assert.equal(said(plan(screen)), 'enter')
  assert.equal(said(plan(accountScreen({ at: -1 }))), 'refuse:account:no_marker')
})

test('the arrow goes toward Copy from every row, and Enter is planned only with the marker on Copy', () => {
  assert.deepEqual([0, 1, 2, 3].map((at) => said(plan(accountScreen({ at })))), ['down', 'down', 'enter', 'up'])
})

test('the screen after Copy: the arrow goes toward Continue, and Enter is planned only with the marker on it', () => {
  assert.deepEqual([1, 0].map((at) => said(plan(confirmScreen({ at })))), ['up', 'enter'])
  assert.equal(said(plan(confirmScreen({ options: ['Go back', 'Continue'], at: 0 }))), 'refuse:copy:incomplete_menu')
  assert.equal(said(plan(confirmScreen({ mark: '', at: 0 }))), 'refuse:copy:incomplete_menu')
})

test('the screen after Copy requires the owner even when Continue is selected', () => {
  assert.equal(said(planAccountScreen(confirmScreen({ at: 0 }), { login: LOGIN_B })), 'refuse:copy:owner_required')
})

test('another login on the screen is refused: the one it is logged in as, and the one Copy names', () => {
  assert.equal(said(plan(accountScreen({ now: LOGIN_C, at: 2 }))), 'refuse:account:other_login')
  assert.equal(said(plan(accountScreen({ now: LOGIN_B, copyTo: LOGIN_C, at: 2 }))), 'refuse:account:no_copy_row')
  assert.equal(said(plan(confirmScreen({ to: LOGIN_C, at: 0 }))), 'refuse:copy:other_login')
})

test('a login that only starts like the wanted one is another login', () => {
  const short = 'owner-b@example.co'
  assert.equal(said(plan(accountScreen({ at: 2 }), short)), 'refuse:account:other_login')
  assert.equal(said(plan(confirmScreen({ at: 0 }), short)), 'refuse:copy:other_login')
  assert.equal(said(plan(confirmScreen({ to: `${short}.uk`, at: 0 }), short)), 'refuse:copy:other_login')
})

test('no login known for this agent, or not one plain address: refused, whatever the screen says', () => {
  for (const login of [null, '', 'owner-b', 'owner b@example.com', 'owner-b@example.com\n']) {
    assert.equal(said(plan(accountScreen({ at: 2 }), login)), 'refuse:account:login_unknown', JSON.stringify(login))
    assert.equal(said(plan(confirmScreen({ at: 0 }), login)), 'refuse:copy:login_unknown', JSON.stringify(login))
  }
})

test('numbered rows are known, an extra option disables every key', () => {
  assert.equal(said(plan(accountScreen({ numbered: true, at: 2 }))), 'enter')
  assert.equal(said(plan(accountScreen({ numbered: true, at: 0 }))), 'down')
  const extra = accountOptions()
  extra.splice(1, 0, 'Something new in a later version')
  assert.deepEqual([0, 1, 2, 3, 4].map((at) => said(plan(accountScreen({ options: extra, at })))), Array(5).fill('refuse:account:incomplete_menu'))
})

test('a console with no glyph for the marker shows ">" at the start of the row, and it is read as the marker', () => {
  assert.deepEqual([0, 2].map((at) => said(plan(accountScreen({ marker: '>', at })))), ['down', 'enter'])
  assert.equal(said(plan(confirmScreen({ marker: '>', at: 0 }))), 'enter')
})

test('a Windows console: ">" is the marker, and the same ">" on the chat and the message box above the menu is not counted', () => {
  for (const glyph of ['→', '?', '>', '->', '\uFFFD', '']) {
    const looks = recordedLooks().map((look) => windowsScreen(look, glyph))
    assert.doesNotMatch(looks[0]!, /❯/)
    assert.match(looks[0]!, /^> an older message\n\n> \n/)
    assert.deepEqual(looks.map((look, i) => said(plan(look, RECORDED_LOGIN))), ['down', 'down', 'enter', 'up', 'enter'], JSON.stringify(glyph))
  }
  assert.equal(said(plan(windowsScreen(accountScreen({ at: -1 })))), 'refuse:account:no_marker')
  assert.equal(said(plan(`${windowsScreen(accountScreen({ at: 2 }))}\n\n> `)), 'none:quoted', 'a message box under the menu: the menu is a quote')
})

test('a complete framed menu with CRLF is readable, a missing footer is refused', () => {
  const framed = ['╭───────╮', ...accountScreen({ at: 2 }).split('\n').map((row) => `│${row.padEnd(70)}│`), '╰───────╯'].join('\r\n')
  assert.equal(said(plan(framed)), 'enter')
  assert.equal(said(plan(accountScreen({ at: 2, footer: null }))), 'refuse:account:incomplete_menu')
})

test('a marker that cannot be read is refused: none on the screen, or two', () => {
  assert.equal(said(plan(accountScreen({ at: -1 }))), 'refuse:account:no_marker')
  assert.equal(said(plan(accountScreen({ at: 2 }).replace('    Exit', '  ❯ Exit'))), 'refuse:account:two_markers')
  assert.equal(said(plan(confirmScreen({ at: -1 }))), 'refuse:copy:no_marker')
  // A marker on a row above the options is not the selection.
  assert.equal(said(plan(accountScreen({ at: -1 }).replace('  Started as', '❯ Started as'))), 'refuse:account:marker_elsewhere')
})

test('the wanted row must be there exactly once', () => {
  const twice = [...accountOptions(), accountOptions()[2]!]
  assert.equal(said(plan(accountScreen({ options: twice, at: 2 }))), 'refuse:account:two_copy_rows')
  assert.equal(said(plan(confirmScreen({ options: ['Continue', 'Continue'], at: 0 }))), 'refuse:copy:two_continue_rows')
  assert.equal(said(plan(confirmScreen({ options: ["Continue, and don't ask again", 'Go back'], at: 0 }))), 'refuse:copy:no_continue_row')
})

test('the login row must be there exactly once, under the heading', () => {
  assert.equal(said(plan(accountScreen({ at: 2 }).replace('Logged in as', 'Using'))), 'refuse:account:no_login_row')
  assert.equal(said(plan(accountScreen({ at: 2 }).replace('Started as', 'Logged in as'))), 'refuse:account:two_login_rows')
})

test('something dialog like under the footer is refused: the menu above it may not be the one that takes the key', () => {
  assert.equal(said(plan(accountScreen({ at: 2, below: ['', '  Do you want to proceed?', '  Esc to cancel'] }))), 'refuse:account:below_footer')
})

const RESTART = '[hoai] restart requested by the daemon; restarting claude to pick up the update...'
test('a dead frame is never answered: the last frame of a claude with a line of hoai under it plans no key', () => {
  assert.equal(said(plan(`${accountScreen({ at: 2 })}\n${RESTART}`)), 'refuse:account:hoai_line')
  assert.equal(said(plan(`${accountScreen({ at: 1 })}\n\n${RESTART}`)), 'refuse:account:hoai_line')
  assert.equal(said(plan(`${confirmScreen({ at: 0 })}\n${RESTART}`)), 'refuse:copy:hoai_line')
  assert.equal(said(plan(windowsScreen(`${accountScreen({ at: 2 })}\n${RESTART}`))), 'refuse:account:hoai_line')
  // a frame claude did not finish: no footer, and hoai's line under the rows
  assert.equal(said(plan(`${accountScreen({ at: 2, footer: null })}\n${RESTART}`)), 'refuse:account:hoai_line')
})

test('any row under the footer is another screen, as in the gate: the menu above it may not be the one that takes the key', () => {
  assert.equal(said(plan(accountScreen({ at: 2, below: ['', '  something else'] }))), 'refuse:account:below_footer')
  assert.equal(said(plan(confirmScreen({ at: 0, below: ['  Copying...'] }))), 'refuse:copy:below_footer')
  // empty rows under it are no rows
  assert.equal(said(plan(accountScreen({ at: 2, below: ['', '   ', ''] }))), 'enter')
})

test('a row the Windows console did not hand over (U+FFFD alone) is a row nobody read: from the heading down it gets no key, and the verdict says so', () => {
  const rows = accountScreen({ at: 2 }).split('\n')
  const heading = rows.map((row) => row.includes('belongs to another account')).lastIndexOf(true)
  const withUnread = (screen: string[], at: number) => [...screen.slice(0, at), '\ufffd', ...screen.slice(at)].join('\n')
  for (let at = heading + 1; at <= rows.length; at++) assert.equal(said(plan(withUnread(rows, at))), 'refuse:account:row_unread', `before row ${at}`)
  const confirm = confirmScreen({ at: 0 }).split('\n')
  for (let at = confirm.map((row) => row.includes('Copy this session to ')).lastIndexOf(true) + 1; at <= confirm.length; at++) assert.equal(said(plan(withUnread(confirm, at))), 'refuse:copy:row_unread', `after Copy, before row ${at}`)
  // The verdict names the reason and carries no word of the screen.
  assert.deepEqual(plan(withUnread(rows, heading + 1)), { act: 'refuse', gate: 'account', why: 'row_unread' })
  // Above the heading it is none of the menu's, but a key needs the whole pane known: no key there either.
  assert.equal(said(plan(withUnread(rows, heading))), 'refuse:account:incomplete_menu')
  // A sign in a row that was read is no such row (the arrow between two logins and the dot, as a console may hand them over).
  assert.equal(said(plan(windowsScreen(accountScreen({ at: 2 }), '\ufffd'))), 'enter')
})

test('a marker in the middle of a row counts too: a second one anywhere is two markers, and no key', () => {
  assert.equal(said(plan(accountScreen({ at: 2 }).replace('Exit Claude Code', 'Exit \u276f Claude Code'))), 'refuse:account:two_markers')
  assert.equal(said(plan(windowsScreen(accountScreen({ at: 2 })).replace('Change login', 'Change \u276f login'))), 'refuse:account:two_markers')
})

/**
 * After Continue a copy counts as done only once the session is seen to come up, as the gate does
 * after approval: the live footer row, or a message box (a drawn line, the
 * marker's row, a drawn line). A screen that only went away says nothing.
 */
test('the session is up by its live footer row or its message box, and by nothing else', () => {
  const line = '\u2500'.repeat(40)
  assert.equal(sessionUp(CHAT), true)
  assert.equal(sessionUp(`${CHAT}\nCopy this session to your current account?`), false)
  assert.equal(sessionUp(`bypass permissions on\nThis session belongs to another account`), false)
  assert.equal(sessionUp(`${accountScreen()}\n${CHAT}`), true)
  assert.equal(sessionUp(windowsScreen(CHAT)), true, 'the Windows marker in the box')
  assert.equal(sessionUp(`  \u25cf Done.\n\n  \u23f5\u23f5 bypass permissions on (shift+tab to cycle)`), true)
  assert.equal(sessionUp(['', line, '\u276f a half typed message', line, '  ? for shortcuts'].join('\n')), true)
  for (const text of [
    '',
    '   \n\n  ',
    accountScreen({ at: 2 }),
    confirmScreen({ at: 0 }),
    windowsScreen(accountScreen({ at: 2 })),
    `${line}\n\n${line}`,
    `${line}\n\u276f \n  ? for shortcuts`,
    `\u276f \n${line}`,
    `  Copying the session...\n  the words bypass permissions on, inside a row`,
    `${line}\nnot a marker row\n${line}`,
    '-'.repeat(40) + '\n\u276f \n' + '-'.repeat(40),
  ])
    assert.equal(sessionUp(text), false, JSON.stringify(text))
  assert.equal(sessionUp(undefined as never), false)
})

test('the same words quoted in a chat are no screen: the message box under them has the marker', () => {
  const quoted = (box: string[]) => `${accountScreen({ at: 2 })}\n\n● That is the screen the owner saw.\n\n${box.join('\n')}`
  assert.equal(said(plan(quoted(['❯ ']))), 'none:quoted')
  assert.equal(said(plan(quoted(['> ']))), 'none:quoted')
  assert.equal(said(plan(quoted(['❯ a half typed message']))), 'none:quoted')
  assert.equal(said(plan(`${accountScreen({ at: 2, footer: null })}\n\n❯ `)), 'none:quoted')
  assert.equal(said(plan(`  > This session belongs to another account, said the owner. Copy to ${LOGIN_B} and continue\n\n❯ `)), 'none:no_account_screen')
  assert.equal(said(plan('● This session belongs to another account\n\n  That is what it says.\n\n❯ ')), 'none:quoted')
})

test('an ordinary chat and an empty screen are no account screen', () => {
  assert.equal(said(plan(CHAT)), 'none:no_account_screen')
  assert.equal(said(plan('')), 'none:no_account_screen')
  assert.equal(said(plan(undefined as never)), 'none:no_account_screen')
})

test('"so nothing was sent" is named, and no key is planned: the screen opens only with the next message', () => {
  const held = `  This session belongs to another account, so nothing was sent. Send a message to choose which account to use.\n\n❯ `
  assert.equal(said(plan(held)), 'none:nothing_sent')
})

test('two overlapping menus cannot authorize a key, even when the last heading is readable', () => {
  assert.equal(said(plan(accountScreen({ at: 0, above: accountScreen({ at: 2, footer: null }).split('\n') }))), 'refuse:account:incomplete_menu')
  assert.equal(said(plan(`${accountScreen({ at: 2 })}\n${confirmScreen({ at: 0 })}`)), 'refuse:copy:incomplete_menu')
  assert.equal(plan(`${accountScreen({ at: 2 })}\n${confirmScreen({ at: 0 })}`).gate, 'copy', 'the screen after Copy painted under the first one')
})

test('over every marker position on every screen, Enter is planned only on a row that reads exactly the wanted option', () => {
  const extra = [...accountOptions(), 'Something new', 'Continue']
  let enters = 0
  for (const numbered of [false, true]) {
    for (const marker of ['❯', '>']) {
      for (let at = -1; at < extra.length; at++) {
        assert.notEqual(plan(accountScreen({ options: extra, at, numbered, marker })).act, 'press')
        const account = plan(accountScreen({ at, numbered, marker }))
        assert.equal(account.key === 'enter', at === 2, `account ${at}`)
        const options = ['Go back', "Continue, and don't ask again", 'Exit Claude Code', 'Change login', 'Continue']
        assert.notEqual(plan(confirmScreen({ options, at: Math.min(at, 4), numbered, marker })).act, 'press')
        const confirm = plan(confirmScreen({ at, numbered, marker }))
        assert.equal(confirm.key === 'enter', at === 0, `confirm ${at}`)
        for (const p of [account, confirm]) assert.ok(p.act !== 'press' || ['up', 'down', 'enter'].includes(p.key), 'never another key')
        enters += Number(account.key === 'enter') + Number(confirm.key === 'enter')
      }
    }
  }
  assert.ok(enters > 0, 'the loop met the wanted rows')
})

test('"your current account" in place of a login (an agent with its own config folder) is refused: there is no login to compare', () => {
  const said3 = said(plan(accountScreen({ now: 'your current account', options: ['Exit Claude Code', 'Change login', 'Copy to your current account and continue'], at: 2 })))
  assert.equal(said3, 'refuse:account:other_login')
})

test('a refusal carries no screen content', () => {
  const result = plan(accountScreen({ now: LOGIN_C, below: ['private content'] }))
  assert.deepEqual(result, { act: 'refuse', gate: 'account', why: 'below_footer' })
})

test('the rules touch nothing: no import, no clock, no file, no process', () => {
  const source = readFileSync(new URL('../lib/account-screen.mjs', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /^import |require\(|process\.|Date\.|readFile|fetch\(/m)
})

test('a matching login and a prior Enter never substitute for owner approval', () => {
  for (const text of [accountScreen(), accountScreen({ at: 2 }), confirmScreen({ at: 0 })]) {
    for (const led of [false, true]) {
      const unapproved = { login: LOGIN_B, led }
      assert.notEqual(planAccountScreen(text, unapproved).act, 'press')
    }
  }
})

test('wrapped and clipped account frames above or below a composer respect screen order', () => {
  for (const frame of [
    accountScreen().replace('to another', 'to\nanother'),
    confirmScreen().replace('session to', 'session\nto'),
    'This session belongs', 'Copy this session', 'Started as another',
    recordedLooks().at(-1)!.split('\n').slice(-7).join('\n'),
  ]) {
    const pane = CHAT + '\n' + frame
    assert.equal(sessionUp(pane), false)
    assert.ok(accountScreenInfo(pane))
    assert.notEqual(plan(pane).act, 'press')
    assert.equal(sessionUp(frame + '\n' + CHAT), true)
    assert.equal(accountScreenInfo(frame + '\n' + CHAT), null)
  }
})

test('the first words or a lone marked option under an old chat keep the stop', () => {
  for (const fragment of ['This session', 'Copy this', 'Started as', '  ❯ Continue', '> 1. Continue', ' ❯ Copy to']) {
    const pane = CHAT + '\n' + fragment
    assert.equal(sessionUp(pane), false, fragment)
    assert.deepEqual(accountScreenInfo(pane), { from: null, to: null })
    assert.notEqual(plan(pane).act, 'press')
    assert.equal(sessionUp(fragment + '\n' + CHAT), true)
  }
})

test('a later live footer retires a previous question even without the menu footer', () => {
  for (const footer of [null, 'enter to confirm']) {
    const pane = accountScreen({ at: 2, footer }) + '\n  ⏵⏵ bypass permissions on (shift+tab to cycle)'
    assert.equal(sessionUp(pane), true)
    assert.equal(accountScreenInfo(pane), null)
    assert.equal(plan(pane).act, 'none')
  }
})

test('round 4 a card requires all visible rows, including every last cell of the recorded menus', async () => {
  const { canOfferAccountCopy } = await import('../lib/account-screen.mjs')
  for (const frame of recordedLooks()) {
    const cells = Array.from(frame.trim())
    assert.ok(canOfferAccountCopy(frame, RECORDED_LOGIN))
    for (let i = 1; i < cells.length; ++i) {
      assert.equal(canOfferAccountCopy(cells.slice(0, i).join(''), RECORDED_LOGIN), false, 'cut ' + i)
    }
    for (const bad of ['▔\n' + frame, 'unrecognized\n' + frame, frame + '\n▔', frame + '\n中', frame + '\n' + frame]) {
      assert.equal(canOfferAccountCopy(bad, RECORDED_LOGIN), false)
    }
  }
  for (const frame of [accountScreen(), confirmScreen()]) {
    for (const row of frame.split('\n').filter(r => r.trim())) {
      assert.equal(canOfferAccountCopy(frame.replace(row, 'unrecognized'), LOGIN_B), false, row)
    }
  }
})

test('round 4 a clipped rule or a new cell in the context disables a complete menu', () => {
  for (const frame of recordedLooks()) {
    assert.notEqual(plan(frame.replace('▔', ''), RECORDED_LOGIN).act, 'press')
    assert.notEqual(plan(windowsScreen(frame).replace('older', '▔'), RECORDED_LOGIN).act, 'press')
  }
  assert.notEqual(plan(accountScreen().replace('▔', '')).act, 'press')
})

// -- round 6 (rvacctscreen5 K4, K7, M3, M4): the console and framed reads and the wrapped words, through the
// pure function, so they run on every computer (test/win32-account-screen.console.test.ts runs only on Windows)

/** The recorded looks with row `at` (an index into the look's rows) replaced. */
const lookWith = (look: string, at: number, row: string) => look.split('\n').map((old, i) => (i === at ? row : old)).join('\n')
const headingOf = (rows: string[]) => rows.findIndex((row) => /^  (?:This session belongs|Copy this session to )/.test(row))

test('round 6 K4: a console read has a blank row where the menu\'s rule is drawn, right above the heading; any other row there and no key', () => {
  for (const [n, look] of recordedLooks().entries()) {
    const con = windowsScreen(look)
    const rows = con.split('\n')
    const h = headingOf(rows)
    assert.ok(h > 0 && rows[h - 1]!.trim() === '', `look ${n}: a console draws the rule as blanks`)
    assert.equal(plan(con, RECORDED_LOGIN).act, 'press', `look ${n}, the control`)
    for (const row of ['  ● Done.', '> fix the build', '  ⎿  Read 3 files', '✻ Worked for 1m 12s', '  an older reply wrapped here']) {
      assert.equal(plan(lookWith(con, h - 1, row), RECORDED_LOGIN).why, 'incomplete_menu', `look ${n}: ${row}`)
    }
  }
})

test('round 6 K7: a framed read is taken out of its frame only when every row between its corners is inside it', () => {
  for (const [n, look] of recordedLooks().entries()) {
    for (const [kind, text] of [['tmux', look], ['console', windowsScreen(look)]] as const) {
      const inner = text.split('\n')
      const w = Math.max(...inner.map((row) => [...row].length)) + 2
      const framed = (open: number, left: string, right: string) => [`╭${'─'.repeat(w)}╮`,
        ...inner.map((row, i) => (i === open ? `${left}${row.padEnd(w)}${right}` : `│${row.padEnd(w)}│`)), `╰${'─'.repeat(w)}╯`].join('\n')
      assert.equal(plan(framed(-1, '│', '│'), RECORDED_LOGIN).act, 'press', `look ${n} ${kind}, the control`)
      const h = headingOf(inner)
      const marked = inner.findIndex((row) => /^  [❯>] /.test(row))
      for (const at of [h, h + 1, marked, inner.length - 1]) {
        for (const [left, right] of [[' ', ' '], [' ', '│'], ['│', ' '], ['|', '|']]) {
          assert.notEqual(plan(framed(at, left!, right!), RECORDED_LOGIN).act, 'press', `look ${n} ${kind}, row ${at}: ${left}${right}`)
        }
      }
    }
  }
})

test('round 6 M3 and M4: the confirm words wrapped onto a second row are read only under their own indent, exactly', () => {
  for (const n of [3, 4]) {
    const look = recordedLooks()[n]!
    const at = look.split('\n').indexOf('  account.')
    assert.ok(at > 0, `look ${n}: the recorded paragraph wraps onto "  account."`)
    assert.equal(plan(look, RECORDED_LOGIN).act, 'press', `look ${n}, the control`)
    for (const row of ['   account.', '    account.', 'x account.', '│ account.', ' xaccount.', ' account.', 'account.']) {
      assert.equal(plan(lookWith(look, at, row), RECORDED_LOGIN).why, 'incomplete_menu', `look ${n}: ${JSON.stringify(row)}`)
      assert.equal(plan(windowsScreen(lookWith(look, at, row)), RECORDED_LOGIN).why, 'incomplete_menu', `look ${n} on a console: ${JSON.stringify(row)}`)
    }
  }
})
