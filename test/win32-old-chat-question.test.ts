/**
 * The dev channels gate and the old chat question on Windows: bin/win32-accept-dev-channels.ps1, on FAKES only.
 *
 * The helper presses one Enter on the gate, and one more on the question an agent is asked that comes back to a long,
 * old chat: "Resume from summary" on a session that is big, "Resume this conversation?" on one that would use much of
 * the usage limit. All three were recorded on Linux with Claude Code 2.1.351 to 2.1.355 (test/fixtures). It presses
 * only on a screen that reads the recorded words whole: the heading, for an old chat question every word under it, the
 * marker on the row Enter is for, the other option under it, the footer last.
 *
 * Nothing here starts PowerShell. The helper's own words and patterns are read out of the .ps1, and the question
 * screens are the recorded paints laid out by the check's terminal model (scripts/helper-check-questions.mjs
 * screenRows), read as the helper reads a console. `screenText` and `textRead`, `questionShown`, `answerGate` and
 * `answerOldChat` below are copies of the helper's ScreenText with its Row, QuestionShown, its loop on the gate and
 * AnswerOldChat in JavaScript, step for step: those copies, not PowerShell, are what these tests run, and each is held to
 * the helper's own text line for line, so none of them can change without its copy. A copy shows the helper's rules, never
 * what .NET and a console hand to them: that is only seen in the real console run, test/win32-gate-helper.console.test.ts,
 * on Windows.
 */

import { readFileSync, readdirSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import * as checkModule from '../scripts/helper-check.mjs'
import * as questionsModule from '../scripts/helper-check-questions.mjs'
import { twinGate } from './helpers/gate-known-screens'
import { hostileFrames } from './helpers/hostile-frames'
import { oldChatFrames, saysMore, type Start } from './helpers/old-chat-frames'

type Piece = { t: number; text: string }
type Walk = { version: string; question: 'summary' | 'conversation'; afterWarning: boolean; asksAt: number; size: number[]; keys: string[]; parts: Piece[][] }
type Form = { name: string; keep: string; next: string; under: string; heading: string; says?: string; foot?: string }

const { readQuestions }: any = checkModule
const { screenRows, paintedBy }: any = questionsModule
const src = readFileSync(new URL('../bin/win32-accept-dev-channels.ps1', import.meta.url), 'utf8')
/** The helper without its comments. */
const code = src
  .split('\n')
  .filter((line) => !line.trimStart().startsWith('#'))
  .join('\n')
const oldChat: Record<string, Walk> = JSON.parse(readFileSync(new URL('./fixtures/old-chat-questions.json', import.meta.url), 'utf8')).starts
/** The same questions on chats of other ages and sizes. */
const oldNumbers: Record<string, Walk & { share?: string }> = JSON.parse(readFileSync(new URL('./fixtures/old-chat-numbers.json', import.meta.url), 'utf8')).starts
const checkStarts: Record<string, Walk> = JSON.parse(readFileSync(new URL('./fixtures/helper-check-questions.json', import.meta.url), 'utf8')).starts
const gateStarts: Record<string, Walk> = JSON.parse(readFileSync(new URL('./fixtures/gate-starts.json', import.meta.url), 'utf8')).starts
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

/** What ScreenRows takes for a blank: every sign but plain letters and the marker, and for the old chat watch only real blanks and frames. */
const ROWS_RE = new RegExp(quoted(body('ScreenRows'), '[string]$blank = '), 'g')
const SIGNS_RE = new RegExp(/ScreenRows \S+ '([^']+)'/.exec(body('AnswerOldChat'))![1]!, 'g')
const FOOT_RE = new RegExp(quoted(body('QuestionShown'), '-cnotmatch '))
const MARK_RE = new RegExp(quoted(body('QuestionShown'), '-cmatch '))
const STRIP_RE = new RegExp(quoted(body('QuestionShown'), '-creplace '))
const FORMS: Form[] = [...code.matchAll(/@\{ name = '([^']*)'; keep = '([^']*)'; next = '([^']*)'; under = '((?:[^']|'')*)'; heading = '([^']*)'(?:; says = '([^']*)'; foot = '([^']*)')? \}/g)].map((m) => ({
  name: m[1]!,
  keep: m[2]!,
  next: m[3]!,
  under: m[4]!.replaceAll("''", "'"),
  heading: m[5]!,
  ...(m[6] ? { says: m[6], foot: m[7]! } : {}),
}))
/** How long the helper watches for the old chat question, and how long for the gate: its own defaults. */
const WATCH_SECONDS = Number(/\[int\]\$OldChatSeconds = (\d+)/.exec(code)?.[1])
const GATE_SECONDS = Number(/\[int\]\$TimeoutSeconds = (\d+)/.exec(code)?.[1])

/** The helper's ScreenText on a console that shows `raw`: its lines from 40 above the cursor down to the last visible
 *  one. The cursor stands where a character painted next would. */
