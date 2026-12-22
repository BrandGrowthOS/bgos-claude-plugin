/**
 * The old chat question on Windows: bin/win32-accept-dev-channels.ps1 after the dev channels gate, on FAKES only.
 *
 * An agent that comes back to a long, old chat is asked about it right after the gate: "Resume from summary" on a
 * session that is big, "Resume this conversation?" on one that would use much of the usage limit. Recorded on Linux
 * with Claude Code 2.1.351 to 2.1.354 (test/fixtures/old-chat-questions.json). The helper presses ONE Enter on it, and
 * only on a screen that reads the recorded words whole: the marker on the row that keeps the chat, the other option
 * under it, the footer last.
 *
 * Nothing here starts PowerShell. The helper's own words and patterns are read out of the .ps1, and the question
 * screens are the recorded paints laid out by the check's terminal model (scripts/helper-check-questions.mjs
 * screenRows), read as the helper reads a console. `oldChatShown` and `answerOldChat` below are copies of the helper's
 * OldChatShown and AnswerOldChat in JavaScript, step for step: those copies, not PowerShell, are what these tests run,
 * and each is held to the helper's own text line for line, so neither function can change without its copy. The real
 * console run is test/win32-gate-helper.console.test.ts, on Windows.
 */

import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import * as questionsModule from '../scripts/helper-check-questions.mjs'
import { oldChatFrames } from './helpers/old-chat-frames'

type Piece = { t: number; text: string }
type Walk = { version: string; question: 'summary' | 'conversation'; afterWarning: boolean; asksAt: number; size: number[]; keys: string[]; parts: Piece[][] }
type Form = { name: string; keep: string; next: string; under: string; heading: string }

const { screenRows, paintedBy }: any = questionsModule
const src = readFileSync(new URL('../bin/win32-accept-dev-channels.ps1', import.meta.url), 'utf8')
/** The helper without its comments. */
const code = src
  .split('\n')
  .filter((line) => !line.trimStart().startsWith('#'))
  .join('\n')
const oldChat: Record<string, Walk> = JSON.parse(readFileSync(new URL('./fixtures/old-chat-questions.json', import.meta.url), 'utf8')).starts
const checkStarts: Record<string, Walk> = JSON.parse(readFileSync(new URL('./fixtures/helper-check-questions.json', import.meta.url), 'utf8')).starts
const afterWarning = Object.entries(oldChat).filter(([, walk]) => walk.afterWarning)

/** The body of one function of the helper, up to the brace that closes it at the start of a line. */
function body(name: string): string {
  const at = code.indexOf(`function ${name}`)
  assert.ok(at >= 0, `the helper has ${name}`)
  return code.slice(at, code.indexOf('\n}', at) + 2)
}

/** A single quoted PowerShell string out of `text` where `before` stands right ahead of it. */
function quoted(text: string, before: string): string {
  const at = text.indexOf(`${before}'`)
  assert.ok(at >= 0, `the helper has ${before}'...'`)
  const from = at + before.length + 1
  return text.slice(from, text.indexOf("'", from))
}

const ROWS_RE = new RegExp(quoted(body('ScreenRows'), '[regex]::Replace($line, '), 'g')
const FOOT_RE = new RegExp(quoted(body('OldChatShown'), '-cnotmatch '))
const MARK_RE = new RegExp(quoted(body('OldChatShown'), '-cmatch '))
const STRIP_RE = new RegExp(quoted(body('OldChatShown'), '-creplace '))
const FORMS: Form[] = [...code.matchAll(/@\{ name = '([^']*)'; keep = '([^']*)'; next = '([^']*)'; under = '((?:[^']|'')*)'; heading = '([^']*)' \}/g)].map((m) => ({
  name: m[1]!,
  keep: m[2]!,
  next: m[3]!,
  under: m[4]!.replaceAll("''", "'"),
  heading: m[5]!,
}))
/** The marker words of the gate itself, and how long the helper watches for the question: its own defaults. */
const GATE_MARKER = quoted(code, '[string]$Marker = ')
const WATCH_SECONDS = Number(/\[int\]\$OldChatSeconds = (\d+)/.exec(code)?.[1])

/** The helper's ScreenRows: what a console's rows read as. */
const consoleRows = (rows: string[]) => rows.map((row) => row.replace(ROWS_RE, ' ').trim()).filter(Boolean)
/** The last row the marker opens, as OldChatShown finds it, or -1. */
function lastMarked(rows: string[]): number {
  let at = -1
  rows.forEach((row, i) => {
    if (MARK_RE.test(row)) at = i
  })
  return at
}

