/**
 * lib/account-screen.mjs: the pure rules for Claude Code's "This session belongs to another account"
 * screen and the screen after it, read as rows (a Windows console, a tmux pane).
 *
 * The rule, the same on every computer: move to "Copy to <login> and continue", then to "Continue",
 * one arrow at a time, and Enter only with the marker on that row; only when the login on the screen
 * is the one this computer's Claude uses now for the agent. Anything else is refused and named.
 *
 * Run: npx tsx --test test/account-screen.test.ts
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { accountScreenInfo, planAccountScreen, screenWords, sessionUp } from '../lib/account-screen.mjs'
import { CHAT, LOGIN_A, LOGIN_B, LOGIN_C, RECORDED_LOGIN, accountOptions, accountScreen, confirmScreen, recordedLooks, windowsScreen } from './helpers/account-screens'
import { expectBin, tclshBin } from './helpers/gate-expect'
import { scratchDir } from './helpers/scratch-dirs'

const plan = (text: string, led = false, login: string | null = LOGIN_B): any => planAccountScreen(text, { login, led })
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
  assert.deepEqual(looks.map((look, i) => said(plan(look, i > 2, RECORDED_LOGIN))), ['down', 'down', 'enter', 'up', 'enter'])
  assert.deepEqual(looks.map((look, i) => plan(look, i > 2, RECORDED_LOGIN).gate), ['account', 'account', 'account', 'copy', 'copy'])
  for (const [i, look] of looks.entries()) assert.equal(plan(look, i > 2, LOGIN_B).act, 'refuse', `look ${i} with another login`)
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
  assert.deepEqual([1, 0].map((at) => said(plan(confirmScreen({ at }), true))), ['up', 'enter'])
  assert.equal(said(plan(confirmScreen({ options: ['Go back', 'Continue'], at: 0 }), true)), 'down')
  assert.equal(said(plan(confirmScreen({ mark: '', at: 0 }), true)), 'enter', 'with no question mark after the login it is the same heading')
})

test('the screen after Copy is answered only when the last Enter was on Copy: met on its own it is refused', () => {
  assert.equal(said(plan(confirmScreen({ at: 0 }), false)), 'refuse:copy:not_led')
})

test('another login on the screen is refused: the one it is logged in as, and the one Copy names', () => {
  assert.equal(said(plan(accountScreen({ now: LOGIN_C, at: 2 }))), 'refuse:account:other_login')
  assert.equal(said(plan(accountScreen({ now: LOGIN_B, copyTo: LOGIN_C, at: 2 }))), 'refuse:account:no_copy_row')
  assert.equal(said(plan(confirmScreen({ to: LOGIN_C, at: 0 }), true)), 'refuse:copy:other_login')
})

test('a login that only starts like the wanted one is another login', () => {
  const short = 'owner-b@example.co'
  assert.equal(said(plan(accountScreen({ at: 2 }), false, short)), 'refuse:account:other_login')
  assert.equal(said(plan(confirmScreen({ at: 0 }), true, short)), 'refuse:copy:other_login')
  assert.equal(said(plan(confirmScreen({ to: `${short}.uk`, at: 0 }), true, short)), 'refuse:copy:other_login')
})

test('no login known for this agent, or not one plain address: refused, whatever the screen says', () => {
  for (const login of [null, '', 'owner-b', 'owner b@example.com', 'owner-b@example.com\n']) {
    assert.equal(said(plan(accountScreen({ at: 2 }), false, login)), 'refuse:account:login_unknown', JSON.stringify(login))
    assert.equal(said(plan(confirmScreen({ at: 0 }), true, login)), 'refuse:copy:login_unknown', JSON.stringify(login))
  }
})

test('numbered rows and a row this rule has not seen change nothing: the wanted row is found by its own words', () => {
  assert.equal(said(plan(accountScreen({ numbered: true, at: 2 }))), 'enter')
  assert.equal(said(plan(accountScreen({ numbered: true, at: 0 }))), 'down')
  const extra = accountOptions()
  extra.splice(1, 0, 'Something new in a later version')
  assert.deepEqual([0, 1, 2, 3, 4].map((at) => said(plan(accountScreen({ options: extra, at })))), ['down', 'down', 'down', 'enter', 'up'])
})

test('a console with no glyph for the marker shows ">" at the start of the row, and it is read as the marker', () => {
  assert.deepEqual([0, 2].map((at) => said(plan(accountScreen({ marker: '>', at })))), ['down', 'enter'])
  assert.equal(said(plan(confirmScreen({ marker: '>', at: 0 }), true)), 'enter')
})

test('a Windows console: ">" is the marker, and the same ">" on the chat and the message box above the menu is not counted', () => {
  for (const glyph of ['→', '?', '>', '->', '\uFFFD', '']) {
    const looks = recordedLooks().map((look) => windowsScreen(look, glyph))
    assert.doesNotMatch(looks[0]!, /❯/)
    assert.match(looks[0]!, /^> an older message\n\n> \n/)
    assert.deepEqual(looks.map((look, i) => said(plan(look, i > 2, RECORDED_LOGIN))), ['down', 'down', 'enter', 'up', 'enter'], JSON.stringify(glyph))
  }
  assert.equal(said(plan(windowsScreen(accountScreen({ at: -1 })))), 'refuse:account:no_marker')
  assert.equal(said(plan(`${windowsScreen(accountScreen({ at: 2 }))}\n\n> `)), 'none:quoted', 'a message box under the menu: the menu is a quote')
})

test('a frame around the screen, CRLF rows and a missing footer are the same screen', () => {
  const framed = ['╭───────╮', ...accountScreen({ at: 2 }).split('\n').map((row) => `│${row.padEnd(70)}│`), '╰───────╯'].join('\r\n')
  assert.equal(said(plan(framed)), 'enter')
  assert.equal(said(plan(accountScreen({ at: 2, footer: null }))), 'enter')
})

test('a marker that cannot be read is refused: none on the screen, or two', () => {
  assert.equal(said(plan(accountScreen({ at: -1 }))), 'refuse:account:no_marker')
  assert.equal(said(plan(accountScreen({ at: 2 }).replace('    Exit', '  ❯ Exit'))), 'refuse:account:two_markers')
  assert.equal(said(plan(confirmScreen({ at: -1 }), true)), 'refuse:copy:no_marker')
  // A marker on a row above the options is not the selection.
  assert.equal(said(plan(accountScreen({ at: -1 }).replace('  Started as', '❯ Started as'))), 'refuse:account:marker_elsewhere')
})

test('the wanted row must be there exactly once', () => {
  const twice = [...accountOptions(), accountOptions()[2]!]
  assert.equal(said(plan(accountScreen({ options: twice, at: 2 }))), 'refuse:account:two_copy_rows')
  assert.equal(said(plan(confirmScreen({ options: ['Continue', 'Continue'], at: 0 }), true)), 'refuse:copy:two_continue_rows')
  assert.equal(said(plan(confirmScreen({ options: ["Continue, and don't ask again", 'Go back'], at: 0 }), true)), 'refuse:copy:no_continue_row')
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
  assert.equal(said(plan(`${confirmScreen({ at: 0 })}\n${RESTART}`, true)), 'refuse:copy:hoai_line')
  assert.equal(said(plan(windowsScreen(`${accountScreen({ at: 2 })}\n${RESTART}`))), 'refuse:account:hoai_line')
  // a frame claude did not finish: no footer, and hoai's line under the rows
  assert.equal(said(plan(`${accountScreen({ at: 2, footer: null })}\n${RESTART}`)), 'refuse:account:hoai_line')
})

test('any row under the footer is another screen, as in the gate: the menu above it may not be the one that takes the key', () => {
  assert.equal(said(plan(accountScreen({ at: 2, below: ['', '  something else'] }))), 'refuse:account:below_footer')
  assert.equal(said(plan(confirmScreen({ at: 0, below: ['  Copying...'] }), true)), 'refuse:copy:below_footer')
  // empty rows under it are no rows
  assert.equal(said(plan(accountScreen({ at: 2, below: ['', '   ', ''] }))), 'enter')
})

test('a marker in the middle of a row counts too: a second one anywhere is two markers, and no key', () => {
  assert.equal(said(plan(accountScreen({ at: 2 }).replace('Exit Claude Code', 'Exit \u276f Claude Code'))), 'refuse:account:two_markers')
  assert.equal(said(plan(windowsScreen(accountScreen({ at: 2 })).replace('Change login', 'Change \u276f login'))), 'refuse:account:two_markers')
})

/**
 * After Continue a copy counts as done only once the session is seen to come up, as the gate does
 * (lib/gate-block.tcl hoai_copy_shown): the live footer row, or a message box (a drawn line, the
 * marker's row, a drawn line). A screen that only went away says nothing.
 */
