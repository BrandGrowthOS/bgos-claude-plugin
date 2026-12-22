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
 * screenRows), read as the helper reads a console. `oldChatShown` below is a copy of the helper's OldChatShown in
 * JavaScript, step for step: that copy, not PowerShell, is what these tests run. The real console run is
 * test/win32-gate-helper.console.test.ts, on Windows.
 */

import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import * as questionsModule from '../scripts/helper-check-questions.mjs'

type Piece = { t: number; text: string }
type Walk = { version: string; question: 'summary' | 'conversation'; afterWarning: boolean; asksAt: number; size: number[]; keys: string[]; parts: Piece[][] }
type Form = { name: string; keep: string; next: string; heading: string }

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
const FORMS: Form[] = [...code.matchAll(/@\{ name = '([^']*)'; keep = '([^']*)'; next = '([^']*)'; heading = '([^']*)' \}/g)].map((m) => ({
  name: m[1]!,
  keep: m[2]!,
  next: m[3]!,
  heading: m[4]!,
}))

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
    if (form.heading && !rows.slice(0, at).includes(form.heading)) continue
    return form.name
  }
  return ''
}

/** The console rows a start shows once part `n` is painted, or a part painted only up to its piece `upTo`. */
function shown(walk: Walk, n: number, upTo?: number): string[] {
  const parts = upTo === undefined ? walk.parts : [...walk.parts.slice(0, n), walk.parts[n]!.slice(0, upTo)]
  return consoleRows(screenRows(paintedBy(parts, n), walk.size))
}

test('the helper reads the two old chat forms of the recordings, and every word it matches is read out of the helper itself', () => {
  assert.deepEqual(
    FORMS.map((form) => form.name),
    ['summary', 'conversation'],
  )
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
  // ">" where the console has no glyph for the marker reads the same.
  assert.equal(oldChatShown(edit(conversation, (rows, i) => (rows[i] = rows[i]!.replace('\u276f', '>')))), 'conversation')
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