/** The helper's OldChatShown, step for step. */
function oldChatShown(rows: string[]): string {
  const n = rows.length
  if (n < 3 || !FOOT_RE.test(rows[n - 1]!)) return ''
  const at = lastMarked(rows)
  if (at < 1 || at + 2 > n - 1) return ''
  const words = rows[at]!.replace(STRIP_RE, '')
  for (const form of FORMS) {
    if (words !== form.keep) continue
    const next = rows[at + 1]!
    if (next !== form.next && !next.startsWith(`${form.next} `)) continue
    if (at + 2 < n - 1 && rows.slice(at + 1, n - 1).join(' ') !== form.under) continue
    if (form.heading && !rows.slice(0, at).includes(form.heading)) continue
    return form.name
  }
  return ''
}

type Look = { rows: string[]; running?: boolean }
/** The helper's AnswerOldChat, step for step, on a console that shows `look(ms, enters)` at each moment of a clock that
 *  only its sleeps move: when it pressed Enter, what it logged, and how long it watched. */
function answerOldChat(look: (ms: number, enters: number) => Look): { enters: number[]; log: string[]; ms: number } {
  const enters: number[] = []
  const log: string[] = []
  let ms = 0
  const until = WATCH_SECONDS * 1000
  const done = () => ({ enters, log, ms })
  let gone = false
  let seen = ''
  while (ms < until) {
    ms += 500
    const now = look(ms, enters.length)
    if (now.running === false) return done()
    const text = now.rows.join('\n')
    if (text.includes(GATE_MARKER)) {
      if (gone) {
        log.push('old chat: the gate is on screen again, a relaunch')
        return done()
      }
      continue
    }
    gone = true
    const rows = consoleRows(now.rows)
    const form = oldChatShown(rows)
    if (!form) {
      seen = ''
      if (rows.length && rows[rows.length - 1]!.includes('bypass permissions on')) return done()
      continue
    }
    if (form !== seen) {
      seen = form
      continue
    }
    enters.push(ms)
    log.push(`old chat answered: ${form}`)
    return done()
  }
  log.push(`old chat: none answered in ${WATCH_SECONDS} s`)
  return done()
}

/** The console rows a start shows once part `n` is painted, or a part painted only up to its piece `upTo`. */
function shown(walk: Walk, n: number, upTo?: number): string[] {
  const parts = upTo === undefined ? walk.parts : [...walk.parts.slice(0, n), walk.parts[n]!.slice(0, upTo)]
  return consoleRows(screenRows(paintedBy(parts, n), walk.size))
}

test('the helper reads the two old chat forms of the recordings, and every word it matches is read out of the helper itself', () => {
  assert.deepEqual(FORMS, [
    { name: 'summary', keep: '1. Resume from summary (instant, recommended)', next: '2. Resume full session as-is', under: "2. Resume full session as-is 3. Don't ask again", heading: '' },
    { name: 'conversation', keep: '1. Resume', next: '2. Start a new conversation', under: '2. Start a new conversation Claude can look this one up if you refer to it later', heading: 'Resume this conversation?' },
  ])
  assert.equal(String(FOOT_RE), String(/^[Ee]nter to confirm( |$)/))
  assert.equal(String(MARK_RE), String(/^(\u276f|>)( |$)/))
  for (const [name, walk] of afterWarning) {
    assert.equal(oldChatShown(shown(walk, walk.asksAt)), walk.question, `${name}: ${shown(walk, walk.asksAt).slice(-5).join(' | ')}`)
    // The row it leaves the marker on is the one that keeps the chat (the check's own reading, KEEPS_CHAT in
    // test/gate-block.test.ts), and the gate is gone from the screen by then, as the helper's watch waits for.
    const rows = shown(walk, walk.asksAt)
    assert.equal(rows[lastMarked(rows)]!.replace(STRIP_RE, ''), walk.question === 'summary' ? '1. Resume from summary (instant, recommended)' : '1. Resume')
    assert.equal(paintedBy(walk.parts, walk.asksAt).length > 0, true)
    assert.equal(screenRows(paintedBy(walk.parts, walk.asksAt), walk.size).some((row: string) => row.includes('Loading development channels')), false, name)
  }
  assert.deepEqual(
    [...new Set(afterWarning.map(([, walk]) => walk.version))].sort(),
    ['2.1.351', '2.1.352', '2.1.353', '2.1.354'],
  )
})