function screenText(raw: string, size: number[], toCursor = false): string[] {
  const at = screenRows(`${raw}\u2603`, size).findIndex((row: string) => row.includes('\u2603'))
  const lines: string[] = screenRows(raw, size)
  return lines.slice(Math.max(0, at - 40), toCursor ? at + 1 : undefined)
}
/** What one read of a console row gives: whether it worked, how many characters the console counts, and those. */
type Read = { ok: boolean; count: number; chars: string }
const rowSource = /  public static string Row\([^]*?\n  \}\n/.exec(src)![0]
/** What the helper's Row makes of a read that failed, and of one that went well and counted nothing: "" where it does not ask. */
const FAILED: string | null = JSON.parse(/out read\)\) return (null|"[^"]*");/.exec(rowSource)![1]!)
const UNREAD: string = JSON.parse(/if \(read == 0\) return ("[^"]*");/.exec(rowSource)?.[1] ?? '""')
/** The helper's ScreenText on the reads of a whole screen: null for its '', a screen that could not be read. */
function textRead(reads: Read[]): string[] | null {
  const rows = reads.map((read) => (!read.ok ? FAILED : read.count === 0 ? UNREAD : read.chars.slice(0, read.count)))
  return rows.includes(null) ? null : (rows as string[])
}
/** A sign of two UTF-16 units that takes one column. */
const SIGN = '\u{1f6c8}'
/** What each column of a row holds: here every sign takes one. */
const cells = (row: string, columns: number) => [...row, ...Array<string>(Math.max(0, columns - [...row].length)).fill(' ')]
/** How Windows hands a row over that is read for as many characters as it has columns. A sign of two units makes it one too
 *  long: then Windows gives nothing, counts 0 and calls that a success. Since March 2024 it puts U+FFFD for such a sign
 *  (the console host's source, microsoft/terminal: src/host/directio.cpp and output.cpp). An empty row counts its blanks. */
const WINDOWS: Record<'older' | 'newer', (row: string[]) => Read> = {
  older: (row) => (row.join('').length > row.length ? { ok: true, count: 0, chars: '' } : { ok: true, count: row.length, chars: row.join('') }),
  newer: (row) => ({ ok: true, count: row.length, chars: row.map((sign) => (sign.length > 1 ? '\ufffd' : sign)).join('') }),
}
/** A screen as such a Windows hands it over to the helper; the read of row `failed` does not work. */
const handedOver = (windows: 'older' | 'newer', rows: string[], columns: number, failed = -1) =>
  textRead(rows.map((row, i) => (i === failed ? { ok: false, count: 0, chars: '' } : WINDOWS[windows](cells(row, columns)))))
/** The helper's ScreenRows: what a console's rows read as. */
const consoleRows = (rows: string[], blank = ROWS_RE) => rows.map((row) => row.replace(blank, ' ').trim()).filter(Boolean)
/** The last row the marker opens, as QuestionShown finds it, or -1. */
function lastMarked(rows: string[]): number {
  let at = -1
  rows.forEach((row, i) => {
    if (MARK_RE.test(row)) at = i
  })
  return at
}

/** The helper's QuestionShown, step for step. */
function questionShown(rows: string[]): string {
  const n = rows.length
  if (n < 4 || !FOOT_RE.test(rows[n - 1]!)) return ''
  const at = lastMarked(rows)
  if (at < 1 || at + 2 > n - 1) return ''
  const words = rows[at]!.replace(STRIP_RE, '')
  const under = rows.slice(at + 1, n - 1).join(' ')
  for (const form of FORMS) {
    if (words !== form.keep) continue
    if (under !== form.next && under !== form.under) continue
    let from = -1
    for (let i = 0; i < at; i++) {
      if (MARK_RE.test(rows[i]!)) from = -1
      if (new RegExp(`^${form.heading}$`).test(rows[i]!)) from = i
    }
    if (from < 0) continue
    if (form.says) {
      const top = Math.max(0, from - 1)
      if (!new RegExp(`^(${form.says.replaceAll(' ', '[ \\n]')})$`).test(rows.slice(top, at).join('\n'))) continue
      if (!new RegExp(`^(${form.foot})$`).test(rows[n - 1]!)) continue
    }
    return form.name
  }
  return ''
}

/** The helper's loop on the gate, step for step, on a console whose visible rows are `look(ms)`: when it pressed Enter, or
 *  null. The gate is a screen known word for word (Test-KnownGate, read off the helper: helpers/gate-known-screens.ts, and
 *  test/gate-block.test.ts runs it in PowerShell where there is one), the same on two looks in a row. */
const KNOWN_GATE = twinGate()
function answerGate(look: (ms: number) => string[]): number | null {
  let seen = ''
  for (let ms = 0; ms < GATE_SECONDS * 1000; ms += 500) {
    const text = look(ms).join('\n')
    const known = KNOWN_GATE.test(text)
    if (known && text === seen) return ms
    seen = known ? text : ''
  }
  return null
}

/** `rows` null: the screen could not be read. */
type Look = { rows: string[] | null; running?: boolean }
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
  let other = false
  while (ms < until) {
    ms += 500
    const now = look(ms, enters.length)
    if (now.running === false) return done()
    if (!now.rows) {
      seen = ''
      continue
    }
    const rows = consoleRows(now.rows, SIGNS_RE)
    const form = questionShown(rows)
    if (form === 'channels') {
      if (gone) {
        log.push('old chat: the gate is on screen again, a relaunch')
        return done()
      }
      continue
    }
    gone = true
    if (!form) {
      seen = ''
      if (rows.length && rows[rows.length - 1]!.includes('bypass permissions on')) return done()
      other = rows.length > 0 && FOOT_RE.test(rows[rows.length - 1]!)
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
  log.push(other ? OTHER_WORDS : `old chat: none answered in ${WATCH_SECONDS} s`)
  return done()
}
/** The log's one line on a question that is left standing: an old chat question that names a price, say. */
const OTHER_WORDS = 'old chat: a question is on screen that HOAI does not answer by itself. It may cost money, so nothing was pressed'

/** The gate block does not know what stood on the first screen when it only sees the way back to it. A console does. */
const NOT_HERE = /the way back from another screen nobody saw/
/** The console's lines once a whole start is painted, as the helper reads them. */
const screenOf = (start: Start) => screenText(paintedBy(start.parts), start.size)
/** The console rows a start shows once part `n` is painted, or a part painted only up to its piece `upTo`, as the old chat
 *  watch reads them, every sign kept. The loop on the gate reads the visible rows as they are (answerGate). */
function shown(walk: Walk, n: number, upTo?: number): string[] {
  const parts = upTo === undefined ? walk.parts : [...walk.parts.slice(0, n), walk.parts[n]!.slice(0, upTo)]
  return consoleRows(screenText(paintedBy(parts, n), walk.size), SIGNS_RE)
}

test('the helper reads the gate and the two old chat forms of the recordings, and every word it matches is read out of the helper itself', () => {
  // What an old chat question may say is one list, the gate block's (lib/gate-block.tcl, WHAT IT SAYS): the helper holds the same text.
  const table: { name: string; says: string; ends: string }[] = readQuestions(readFileSync(new URL('../lib/gate-block.tcl', import.meta.url), 'utf8'))
  const says = (name: string) => table.find((row) => row.name === name)!.says
  // What stands between the options and the footer is `under` here.
  const foot = (name: string) => /\[Ee\]nter to confirm.*$/.exec(table.find((row) => row.name === name)!.ends)![0]
  assert.deepEqual(FORMS, [
    { name: 'channels', keep: '1. I am using this for local development', next: '2. Exit', under: '2. Exit', heading: 'WARNING: Loading development channels' },
    { name: 'summary', keep: '1. Resume from summary (instant, recommended)', next: '2. Resume full session as-is', under: "2. Resume full session as-is 3. Don't ask again", heading: String.raw`This session is .+ old and .+ tokens\.`, says: says('resume'), foot: foot('resume') },
    { name: 'conversation', keep: '1. Resume', next: '2. Start a new conversation', under: '2. Start a new conversation Claude can look this one up if you refer to it later', heading: String.raw`Resume this conversation\?`, says: says('conversation'), foot: foot('conversation') },
  ])
  assert.deepEqual(FORMS.map((form) => form.foot), [undefined, String.raw`[Ee]nter to confirm(?: \u00b7 [Ee]sc to (?:cancel|resume))?`, String.raw`[Ee]nter to confirm(?: \u00b7 [Ee]sc to (?:cancel|resume))?`])
  assert.equal(String(FOOT_RE), String(/^[Ee]nter to confirm( |$)/))
  assert.equal(String(MARK_RE), String(/^(\u276f|>)( |$)/))
  for (const [name, walk] of afterWarning) {
    assert.equal(questionShown(shown(walk, 0)), 'channels', `${name}, the gate: ${shown(walk, 0).slice(-5).join(' | ')}`)
    assert.equal(questionShown(shown(walk, walk.asksAt)), walk.question, `${name}: ${shown(walk, walk.asksAt).slice(-5).join(' | ')}`)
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

test('the helper reads to the bottom of the window: Claude Code leaves the cursor on the marked row, so what stands under it is below the cursor on every recorded screen', () => {
  let questions = 0
  for (const [name, walk] of [...Object.entries(oldChat), ...Object.entries(gateStarts)]) {
    for (let n = 0; n < walk.parts.length; n++) {
      const raw = paintedBy(walk.parts, n)
      const [whole, cut] = [consoleRows(screenText(raw, walk.size), SIGNS_RE), consoleRows(screenText(raw, walk.size, true), SIGNS_RE)]
      assert.ok(cut.length < whole.length, `${name}, part ${n}: the last row is under the cursor`)
      assert.match(cut.at(-1)!, MARK_RE, `${name}, part ${n}: the cursor is on the marked row`)
      // A read that stops at the cursor sees no footer, so it answers none of them, and it never sees a session's either.
      assert.equal(questionShown(cut), '', `${name}, part ${n}`)
      assert.doesNotMatch(cut.join('\n'), /bypass permissions on/)
      if (questionShown(whole)) questions += 1
    }
  }
  // The gate of every start that shows it, and the sixteen old chat questions.
  const gates = [...Object.values(oldChat), ...Object.values(gateStarts)].filter((walk) => walk.parts.some((part) => /Loading\x1b\[\d+Gdevelopment/.test(part.map((piece) => piece.text).join('')))).length
  assert.equal(questions, gates + 16)
  assert.ok(gates >= 28, `${gates} gates`)
  assert.equal(
    body('ScreenText'),
    [
      'function ScreenText([bool]$visible = $false) {',
      "  $out = [HoaiConsole]::CreateFileW('CONOUT$', $GENERIC_RW, $SHARE_RW, [IntPtr]::Zero, $OPEN_EXISTING, 0, [IntPtr]::Zero)",
      '  try {',
      '    $info = New-Object HoaiConsole+CSBI',
      "    if (-not [HoaiConsole]::GetConsoleScreenBufferInfo($out, [ref]$info)) { return '' }",
      '    $w = if ($visible) { [int]$info.Win.R + 1 } else { [int]$info.Size.X }',
      '    $top = if ($visible) { [int]$info.Win.T } else { [Math]::Max(0, [int]$info.Cursor.Y - 40) }',
      '    $bottom = if ($visible) { [int]$info.Win.B } else { [Math]::Max([int]$info.Cursor.Y, [int]$info.Win.B) }',
      '    $text = New-Object System.Text.StringBuilder',
      '    for ($y = $top; $y -le $bottom; $y++) {',
      '      $row = [HoaiConsole]::Row($out, $y, $w)',
      "      if ($null -eq $row) { return '' }",
      '      [void]$text.Append($row).Append("`n")',
      '    }',
      '    return $text.ToString()',
      '  } finally {',
      '    [HoaiConsole]::CloseHandle($out) | Out-Null',
      '  }',
      '}',
    ].join('\n'),
  )
})

test('a row is the characters the console counted, and nothing behind them: one stray sign there and the question is not read any more', () => {
  // The console API writes no end mark behind a row's characters, it returns how many there are. A .NET StringBuilder
  // handed to it is read back up to the first zero, and nobody writes the place right behind its last character: now and
  // then the row has one sign more, whatever stood in memory. The helper read its rows like that at first. While only
  // plain letters counted, that sign was a blank; when every sign came to count, the helper on a real console answered
  // next to no old chat question, and these copies, which read no console, all passed.
  const walk = oldChat['conversation-after-warning-2.1.354-80x24']!
  const question = screenText(paintedBy(walk.parts, walk.asksAt), walk.size)
  const rows = [...question, ...Array(walk.size[1]! - question.length).fill('')].map((row) => row.padEnd(walk.size[0]!))
  assert.ok(question.length < rows.length, 'an empty row stands under the footer')
  assert.deepEqual(answerOldChat(() => ({ rows })).log, ['old chat answered: conversation'])
  // Behind the footer, and behind the empty last row: then the footer is not even the last row, and the log finds no question.
  for (const [at, says] of [[question.length - 1, OTHER_WORDS], [rows.length - 1, 'old chat: none answered in 60 s']] as const) {
    const stray = rows.map((row, i) => (i === at ? `${row}\u7ff8` : row))
    assert.deepEqual(answerOldChat(() => ({ rows: stray })), { enters: [], log: [says], ms: 60_000 }, `behind row ${at}`)
    assert.deepEqual(consoleRows(stray), consoleRows(rows), 'where only plain letters count, nobody saw it')
  }
  // So each script here that reads a console takes an array, and of it the characters that were counted.
  const bin = new URL('../bin/', import.meta.url)
  const readers = readdirSync(bin)
    .filter((name) => name.endsWith('.ps1'))
    .map((name) => ({ name, text: readFileSync(new URL(name, bin), 'utf8') }))
    .filter(({ text }) => text.includes('ReadConsoleOutputCharacterW'))
  assert.ok(readers.length >= 4, `the four that do today were found, not ${readers.map(({ name }) => name).join(', ')}`)
  for (const { name, text } of readers) {
    assert.match(text, /extern bool ReadConsoleOutputCharacterW\(IntPtr \w+, \[Out\] char\[\] \w+, uint \w+, \w+ \w+, out uint read\);/, name)
    assert.match(text, /new string\(row, 0, \(int\)(?:read|Math\.Min\(read, \(uint\)width\))\)/, name)
    assert.equal(text.match(/ReadConsoleOutputCharacterW\(/g)?.length, 2, `${name}: declared once, called once`)
    // A read that fails leaves the whole screen unread, and a row that counts nothing is U+FFFD, never an empty one.
    assert.match(text, /if \(!ReadConsoleOutputCharacterW\([^;]*out read\)\) return null;/, name)
    assert.match(text, /if \(read == 0\) return "\\ufffd";|\(read == 0 \? "\\ufffd" : new string\(row, 0, /, name)
  }
  assert.ok(
    src.includes(
      [
        '  public static string Row(IntPtr h, int y, int width) {',
        '    char[] row = new char[width];',
        '    COORD at; at.X = 0; at.Y = (short)y;',
        '    uint read;',
        '    if (!ReadConsoleOutputCharacterW(h, row, (uint)width, at, out read)) return null;',
        '    if (read == 0) return "\\ufffd";',
        '    return new string(row, 0, (int)Math.Min(read, (uint)width));',
        '  }',
      ].join('\n'),
    ),
  )
})

test('a row Windows does not hand over is a row nobody read, never an empty one: with a price on it neither old chat question gets its Enter, and the real questions still get theirs', () => {
  const price = `${SIGN} This will be billed as extra usage, about $4.`
  assert.equal(WINDOWS.older(cells(price, 80)).count, 0)
  assert.equal(WINDOWS.older(cells('', 80)).count, 80)
  let priced = 0
  for (const [name, walk] of [...afterWarning, ...Object.entries(oldNumbers)]) {
    const columns = walk.size[0]!
    const [gate, question] = [0, walk.asksAt].map((n) => screenText(paintedBy(walk.parts, n), walk.size)) as [string[], string[]]
    const last = (words: RegExp) => question.map((row) => words.test(row)).lastIndexOf(true)
    const [heading, footer] = [last(/^ *(?:This session is |Resume this conversation\?)/), last(/[Ee]nter to confirm/)] as const
    assert.ok(heading > 0 && footer > heading, name)
    for (const windows of ['older', 'newer'] as const) {
      const answer = (rows: string[]) => {
        const screen = handedOver(windows, rows, columns)
        return answerOldChat(() => ({ rows: screen }))
      }
      assert.deepEqual(answer(question).log, [`old chat answered: ${walk.question}`], `${name}, ${windows}`)
      // Above the line that opens the question such a row is the old chat's own.
      assert.deepEqual(answer([price, '', ...question]).log, [`old chat answered: ${walk.question}`], `${name}, ${windows}: in the chat above`)
      // From that line to under the footer it is the question's.
      for (let at = heading; at <= footer + 1; at++) {
        const run = answer([...question.slice(0, at), price, ...question.slice(at)])
        assert.deepEqual(run.enters, [], `${name}, ${windows}: before row ${at - heading} of ${footer - heading}`)
        assert.equal(run.log[0], at > footer ? 'old chat: none answered in 60 s' : OTHER_WORDS)
        priced += 1
      }
      // The gate is answered as it stands, and with such a row anywhere on its screen it is not the known one.
      if (walk.afterWarning) {
        assert.equal(answerGate(() => handedOver(windows, gate, columns) ?? []), 500, `${name}, ${windows}: the gate`)
        for (let at = 0; at <= gate.length; at++) assert.equal(answerGate(() => handedOver(windows, [...gate.slice(0, at), price, ...gate.slice(at)], columns) ?? []), null, `${name}, ${windows}: the gate, before row ${at}`)
      }
    }
  }
  assert.ok(priced > 600, `${priced} screens with a price on such a row`)
})

test('a look at which one row could not be read is no look: nothing is answered on what the rest shows, and the gate is not taken for gone', () => {
  const walk = oldChat['conversation-after-warning-2.1.354-80x24']!
  const [gate, question] = [0, walk.asksAt].map((n) => screenText(paintedBy(walk.parts, n), walk.size)) as [string[], string[]]
  const read = (rows: string[], failed = -1): Look => ({ rows: handedOver('newer', rows, 80, failed) })
  for (let at = 0; at <= question.length; at++) {
    const priced = [...question.slice(0, at), 'This will be billed as extra usage, about $4.', ...question.slice(at)]
    assert.deepEqual(answerOldChat(() => read(priced, at)), { enters: [], log: ['old chat: none answered in 60 s'], ms: 60_000 }, `row ${at}`)
  }
  assert.equal(answerGate(() => read(gate, 0).rows ?? []), null)
  const looks = (...screens: Look[]) => answerOldChat((ms) => screens[Math.min(ms / 500, screens.length) - 1]!)
  assert.deepEqual(looks(read(question), read(question, 0), read(question), read(question)).enters, [2000], 'two looks in a row, both read')
  assert.deepEqual(looks(read(gate), read(gate, 0), read(gate), read(question), read(question)), { enters: [2500], log: ['old chat answered: conversation'], ms: 2500 })
  // The log's last line is about the last screen that was read.
  assert.deepEqual(looks(read(question.map((row) => row.replace('usage limit.', 'usage limit, about $4.'))), read(question, 0)).log, [OTHER_WORDS])
})

test('the gate gets its Enter on the second look at it whole; the same words anywhere else, or any other question, get none however long they stand', () => {
  for (const [name, walk] of afterWarning) {
    const [gate, question] = [0, walk.asksAt].map((n) => screenText(paintedBy(walk.parts, n), walk.size))
    // nothing for 1 s, then the gate for good
    assert.equal(answerGate((ms) => (ms < 1000 ? [] : gate!)), 1500, name)
    assert.equal(answerGate((ms) => (ms === 1000 ? gate! : [])), null, `${name}: seen once, half drawn or a quote`)
    assert.equal(answerGate(() => question!), null, `${name}: the old chat question is not the gate`)
  }
  assert.equal(GATE_SECONDS, 120)
  const none = [...hostileFrames(), ...oldChatFrames().filter((frame) => frame.key === null && frame.answered.length === 0)]
  // The words alone were enough until 0.92.75: these screens hold them, and none is the gate.
  const words = none.filter((frame) => screenOf(frame.start).join('\n').includes('Loading development channels'))
  assert.ok(words.length >= 8, `${words.length} screens with the gate's words`)
  for (const frame of none) assert.equal(answerGate(() => screenOf(frame.start)), null, frame.name)
  assert.match(code, /\$deadline = \(Get-Date\)\.AddSeconds\(\$TimeoutSeconds\)\n\$seen = ''\nwhile \(\(Get-Date\) -lt \$deadline\) \{\n  \$text = ScreenText \$true\n  \$known = Test-KnownGate \$text\n  if \(\$known -and \$text -ceq \$seen\) \{\n    if \(-not \(PressEnter\)\) \{[^\n]*exit 3 \}\n    if \(\$attachedNoted -and \(Note "accepted"\)\) \{ AnswerOldChat; exit 0 \}\n[^\n]*\n    exit 6\n  \}\n  \$seen = if \(\$known\) \{ \$text \} else \{ '' \}\n  Start-Sleep -Milliseconds 500\n\}\n/)
})

test('nothing but the whole question: not a question painted half, not the session after it, not the account or limit screens', () => {
  for (const [name, walk] of afterWarning) {
    for (let upTo = 0; upTo < walk.parts[0]!.length; upTo++) assert.ok(['', 'channels'].includes(questionShown(shown(walk, 0, upTo))), `${name}: the gate, ${upTo} pieces`)
    const pieces = walk.parts[walk.asksAt]!.length
    for (let upTo = 0; upTo < pieces; upTo++) {
      const rows = shown(walk, walk.asksAt, upTo)
      const form = questionShown(rows)
      // Until Claude Code takes it off the screen, the gate it was answered on still stands there.
      const gate = form === 'channels' && rows.includes('WARNING: Loading development channels')
      assert.ok(form === '' || form === walk.question || gate, `${name}, ${upTo} of ${pieces} pieces: ${form}`)
    }
    assert.equal(questionShown(shown(walk, walk.parts.length - 1)), '', `${name}: the session`)
  }
  for (const name of ['account', 'channels', 'limit']) {
    const walk = checkStarts[name]!
    for (let n = 0; n < walk.parts.length; n++) {
      const gate = shown(walk, n).includes('WARNING: Loading development channels')
      assert.equal(questionShown(shown(walk, n)), gate ? 'channels' : '', `${name}, part ${n}`)
    }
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
  assert.equal(questionShown(conversation), 'conversation')
  assert.equal(questionShown(summary), 'summary')
  // "1." is there, the words are not: nothing.
  assert.equal(questionShown(edit(conversation, (rows, i) => (rows[i] = '\u276f 1. Continue'))), '')
  assert.equal(questionShown(edit(summary, (rows, i) => (rows[i] = '\u276f 1. Resume full session as-is'))), '')
  // A later Claude Code that put "Start a new conversation" first: the marker on row 1 drops the chat.
  assert.equal(
    questionShown(
      edit(conversation, (rows, i) => {
        rows[i] = '\u276f 1. Start a new conversation Claude can look this one up if you refer to it later'
        rows[i + 1] = '2. Resume'
      }),
    ),
    '',
  )
  // The marker moved down to the option that drops the chat (or does not keep it whole).
  assert.equal(
    questionShown(
      edit(conversation, (rows, i) => {
        rows[i] = '1. Resume'
        rows[i + 1] = `\u276f ${rows[i + 1]}`
      }),
    ),
    '',
  )
  assert.equal(
    questionShown(
      edit(summary, (rows, i) => {
        rows[i] = '1. Resume from summary (instant, recommended)'
        rows[i + 1] = '\u276f 2. Resume full session as-is'
      }),
    ),
    '',
  )
  assert.equal(questionShown(edit(conversation, (rows) => rows.splice(rows.indexOf('Resume this conversation?'), 1))), '')
  assert.equal(questionShown(conversation.slice(0, -1)), '')
  // The row under it says "2." and something else: nothing.
  assert.equal(questionShown(edit(conversation, (rows, i) => (rows[i + 1] = '2. Resume later'))), '')
  assert.equal(questionShown(edit(summary, (rows, i) => (rows[i + 1] = '2. Upgrade your plan'))), '')
  // ">" where the console has no glyph for the marker reads the same.
  assert.equal(questionShown(edit(conversation, (rows, i) => (rows[i] = rows[i]!.replace('\u276f', '>')))), 'conversation')
})

test('the helper decides every frame the gate block is tested on as the gate block does: no Enter on another screen under a quote of the question, whatever its marker', () => {
  for (const frame of oldChatFrames()) {
    // The question that stands in the frame, before the session its Enter brings.
    const rows = shown({ ...frame.start } as unknown as Walk, frame.start.parts.length - 1 - (frame.key ? 1 : 0))
    // The one difference: a live footer painted above the question in the same frame. The gate block leaves that question
    // to the session it stands in; this helper reads the screen as it is now, and the question itself is on it.
    const wanted = frame.key !== null || frame.name.startsWith('the question under a session that is up')
    assert.equal(questionShown(rows) !== '', wanted, `${frame.name}: ${rows.slice(-6).join(' | ')}`)
  }
  // The screens no key may go to (test/fixtures/hostile-screens.json): none of them reads as the gate or as an old chat question.
  // One of them is no other screen here: the helper reads the console itself, so what a stray way back leaves there is up.
  const hostile = hostileFrames().filter((frame) => !NOT_HERE.test(frame.name))
  assert.ok(hostile.length >= 180, `${hostile.length} screens`)
  for (const frame of hostile) assert.equal(questionShown(consoleRows(screenOf(frame.start), SIGNS_RE)), '', frame.name)
  // The gate is read without its signs, so a sign beside an old chat question is seen by the old chat watch alone: the gate loop answers no such question.
  for (const frame of hostile) assert.notEqual(questionShown(consoleRows(screenOf(frame.start))), 'channels', frame.name)
})

test('the watch presses one Enter, on the second look in a row, and is over: a question that stays on the screen gets no second one', () => {
  for (const [name, walk] of afterWarning) {
    // The gate for the first second, then the question for good, whatever is pressed.
    const run = answerOldChat((ms) => ({ rows: screenText(paintedBy(walk.parts, ms <= 1000 ? 0 : 1), walk.size) }))
    assert.deepEqual(run, { enters: [2000], log: [`old chat answered: ${walk.question}`], ms: 2000 }, name)
  }
})

test('any other screen once the gate is gone gets no Enter for the whole watch, which ends after a minute with its line in the log', () => {
  assert.equal(WATCH_SECONDS, 60)
  const others = [...hostileFrames().filter((frame) => !NOT_HERE.test(frame.name)), ...oldChatFrames().filter((frame) => frame.key === null && !frame.name.startsWith('the question under a session that is up'))]
  assert.ok(others.length > 160)
  const told: Record<string, number> = {}
  for (const frame of others) {
    const rows = screenOf(frame.start)
    const last = consoleRows(rows).at(-1) ?? ''
    // The one that ends in a running session's own footer: the watch is over at once. A question left standing is told in plain words.
    const session = /bypass permissions on/.test(last)
    const line = FOOT_RE.test(last) ? OTHER_WORDS : 'old chat: none answered in 60 s'
    assert.deepEqual(answerOldChat(() => ({ rows })), session ? { enters: [], log: [], ms: 500 } : { enters: [], log: [line], ms: 60_000 }, frame.name)
    if (!session) told[line] = (told[line] ?? 0) + 1
  }
  assert.ok(told[OTHER_WORDS]! > 100 && told['old chat: none answered in 60 s']! > 20, JSON.stringify(told))
  // A blank screen, between the gate and what comes, is no question either.
  assert.deepEqual(answerOldChat(() => ({ rows: [] })), { enters: [], log: ['old chat: none answered in 60 s'], ms: 60_000 })
})

test('the watch counts two looks in a row on the same form, and stops with no Enter when the session is up, the launcher is gone or the gate is back', () => {
  const screen = (name: string, part = 1) => screenText(paintedBy(oldChat[name]!.parts, part), oldChat[name]!.size)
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
  // The question in other words, and then in the known ones: only the known ones get an Enter, and the log says that one line.
  const priced = question.map((row) => row.replace('  usage limit.', '  usage limit, then about $4.'))
  assert.notDeepEqual(priced, question)
  assert.deepEqual(looks({ rows: priced }, { rows: priced }, { rows: question }, { rows: question }), { enters: [2000], log: ['old chat answered: conversation'], ms: 2000 })
  assert.deepEqual(looks({ rows: gate }, { rows: priced }), { enters: [], log: [OTHER_WORDS], ms: 60_000 })
  // It is what stands there at the end that the line is about.
  assert.deepEqual(looks({ rows: priced }, { rows: [] }), { enters: [], log: ['old chat: none answered in 60 s'], ms: 60_000 })
})

test('an old chat question is answered only in the recorded words: every age, size and share Claude Code writes, and not one word more, less or other', () => {
  // As recorded, on chats of many ages and sizes. One that takes all of the usage limit goes on too, by its owner's decision,
  // and with a price added to it, which Claude Code never wrote, it does not.
  for (const [name, walk] of Object.entries(oldNumbers)) assert.equal(questionShown(shown(walk, walk.asksAt)), walk.question, name)
  const all = Object.entries(oldNumbers).filter(([, walk]) => walk.share === 'all')
  assert.deepEqual([all.length, Object.keys(oldNumbers).length], [7, 26])
  for (const [name, walk] of all) {
    const rows = consoleRows(screenOf(saysMore(walk, 'This will be billed as extra usage, about $4.')), SIGNS_RE)
    assert.ok(rows.includes('This will be billed as extra usage, about $4.'), name)
    assert.equal(questionShown(rows), '', `${name}, a price added`)
  }
  const recorded = { summary: shown(oldChat['summary-after-warning-2.1.354']!, 1), conversation: shown(oldChat['conversation-after-warning-2.1.354']!, 1) }
  /** That screen with other rows between its heading and its options, the heading included. */
  const says = (form: 'summary' | 'conversation', rows: string[]) => {
    const all = recorded[form]
    const from = all.findIndex((row) => /^(This session is |Resume this conversation\?$)/.test(row))
    return questionShown([...all.slice(0, from), ...rows, ...all.slice(lastMarked(all))])
  }
  const summary = (age: string, size: string, more = '') => says('summary', [`This session is ${age} old and ${size} tokens.`, `Resuming the full session uses a lot of your usage limits. Resuming from a summary uses less.${more}`])
  const conversation = (age: string, size: string, share: string, more = '') => says('conversation', ['Resume this conversation?', `This conversation has been inactive for ${age} and is ${size} tokens long.`, `Resuming it will use ${share} of your 5-hour usage limit.${more}`])
  for (const age of ['5h', '5h 23m', '3d', '3d 4h', '400d']) {
    for (const size of ['950', '21k', '310.4k', '1m', '1.2m']) {
      assert.equal(summary(age, size), 'summary', `${age}, ${size}`)
      for (const share of ['about 1%', 'about 57%', 'about 99%', 'all']) assert.equal(conversation(age, size, share), 'conversation', `${age}, ${size}, ${share}`)
    }
  }
  // Only "Resume this conversation?" writes minutes beside days, and a chat of minutes or seconds: one that comes back on another model.
  for (const age of ['42s', '12m', '3d 0h 5m']) assert.deepEqual([summary(age, '930k'), conversation(age, '21k', 'about 21%')], ['', 'conversation'], age)
  for (const age of ['3', '3 days', '3d4h', '$4', '3d, about $4,', 'a day', '']) assert.deepEqual([summary(age, '21k'), conversation(age, '21k', 'about 21%')], ['', ''], age)
  for (const size of ['21,000', '1.25m', '21K', '$21', '21k billed', '']) assert.deepEqual([summary('3d', size), conversation('3d', size, 'about 21%')], ['', ''], size)
  // A share in words Claude Code never wrote, and either share with more behind it.
  for (const share of ['about 100%', 'about $4', '21%', 'about all', 'All', 'more than all', 'all or more', 'all ($4)', 'about 21% ($4)', '']) assert.equal(conversation('3d', '21k', share), '', share)
  for (const more of [' It costs $4.', ' The rest is extra usage.', ' \u20ac', '.']) assert.deepEqual([summary('3d', '930k', more), conversation('3d', '21k', 'about 21%', more), conversation('3d', '21k', 'all', more)], ['', '', ''], more)
  assert.deepEqual([says('summary', ['This session is 3d old and 930k tokens.']), says('conversation', ['Resume this conversation?'])], ['', ''])
})

test('the copy is the helper\'s AnswerOldChat line for line, so how often it presses, on what, and for how long cannot change unseen', () => {
  assert.equal(
    body('AnswerOldChat'),
    [
      'function AnswerOldChat {',
      '  $until = (Get-Date).AddSeconds($OldChatSeconds)',
      '  $gone = $false',
      "  $seen = ''",
      '  $other = $false',
      '  while ((Get-Date) -lt $until) {',
      '    Start-Sleep -Milliseconds 500',
      '    if (-not (Get-Process -Id $ConsolePid -ErrorAction SilentlyContinue)) { return }',
      '    $text = ScreenText',
      "    if (-not $text) { $seen = ''; continue }",
      "    $rows = @(ScreenRows $text '[\\x00-\\x20\\x7f-\\xa0\\u2000-\\u200f\\u2028-\\u202f\\u2501-\\u2593\\u2595-\\u259f\\u3000]+')",
      '    $form = QuestionShown $rows',
      "    if ($form -ceq 'channels') {",
      '      if ($gone) { [void](Note "old chat: the gate is on screen again, a relaunch"); return }',
      '      continue',
      '    }',
      '    $gone = $true',
      '    if (-not $form) {',
      "      $seen = ''",
      "      if ($rows.Count -and $rows[$rows.Count - 1].Contains('bypass permissions on')) { return }",
      "      $other = $rows.Count -and $rows[$rows.Count - 1] -cmatch '^[Ee]nter to confirm( |$)'",
      '      continue',
      '    }',
      '    if ($form -ne $seen) { $seen = $form; continue }',
      '    if (-not (PressEnter)) { [void](Note ("old chat: inject failed err=" + [System.Runtime.InteropServices.Marshal]::GetLastWin32Error())); return }',
      '    [void](Note "old chat answered: $form")',
      '    return',
      '  }',
      `  $left = if ($other) { '${OTHER_WORDS}' } else { "old chat: none answered in $OldChatSeconds s" }`,
      '  [void](Note $left)',
      '}',
    ].join('\n'),
  )
  assert.equal(
    body('ScreenRows'),
    [
      "function ScreenRows([string]$text, [string]$blank = '[^\\x21-\\x7e\\u276f]+') {",
      '  $rows = @()',
      '  foreach ($line in ($text -split "`n")) {',
      "    $row = ([regex]::Replace($line, $blank, ' ')).Trim()",
      '    if ($row) { $rows += $row }',
      '  }',
      '  return $rows',
      '}',
    ].join('\n'),
  )
  // Nothing gives the watch another length than its default: hoai starts the helper with no -OldChatSeconds.
  const hoai = readFileSync(new URL('../bin/hoai-core.mjs', import.meta.url), 'utf8')
  assert.doesNotMatch(hoai, /-OldChatSeconds/)
})

test('the copy is the helper\'s QuestionShown line for line, so how the helper picks a row cannot change unseen', () => {
  // These tests run the copy, not PowerShell, which nothing here may start: the copy is only as good as this check that
  // the function reads exactly as the copy was made from. A change to it, a row picked by its number say, fails here
  // until the copy above is changed with it.
  assert.equal(
    body('QuestionShown'),
    [
      'function QuestionShown($rows) {',
      '  $n = $rows.Count',
      "  if ($n -lt 4 -or $rows[$n - 1] -cnotmatch '^[Ee]nter to confirm( |$)') { return '' }",
      '  $at = -1',
      "  for ($i = 0; $i -lt $n; $i++) { if ($rows[$i] -cmatch '^(\\u276f|>)( |$)') { $at = $i } }",
      "  if ($at -lt 1 -or $at + 2 -gt $n - 1) { return '' }",
      "  $words = $rows[$at] -creplace '^(\\u276f|>) ?', ''",
      "  $under = $rows[($at + 1)..($n - 2)] -join ' '",
      '  foreach ($form in $Forms) {',
      '    if ($words -cne $form.keep) { continue }',
      '    if ($under -cne $form.next -and $under -cne $form.under) { continue }',
      '    $from = -1',
      '    for ($i = 0; $i -lt $at; $i++) {',
      "      if ($rows[$i] -cmatch '^(\\u276f|>)( |$)') { $from = -1 }",
      "      if ($rows[$i] -cmatch ('^' + $form.heading + '$')) { $from = $i }",
      '    }',
      '    if ($from -lt 0) { continue }',
      '    if ($form.says) {',
      '      $top = [Math]::Max(0, $from - 1)',
      "      if (($rows[$top..($at - 1)] -join \"`n\") -cnotmatch ('^(' + $form.says.Replace(' ', '[ \\n]') + ')$')) { continue }",
      "      if ($rows[$n - 1] -cnotmatch ('^(' + $form.foot + ')$')) { continue }",
      '    }',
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