test('the session is up by its live footer row or its message box, and by nothing else', () => {
  const line = '\u2500'.repeat(40)
  assert.equal(sessionUp(CHAT), true)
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

test('an older account screen above the one that is up does not count: the last heading is read', () => {
  assert.equal(said(plan(accountScreen({ at: 0, above: accountScreen({ at: 2, footer: null }).split('\n') }))), 'down')
  assert.equal(said(plan(`${accountScreen({ at: 2 })}\n${confirmScreen({ at: 0 })}`, true)), 'enter')
  assert.equal(plan(`${accountScreen({ at: 2 })}\n${confirmScreen({ at: 0 })}`, true).gate, 'copy', 'the screen after Copy painted under the first one')
})

test('over every marker position on every screen, Enter is planned only on a row that reads exactly the wanted option', () => {
  const extra = [...accountOptions(), 'Something new', 'Continue']
  let enters = 0
  for (const numbered of [false, true]) {
    for (const marker of ['❯', '>']) {
      for (let at = -1; at < extra.length; at++) {
        const account = plan(accountScreen({ options: extra, at, numbered, marker }))
        assert.equal(account.key === 'enter', at === 2, `account ${at}`)
        const options = ['Go back', "Continue, and don't ask again", 'Exit Claude Code', 'Change login', 'Continue']
        const confirm = plan(confirmScreen({ options, at: Math.min(at, 4), numbered, marker }), true)
        assert.equal(confirm.key === 'enter', Math.min(at, 4) === 4, `confirm ${at}`)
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

test('the words of a refused screen name no login and stay on one line', () => {
  const words = screenWords(accountScreen({ now: LOGIN_C }))
  assert.match(words, /^This session belongs to another account Started as <login> Logged in as <login> Exit Claude Code /)
  assert.doesNotMatch(words, /@|\n|"/)
  assert.equal(screenWords(CHAT), '')
  assert.ok(screenWords(accountScreen({ options: Array.from({ length: 90 }, (_, i) => `row ${i}`) })).length <= 400)
  assert.equal(plan(accountScreen({ now: LOGIN_C })).words, words, 'the refusal carries them')
})

/**
 * The start up gate on macOS and Linux has the same rule in Tcl (lib/gate-block.tcl, hoai_account_plan
 * {gate rows login led saved}): Windows has no expect, so this file is its reader there. Both are asked
 * about the same screens here, under expect or a plain tclsh (Git for Windows has one), and must plan the
 * same key. Where they differ, the list says so, both ways.
 */
const CURRENT = 'your current account'
test('the gate in Tcl and this reader agree: every screen the gate answers gets the same key here, and what only one of them answers is listed', async (t) => {
  const bin = expectBin ?? tclshBin
  if (!bin) return t.skip('no expect and no tclsh here')
  const looks = recordedLooks()
  const current = accountScreen({ now: CURRENT, options: accountOptions(CURRENT).slice(0, 3), at: 2 })
  const cases: Array<{ name: string; text: string; led?: boolean; login?: string; saved?: boolean; chose?: string }> = [
    ...looks.map((text, i) => ({ name: `recorded ${i}`, text, led: i > 2, login: RECORDED_LOGIN })),
    ...looks.map((text, i) => ({ name: `recorded ${i}, another login`, text, led: i > 2 })),
    ...[-1, 0, 1, 2, 3].map((at) => ({ name: `account, marker ${at}`, text: accountScreen({ at }) })),
    ...[-1, 0, 1].map((at) => ({ name: `confirm, marker ${at}`, text: confirmScreen({ at }), led: true })),
    { name: 'confirm, nobody led to it', text: confirmScreen({ at: 0 }) },
    { name: 'logged in as another', text: accountScreen({ now: LOGIN_C, at: 2 }) },
    { name: 'copy to another', text: accountScreen({ copyTo: LOGIN_C, at: 2 }) },
    { name: 'confirm for another', text: confirmScreen({ to: LOGIN_C, at: 0 }), led: true },
    { name: 'two markers', text: accountScreen({ at: 2 }).replace('    Exit', '  ❯ Exit') },
    { name: 'no login row', text: accountScreen({ at: 2 }).replace('Logged in as', 'Using') },
    { name: 'copy twice', text: accountScreen({ options: [...accountOptions(), accountOptions()[2]!], at: 2 }) },
    { name: 'quoted in a chat', text: `${accountScreen({ at: 2 })}\n\n❯ ` },
    { name: 'a footer that says cancel', text: accountScreen({ at: 2, footer: 'Enter to confirm · Esc to cancel' }) },
    { name: 'no footer', text: accountScreen({ at: 2, footer: null }) },
    { name: 'numbered', text: accountScreen({ at: 2, numbered: true }) },
    { name: 'a row more', text: accountScreen({ at: 2, options: ['Exit Claude Code', 'New', ...accountOptions().slice(1)] }) },
    { name: 'the Windows marker', text: windowsScreen(accountScreen({ at: 2 })) },
    // main's second form: answered there for a saved account HOAI chose, never here (REPORT: no login to compare)
    { name: 'your current account, saved', text: current, saved: true },
    { name: 'your current account, not saved', text: current },
    { name: 'its confirm, saved', text: confirmScreen({ to: CURRENT, at: 0 }), led: true, saved: true, chose: CURRENT },
    // the last frame of a claude that hoai is starting again: one row more is another screen
    { name: 'a dead frame', text: `${accountScreen({ at: 2 })}\n[hoai] restart requested by the daemon; restarting claude to pick up the update...` },
  ]
  const block = readFileSync(new URL('../lib/gate-block.tcl', import.meta.url), 'utf8')
  const planAt = block.indexOf('proc hoai_account_plan')
  const dir = scratchDir('hoai-account-parity-')
  const tcl = [...(expectBin ? ['log_user 0'] : []), block.slice(block.indexOf('set hoai_gap '), block.indexOf('\n}\n', planAt) + 3), `set out [open {${join(dir, 'out.txt')}} w]`]
  cases.forEach(({ text, led = false, login = LOGIN_B, saved = false, chose = login }, i) => {
    writeFileSync(join(dir, `${i}.txt`), `\x1b[H${text.replace(/\n/g, '\r\n')}`)
    tcl.push(`set f [open {${join(dir, `${i}.txt`)}}]`, 'fconfigure $f -encoding utf-8 -translation lf', 'lassign [hoai_shown [read $f]] gate rows', 'close $f')
    // `led`: the account the gate chose on the account screen, "" when it led to no confirm screen
    tcl.push(`puts $out "$gate [expr {$gate in {account copy} ? [hoai_account_plan $gate $rows {${login}} {${led ? chose : ''}} ${saved ? 1 : 0}] : {none}}]"`)
  })
  writeFileSync(join(dir, 'ask.tcl'), [...tcl, 'close $out'].join('\n'))
  const ran = spawnSync(bin, expectBin ? ['-f', join(dir, 'ask.tcl')] : [join(dir, 'ask.tcl')], { encoding: 'utf8', timeout: 60_000 })
  assert.equal(ran.status, 0, ran.stderr)
  const gate = readFileSync(join(dir, 'out.txt'), 'utf8').split(/\r?\n/)
  const onlyHere: string[] = []
  const onlyThere: string[] = []
  let same = 0
  cases.forEach(({ name, text, led = false, login = LOGIN_B }, i) => {
    // a Tcl list: a name with spaces comes in braces
    const [, screen, at, account] = /^(\w*) answer (\d) \{?([^{}]+)\}?$/.exec(gate[i]!) ?? []
    const here = plan(text, led, login)
    if (screen === undefined) {
      if (here.act === 'press') onlyHere.push(name)
      return
    }
    if (account === CURRENT) {
      onlyThere.push(name)
      assert.equal(here.act, 'refuse', `${name}: this reader answers no "${CURRENT}"`)
      return
    }
    assert.equal(account, login, `${name}: the gate answers for the login only`)
    const want = screen === 'account' ? 2 : 0
    assert.deepEqual([here.gate, here.key], [screen, Number(at) === want ? 'enter' : Number(at) < want ? 'down' : 'up'], `${name}: the gate says "${gate[i]}"`)
    same += 1
  })
  assert.ok(same >= 11, `${same} screens answered by both: ${gate.join(' | ')}`)
  // Wider on purpose: a later version's extra row, a number before a row, and the marker a Windows console shows.
  assert.deepEqual(onlyHere, ['numbered', 'a row more', 'the Windows marker'])
  // Stricter on purpose: the form with no login on it, saved account or not.
  assert.deepEqual(onlyThere, ['your current account, saved', 'its confirm, saved'])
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