test('nothing but the whole question: not the gate, not a question painted half, not the session after it, not the account or limit screens', () => {
  for (const [name, walk] of afterWarning) {
    assert.equal(oldChatShown(shown(walk, 0)), '', `${name}: the gate`)
    const pieces = walk.parts[walk.asksAt]!.length
    for (let upTo = 0; upTo < pieces; upTo++) {
      const form = oldChatShown(shown(walk, walk.asksAt, upTo))
      assert.ok(form === '' || form === walk.question, `${name}, ${upTo} of ${pieces} pieces: ${form}`)
    }
    assert.equal(oldChatShown(shown(walk, walk.parts.length - 1)), '', `${name}: the session`)
  }
  for (const name of ['account', 'channels', 'limit']) {
    const walk = checkStarts[name]!
    for (let n = 0; n < walk.parts.length; n++) assert.equal(oldChatShown(shown(walk, n)), '', `${name}, part ${n}`)
  }
})

test('never a row by its number: other words on the marked row, the rows flipped, the marker one row down, no heading or no footer get no Enter', () => {
  const conversation = shown(oldChat['conversation-after-warning-2.1.354']!, 1)
  const summary = shown(oldChat['summary-after-warning-2.1.354']!, 1)
  const edit = (rows: string[], change: (rows: string[], at: number) => void) => {
    const copy = [...rows]
    change(copy, lastMarked(copy))
    return copy
  }
  assert.equal(oldChatShown(conversation), 'conversation')
  assert.equal(oldChatShown(summary), 'summary')
  // "1." is there, the words are not: nothing.
  assert.equal(oldChatShown(edit(conversation, (rows, i) => (rows[i] = '\u276f 1. Continue'))), '')
  assert.equal(oldChatShown(edit(summary, (rows, i) => (rows[i] = '\u276f 1. Resume full session as-is'))), '')
  // A later Claude Code that put "Start a new conversation" first: the marker on row 1 drops the chat.
  assert.equal(
    oldChatShown(
      edit(conversation, (rows, i) => {
        rows[i] = '\u276f 1. Start a new conversation Claude can look this one up if you refer to it later'
        rows[i + 1] = '2. Resume'
      }),
    ),
    '',
  )
  // The marker moved down to the option that drops the chat (or does not keep it whole).
  assert.equal(
    oldChatShown(
      edit(conversation, (rows, i) => {
        rows[i] = '1. Resume'
        rows[i + 1] = `\u276f ${rows[i + 1]}`
      }),
    ),
    '',
  )
  assert.equal(
    oldChatShown(
      edit(summary, (rows, i) => {
        rows[i] = '1. Resume from summary (instant, recommended)'
        rows[i + 1] = '\u276f 2. Resume full session as-is'
      }),
    ),
    '',
  )
  assert.equal(oldChatShown(edit(conversation, (rows) => rows.splice(rows.indexOf('Resume this conversation?'), 1))), '')
  assert.equal(oldChatShown(conversation.slice(0, -1)), '')
  // The row under it says "2." and something else: nothing.
  assert.equal(oldChatShown(edit(conversation, (rows, i) => (rows[i + 1] = '2. Resume later'))), '')
  assert.equal(oldChatShown(edit(summary, (rows, i) => (rows[i + 1] = '2. Upgrade your plan'))), '')
  // ">" where the console has no glyph for the marker reads the same.
  assert.equal(oldChatShown(edit(conversation, (rows, i) => (rows[i] = rows[i]!.replace('\u276f', '>')))), 'conversation')
})

test('the helper decides every frame the gate block is tested on as the gate block does: no Enter on another screen under a quote of the question, whatever its marker', () => {
  for (const frame of oldChatFrames()) {
    // The question that stands in the frame, before the session its Enter brings.
    const rows = shown({ ...frame.start } as unknown as Walk, frame.start.parts.length - 1 - (frame.key ? 1 : 0))
    // The one difference: a live footer painted above the question in the same frame. The gate block leaves that question
    // to the session it stands in; this helper reads the screen as it is now, and the question itself is on it.
    const wanted = frame.key !== null || frame.name.startsWith('the question under a session that is up')
    assert.equal(oldChatShown(rows) !== '', wanted, `${frame.name}: ${rows.slice(-6).join(' | ')}`)
  }
})

test('the watch presses one Enter, on the second look in a row, and is over: a question that stays on the screen gets no second one', () => {
  for (const [name, walk] of afterWarning) {
    // The gate for the first second, then the question for good, whatever is pressed.
    const run = answerOldChat((ms) => ({ rows: screenRows(paintedBy(walk.parts, ms <= 1000 ? 0 : 1), walk.size) }))
    assert.deepEqual(run, { enters: [2000], log: [`old chat answered: ${walk.question}`], ms: 2000 }, name)
  }
})

test('any other screen once the gate is gone gets no Enter for the whole watch, which ends after a minute with its line in the log', () => {
  assert.equal(WATCH_SECONDS, 60)
  const others = oldChatFrames().filter((frame) => frame.key === null && !frame.name.startsWith('the question under a session that is up'))
  assert.ok(others.length > 30)
  for (const frame of others) {
    const rows = screenRows(paintedBy(frame.start.parts, frame.start.parts.length - 1), frame.start.size)
    assert.deepEqual(answerOldChat(() => ({ rows })), { enters: [], log: ['old chat: none answered in 60 s'], ms: 60_000 }, frame.name)
  }
  // A blank screen, between the gate and what comes, is no question either.
  assert.deepEqual(answerOldChat(() => ({ rows: [] })), { enters: [], log: ['old chat: none answered in 60 s'], ms: 60_000 })
})

test('the watch counts two looks in a row on the same form, and stops with no Enter when the session is up, the launcher is gone or the gate is back', () => {
  const screen = (name: string, part = 1) => screenRows(paintedBy(oldChat[name]!.parts, part), oldChat[name]!.size)
  const question = screen('conversation-after-warning-2.1.354')
  const other = screen('summary-after-warning-2.1.354')
  const gate = screen('conversation-after-warning-2.1.354', 0)
  const session = screen('conversation-after-warning-2.1.354', 2)
  /** One screen a look, the last one for good. */
  const looks = (...screens: Look[]) => answerOldChat((ms) => screens[Math.min(ms / 500, screens.length) - 1]!)
  assert.deepEqual(looks({ rows: question }, { rows: [] }, { rows: question }, { rows: [] }, { rows: question }, { rows: question }).enters, [3000])
  assert.deepEqual(looks({ rows: question }, { rows: other }, { rows: question }, { rows: other }, { rows: other }), { enters: [2500], log: ['old chat answered: summary'], ms: 2500 })
  assert.deepEqual(looks({ rows: gate }, { rows: question }, { rows: session }), { enters: [], log: [], ms: 1500 })
  assert.deepEqual(looks({ rows: gate }, { rows: question }, { rows: question, running: false }), { enters: [], log: [], ms: 1500 })
  assert.deepEqual(looks({ rows: gate }, { rows: gate }, { rows: question }, { rows: gate }), { enters: [], log: ['old chat: the gate is on screen again, a relaunch'], ms: 2000 })
})

test('the copy is the helper\'s AnswerOldChat line for line, so how often it presses, on what, and for how long cannot change unseen', () => {
  assert.equal(
    body('AnswerOldChat'),
    [
      'function AnswerOldChat {',
      '  $until = (Get-Date).AddSeconds($OldChatSeconds)',
      '  $gone = $false',
      "  $seen = ''",
      '  while ((Get-Date) -lt $until) {',
      '    Start-Sleep -Milliseconds 500',
      '    if (-not (Get-Process -Id $ConsolePid -ErrorAction SilentlyContinue)) { return }',
      '    $text = ScreenText',
      '    if ($text.Contains($Marker)) {',
      '      if ($gone) { [void](Note "old chat: the gate is on screen again, a relaunch"); return }',
      '      continue',
      '    }',
      '    $gone = $true',
      '    $rows = @(ScreenRows $text)',
      '    $form = OldChatShown $rows',
      '    if (-not $form) {',
      "      $seen = ''",
      "      if ($rows.Count -and $rows[$rows.Count - 1].Contains('bypass permissions on')) { return }",
      '      continue',
      '    }',
      '    if ($form -ne $seen) { $seen = $form; continue }',
      '    if (-not (PressEnter)) { [void](Note ("old chat: inject failed err=" + [System.Runtime.InteropServices.Marshal]::GetLastWin32Error())); return }',
      '    [void](Note "old chat answered: $form")',
      '    return',
      '  }',
      '  [void](Note "old chat: none answered in $OldChatSeconds s")',
      '}',
    ].join('\n'),
  )
  // Nothing gives the watch another length than its default: hoai starts the helper with no -OldChatSeconds.
  const hoai = readFileSync(new URL('../bin/hoai-core.mjs', import.meta.url), 'utf8')
  assert.doesNotMatch(hoai, /-OldChatSeconds/)
})

test('the copy is the helper\'s OldChatShown line for line, so how the helper picks a row cannot change unseen', () => {
  // These tests run the copy, not PowerShell, which nothing here may start: the copy is only as good as this check that
  // the function reads exactly as the copy was made from. A change to it, a row picked by its number say, fails here
  // until the copy above is changed with it.
  assert.equal(
    body('OldChatShown'),
    [
      'function OldChatShown($rows) {',
      '  $n = $rows.Count',
      "  if ($n -lt 3 -or $rows[$n - 1] -cnotmatch '^[Ee]nter to confirm( |$)') { return '' }",
      '  $at = -1',
      "  for ($i = 0; $i -lt $n; $i++) { if ($rows[$i] -cmatch '^(\\u276f|>)( |$)') { $at = $i } }",
      "  if ($at -lt 1 -or $at + 2 -gt $n - 1) { return '' }",
      "  $words = $rows[$at] -creplace '^(\\u276f|>) ?', ''",
      '  foreach ($form in $OldChatForms) {',
      '    if ($words -cne $form.keep) { continue }',
      '    $next = $rows[$at + 1]',
      "    if ($next -cne $form.next -and -not $next.StartsWith($form.next + ' ', [System.StringComparison]::Ordinal)) { continue }",
      "    if ($at + 2 -lt $n - 1 -and ($rows[($at + 1)..($n - 2)] -join ' ') -cne $form.under) { continue }",
      '    if ($form.heading -and -not ($rows[0..($at - 1)] -ccontains $form.heading)) { continue }',
      '    return $form.name',
      '  }',
      "  return ''",
      '}',
    ].join('\n'),
  )
})

test('the watch ends once the session is up: its last row, and no question screen has it there', () => {
  for (const [name, walk] of [...Object.entries(oldChat), ...['account', 'channels', 'limit'].map((n) => [n, checkStarts[n]!] as const)]) {
    assert.match(shown(walk, walk.parts.length - 1).at(-1)!, /bypass permissions on/, name)
  }
  for (const [name, walk] of afterWarning) assert.doesNotMatch(shown(walk, walk.asksAt).at(-1)!, /bypass permissions on/, name)
  assert.match(body('AnswerOldChat'), /if \(\$rows\.Count -and \$rows\[\$rows\.Count - 1\]\.Contains\('bypass permissions on'\)\) \{ return \}/)
})

test('the helper presses Enter and nothing else, the watch runs only once the gate is proven accepted, and the exit is the gate\'s', () => {
  // One key in all of it: Enter, written in one place.
  assert.deepEqual(code.match(/VirtualKeyCode = 0x[0-9A-Fa-f]+/g), ['VirtualKeyCode = 0x0D'])
  assert.deepEqual(code.match(/UnicodeChar = \[char\]\d+/g), ['UnicodeChar = [char]13'])
  assert.equal(code.match(/WriteConsoleInputW\(\$in/g)?.length, 1)
  assert.match(body('PressEnter'), /WriteConsoleInputW\(\$in, \$recs, 2, \[ref\]\$written\)/)
  // The gate's Enter, then the watch: never before "attached" and "accepted" are on record, and it never exits.
  assert.match(code, /if \(\$attachedNoted -and \(Note "accepted"\)\) \{ AnswerOldChat; exit 0 \}/)
  assert.doesNotMatch(body('AnswerOldChat'), /\bexit\b/)
  assert.equal(code.match(/\bPressEnter\b/g)?.length, 3, 'defined once, called for the gate and for the old chat question')
  // An Enter on the old chat question needs the same form on two looks in a row.
  assert.match(body('AnswerOldChat'), /if \(\$form -ne \$seen\) \{ \$seen = \$form; continue \}/)
  // A gate on screen again after it went is a relaunch, which its own helper answers.
  assert.match(body('AnswerOldChat'), /if \(\$gone\) \{ \[void\]\(Note "old chat: the gate is on screen again, a relaunch"\); return \}/)
  assert.match(src, /\[int\]\$OldChatSeconds = 60/)
})
