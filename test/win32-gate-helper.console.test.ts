/**
 * The real bin/win32-accept-dev-channels.ps1 against a FAKE console (board row d806c69f).
 *
 * The console is a hidden one holding a small node program that prints the dev-channels gate's
 * rows and waits for one Enter, the way Claude Code's gate does, and leaves the cursor where Claude
 * Code leaves it: on the marked row, above the other option and the footer. Never a real claude: that
 * program is the only thing the helper attaches to. Windows only (console API through PowerShell
 * 5.1); skipped elsewhere.
 *
 * Agent 888's log (16 Oct 07:59Z, a cold start after logon) had `start` and `accepted` with no
 * `attached`: the 0.69.6 helper wrote with Add-Content, which PowerShell 5.1 refuses while any other
 * process has the file open for reading, the helper never knew, and it exited 0 all the same. Here a
 * reader holds the log the whole time: every line must still land. And a log that nothing can write
 * (held exclusively) must still get its Enter pressed, and exit 6, not 0.
 *
 * After the gate, the question about an old chat (test/fixtures/old-chat-questions.json): a fake that
 * clears the screen on the gate's Enter and shows one of its two forms, as recorded, gets ONE more
 * Enter, on the row that keeps the chat, however long it stays up; with other words on that row, a
 * price in what it says, or another screen under a quote of the question, it gets none, and the log
 * says so in plain words. Five of them write what Claude Code 2.1.354 and 2.1.355 wrote, byte for
 * byte, in the window it was recorded in, 80 columns by 24 rows. One stands far down its console, under
 * 60 rows of an old chat, in a window of 14 rows. And two have their price on a row with a sign that
 * makes many versions of Windows hand over nothing for the whole row.
 *
 * And the gate's own words are not enough: another question under them, or the gate with another first
 * option, gets no Enter, and the helper exits 4 with that in its log.
 *
 * A question that is not answered as it should be fails with the helper's log and the rows on the console.
 *
 * Run: npx tsx --test test/win32-gate-helper.console.test.ts
 */

import { spawn, spawnSync } from 'node:child_process'
import { closeSync, constants, existsSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { win32GateHelperArgs } from '../bin/hoai-core.mjs'
import { parseHelperScreen, win32LimitHelperArgs } from '../lib/limit-keys.mjs'
import { scratchDir } from './helpers/scratch-dirs'

const skip = process.platform !== 'win32' ? 'the helper drives the Windows console API' : false
const BIN_DIR = fileURLToPath(new URL('../bin/', import.meta.url)).replace(/[\\/]+$/, '')

/** Rows as Claude Code leaves them on a screen: the cursor back up on the last marked one. */
const drawn = (rows: string[]) => `${rows.join('\r\n')}\r\n\u001b[${rows.length - rows.map((row) => /^[\u276f*]/.test(row)).lastIndexOf(true)}A\u001b[2C`
/** The warning whole, as recorded: the helper presses only on a console that shows all of it and nothing else. */
const GATE = drawn([
  'WARNING: Loading development channels',
  '',
  '--dangerously-load-development-channels is for local channel development only. Do not use',
  'this option to run channels you have downloaded off the internet.',
  '',
  'Please use --channels to run a list of approved channels.',
  '',
  'Channels: server:bgos',
  '',
  '\u276f 1. I am using this for local development',
  '  2. Exit',
  '',
  'enter to confirm \u00b7 esc to cancel',
])
/** Screens that hold the gate's words and are not the gate: what may stand under an old chat, and the gate with another first option. */
const NOT_THE_GATE = {
  quoted: drawn(['Did "WARNING: Loading development channels" stop the agent?', '', 'New MCP server found in .mcp.json: made-up', '', '\u276f 1. Use this and all future MCP servers in this project', '  2. Use this MCP server', '', 'enter to confirm \u00b7 esc to cancel']),
  reworded: drawn(['WARNING: Loading development channels', '', '\u276f 1. Continue without loading channels', '  2. Exit', '', 'enter to confirm \u00b7 esc to cancel']),
}

const FAKE_GATE = `import { writeFileSync } from 'node:fs'
const [result, screen] = process.argv.slice(2)
process.stdout.write(${JSON.stringify({ gate: GATE, ...NOT_THE_GATE })}[screen])
process.stdin.setRawMode(true)
process.stdin.resume()
process.stdin.on('data', (chunk) => {
  if (chunk.includes(13)) {
    writeFileSync(result, 'enter')
    process.exit(0)
  }
})
setTimeout(() => process.exit(3), 90_000)
`

/** The line Claude Code draws over a question, a little narrower than the window. */
const LINE = '\u2500'.repeat(76)
/** The old chat question's two forms as a console shows them (the recorded words), the second one also as a window of 80
 *  columns wraps it, both with other numbers, and one that takes the whole usage limit; both with a price beside or in place
 *  of their own words, the one that takes the whole limit too, one with it in the footer and one with a lone currency sign
 *  more; one with other words; and another screen, its marker unknown, under a quote of the question. No row is wider than 93 columns: a console narrower
 *  than a row breaks it inside a word, as Claude Code never does. */
const OLD_CHAT: Record<string, string[]> = {
  summary: [
    LINE,
    'This session is 3d old and 930k tokens.',
    'Resuming the full session uses a lot of your usage limits. Resuming from a summary uses less.',
    '',
    '\u276f 1. Resume from summary (instant, recommended)',
    '  2. Resume full session as-is',
    "  3. Don't ask again",
    '',
    'enter to confirm \u00b7 esc to cancel',
  ],
  conversation: [
    LINE,
    'Resume this conversation?',
    'This conversation has been inactive for 3d and is 21k tokens long. Resuming it will use',
    'about 21% of your 5-hour usage limit.',
    '',
    '\u276f 1. Resume',
    '  2. Start a new conversation     Claude can look this one up if you refer to it later',
    '',
    'enter to confirm \u00b7 esc to resume',
  ],
  narrow: [
    LINE,
    'Resume this conversation?',
    'This conversation has been inactive for 3d and is 21k tokens long. Resuming',
    'it will use about 21% of your 5-hour usage limit.',
    '',
    '\u276f 1. Resume',
    '  2. Start a new conversation  Claude can look this one up if you refer to',
    '                               it later',
    '',
    'enter to confirm \u00b7 esc to resume',
  ],
  'summary, other numbers': [
    LINE,
    'This session is 1d 3h old and 1.2m tokens.',
    'Resuming the full session uses a lot of your usage limits. Resuming from a summary uses less.',
    '',
    '\u276f 1. Resume from summary (instant, recommended)',
    '  2. Resume full session as-is',
    "  3. Don't ask again",
    '',
    'enter to confirm \u00b7 esc to cancel',
  ],
  'conversation, other numbers': [
    LINE,
    'Resume this conversation?',
    'This conversation has been inactive for 1d 3h 12m and is 310.4k tokens long. Resuming it',
    'will use about 57% of your 5-hour usage limit.',
    '',
    '\u276f 1. Resume',
    '  2. Start a new conversation     Claude can look this one up if you refer to it later',
    '',
    'enter to confirm \u00b7 esc to resume',
  ],
  'priced summary': [
    LINE,
    'This session is 3d old and 930k tokens.',
    'Resuming the full session uses a lot of your usage limits. Resuming from a summary uses less.',
    'This will be billed as extra usage, about $4.',
    '',
    '\u276f 1. Resume from summary (instant, recommended)',
    '  2. Resume full session as-is',
    "  3. Don't ask again",
    '',
    'enter to confirm \u00b7 esc to cancel',
  ],
  'priced conversation': [
    LINE,
    'Resume this conversation?',
    'This conversation has been inactive for 3d and is 21k tokens long. Resuming it will be',
    'billed as extra usage, about $4.',
    '',
    '\u276f 1. Resume',
    '  2. Start a new conversation     Claude can look this one up if you refer to it later',
    '',
    'enter to confirm \u00b7 esc to resume',
  ],
  'priced footer': [
    LINE,
    'Resume this conversation?',
    'This conversation has been inactive for 3d and is 21k tokens long. Resuming it will use',
    'about 21% of your 5-hour usage limit.',
    '',
    '\u276f 1. Resume',
    '  2. Start a new conversation     Claude can look this one up if you refer to it later',
    '',
    'enter to confirm and pay $4 \u00b7 esc to resume',
  ],
  'whole limit, priced': [
    LINE,
    'Resume this conversation?',
    'This conversation has been inactive for 1d 3h 12m and is 850.5k tokens long. Resuming it',
    'will use all of your 5-hour usage limit.',
    'This will be billed as extra usage, about $4.',
    '',
    '\u276f 1. Resume',
    '  2. Start a new conversation     Claude can look this one up if you refer to it later',
    '',
    'enter to confirm \u00b7 esc to resume',
  ],
  'lone sign': [
    LINE,
    'Resume this conversation?',
    'This conversation has been inactive for 3d and is 21k tokens long. Resuming it will use',
    'about 21% of your 5-hour usage limit.',
    '\u20ac',
    '',
    '\u276f 1. Resume',
    '  2. Start a new conversation     Claude can look this one up if you refer to it later',
    '',
    'enter to confirm \u00b7 esc to resume',
  ],
  'whole limit': [
    LINE,
    'Resume this conversation?',
    'This conversation has been inactive for 1d 3h 12m and is 850.5k tokens long. Resuming it',
    'will use all of your 5-hour usage limit.',
    '',
    '\u276f 1. Resume',
    '  2. Start a new conversation     Claude can look this one up if you refer to it later',
    '',
    'enter to confirm \u00b7 esc to resume',
  ],
  reworded: [LINE, 'Resume this conversation?', '', '\u276f 1. Continue', '  2. Start a new conversation', '', 'enter to confirm \u00b7 esc to resume'],
  quoted: [
    LINE,
    'Resume this conversation?',
    '\u276f 1. Resume',
    '  2. Start a new conversation',
    '',
    'New MCP server found in .mcp.json: made-up',
    '* 1. Use this and all future MCP servers in this project',
    '  2. Use this MCP server',
    '',
    'enter to confirm \u00b7 esc to cancel',
  ],
}

/** A sign of two UTF-16 units in one column: many versions of Windows hand over nothing for a row that holds one, and call
 *  that a success. Newer ones put U+FFFD for the sign. */
const RARE = '\u{1f6c8}'
/** What a recorded start wrote before its first key and after it, in a window of 80 by 24: the gate, then the question. */
const starts = (file: string) => JSON.parse(readFileSync(new URL(`./fixtures/${file}.json`, import.meta.url), 'utf8')).starts
const RECORDED = { ...starts('old-chat-questions'), ...starts('old-chat-numbers') }
const recorded = (name: string) => [0, 1].map((n) => RECORDED[name].parts[n].map((piece: { text: string }) => piece.text).join(''))
/** The gate and what follows its Enter, for each old chat question a fake shows. */
const ASKED: Record<string, string[]> = {
  ...Object.fromEntries(Object.entries(OLD_CHAT).map(([form, rows]) => [form, [GATE, `\u001b[2J\u001b[H${drawn(rows)}`]])),
  // The two questions as they are, and right under what they say a price, on a row Windows may not hand over.
  ...Object.fromEntries(
    ['summary', 'conversation'].map((form) => {
      const rows = OLD_CHAT[form]!.flatMap((row) => (row.startsWith('Resuming ') || row.startsWith('about ') ? [row, `${RARE} This will be billed as extra usage, about $4.`] : [row]))
      return [`${form}, a price beside a rare sign`, [GATE, `\u001b[2J\u001b[H${drawn(rows)}`]]
    }),
  ),
  // Without Windows Terminal Claude Code draws its marker as ">".
  'marker of a plain console': [GATE, `\u001b[2J\u001b[H${drawn(OLD_CHAT.conversation!)}`].map((text) => text.replaceAll('\u276f', '>')),
  // 60 rows of an old chat first, a few of them such as Windows may not hand over: the window has long left the top.
  'far down a small window': [
    [...Array.from({ length: 60 }, (_, i) => `${i % 10 ? '' : `${RARE} `}row ${i + 1} of an old chat`), GATE].join('\r\n'),
    `\u001b[2J\u001b[H${drawn(OLD_CHAT.conversation!)}`,
  ],
  'recorded summary': recorded('summary-after-warning-2.1.354-80x24'),
  'recorded conversation': recorded('conversation-after-warning-2.1.354-80x24'),
  'recorded summary, other numbers': recorded('summary-2.1.355-80x24-1d3h-941.3k'),
  'recorded conversation, other numbers': recorded('conversation-2.1.355-80x24-41m-310.4k-57%'),
  'recorded conversation, whole limit': recorded('conversation-2.1.355-80x24-1d3h12m-850.5k-all'),
}

/** The window a fake gives its console, in columns and rows; the others keep the one they are started in. */
const WINDOW: Record<string, [number, number]> = {
  'far down a small window': [100, 14],
  ...Object.fromEntries(Object.keys(ASKED).filter((form) => form.startsWith('recorded ')).map((form) => [form, [80, 24]])),
}

/** The gate, then on its Enter the old chat question: the result file counts the Enters. The question stays on the
 *  screen for 3 s after its own Enter, so a helper that went on pressing would be counted. A window of another size is
 *  set before anything is written, by a PowerShell on this very console, with 300 rows for it to move over. */
const FAKE_OLD_CHAT = `import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const [result, form] = process.argv.slice(2)
const [gate, question] = ${JSON.stringify(ASKED)}[form]
const size = ${JSON.stringify(WINDOW)}[form]
if (size) {
  spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '[Console]::SetWindowSize(' + size + '); [Console]::SetBufferSize(' + size[0] + ', 300)'], { stdio: 'inherit' })
  if (process.stdout.columns !== size[0] || process.stdout.rows !== size[1]) {
    writeFileSync(result, 'the window is ' + [process.stdout.columns, process.stdout.rows] + ', not ' + size)
    process.exit(4)
  }
}
let enters = 0
process.stdout.write(gate)
process.stdin.setRawMode(true)
process.stdin.resume()
process.stdin.on('data', (chunk) => {
  if (!chunk.includes(13)) return
  enters += 1
  writeFileSync(result, String(enters))
  if (enters === 1) process.stdout.write(question)
  if (enters === 2) setTimeout(() => process.exit(0), 3_000)
})
setTimeout(() => process.exit(3), 90_000)
`

const psQuote = (value: string) => `'${value.replace(/'/g, "''")}'`

/** A hidden console of its own (Start-Process, as the agent task's wscript gives hoai one), holding the fake gate. */
function startFakeGate(dir: string, oldChat = '', screen: 'gate' | keyof typeof NOT_THE_GATE = 'gate'): { pid: number; result: string } {
  const script = join(dir, 'fake-gate.mjs')
  const result = join(dir, 'fake-gate.result')
  writeFileSync(script, oldChat ? FAKE_OLD_CHAT : FAKE_GATE)
  const argList = [script, result, oldChat || screen].map((a) => psQuote(`"${a}"`)).join(',')
  const ps = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', `$p = Start-Process -FilePath ${psQuote(process.execPath)} -ArgumentList ${argList} -WindowStyle Hidden -PassThru; $p.Id`],
    { encoding: 'utf8', windowsHide: true, timeout: 60_000 },
  )
  const pid = Number(String(ps.stdout).trim())
  assert.ok(Number.isInteger(pid) && pid > 0, `the fake gate started (${ps.stderr})`)
  return { pid, result }
}

function runHelper(consolePid: number, logFile: string, more: string[] = [], timeoutSeconds = 60): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('powershell.exe', [...win32GateHelperArgs({ scriptDir: BIN_DIR, consolePid, timeoutSeconds, logFile }), ...more], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stderr = ''
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('exit', (code) => resolve({ code, stderr }))
  })
}

async function waitForFile(path: string, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (existsSync(path)) return true
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return existsSync(path)
}

/** Wait until a program has ended, at most `ms`; whether it has. */
async function waitForEnd(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch {
      return true
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return false
}

/** The helper's log, each line without its time and pid. */
const logged = (logFile: string) => (existsSync(logFile) ? readFileSync(logFile, 'utf8') : '').split(/\r?\n/).filter(Boolean).map((line) => line.replace(/^\S+ pid=\d+ /, ''))

/** The rows on a console as another reader has them (bin/win32-limit-screen.ps1 in its reading mode, which sends nothing),
 *  each sign beyond plain letters as its number, a long run of one sign as its length. */
function onScreen(pid: number): string {
  const read = spawnSync('powershell.exe', win32LimitHelperArgs({ helper: join(BIN_DIR, 'win32-limit-screen.ps1'), consolePid: pid, mode: 'read' })!, { encoding: 'utf8', windowsHide: true, timeout: 60_000 })
  const screen = parseHelperScreen(read.stdout)
  if (!screen) return `  not read, exit ${read.status} ${String(read.stderr).slice(0, 200)}`
  const spelled = (text: string) => text.replace(/([^\x20-\x7e])\1{9,}|[^\x20-\x7e]/g, (run) => `<${run.length > 1 ? `${run.length} x ` : ''}${run.charCodeAt(0).toString(16)}>`)
  return screen.text.split('\n').map((row, i) => `  ${String(i).padStart(2)} |${spelled(row)}`).join('\n')
}

/** A test's checks. The message of one that fails goes on with the helper's log, what the fake wrote down (its Enters) and
 *  the rows on the console, so that the output of a run on another computer is enough to see why. */
async function judged(gate: { pid: number; result: string }, logFile: string, checks: () => void | Promise<void>): Promise<void> {
  try {
    await checks()
  } catch (error) {
    const fake = existsSync(gate.result) ? readFileSync(gate.result, 'utf8') : 'nothing'
    assert.fail(`${(error as Error).message}\nthe helper's log:\n${logged(logFile).map((line) => `  ${line}`).join('\n')}\nthe fake wrote down: ${fake}\nthe console:\n${onScreen(gate.pid)}`)
  }
}

function stop(pid: number) {
  try {
    process.kill(pid)
  } catch {
    // Already gone: it exits by itself on the Enter.
  }
}

test('attached then accepted: the helper presses Enter once the gate is on screen, logs start, attached and accepted, and exits 0', { skip, timeout: 120_000 }, async () => {
  const dir = scratchDir('hoai-gate-console-')
  const logFile = join(dir, 'win32-gate-helper.log')
  const gate = startFakeGate(dir)
  try {
    const { code, stderr } = await runHelper(gate.pid, logFile)
    assert.equal(code, 0, stderr)
    assert.equal(await waitForFile(gate.result, 10_000), true, 'the fake gate got its Enter')
    const lines = readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean)
    const words = lines.map((line) => line.replace(/^\S+ pid=\d+ /, '').split(' ')[0])
    assert.deepEqual(words, ['start', 'attached', 'accepted'], lines.join('\n'))
    assert.equal(new Set(lines.map((line) => /pid=(\d+)/.exec(line)?.[1])).size, 1, 'one helper wrote all three')
  } finally {
    stop(gate.pid)
  }
})

test('the 888 condition: another process holds the log open for reading the whole time, and every line still lands (start, attached, accepted, exit 0)', { skip, timeout: 120_000 }, async () => {
  const dir = scratchDir('hoai-gate-console-')
  const logFile = join(dir, 'win32-gate-helper.log')
  writeFileSync(logFile, '')
  const reader = openSync(logFile, 'r')
  const gate = startFakeGate(dir)
  try {
    const { code, stderr } = await runHelper(gate.pid, logFile)
    assert.equal(await waitForFile(gate.result, 10_000), true, 'the fake gate got its Enter')
    assert.equal(code, 0, stderr.slice(0, 400))
    const lines = readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean)
    assert.deepEqual(lines.map((line) => line.replace(/^\S+ pid=\d+ /, '').split(' ')[0]), ['start', 'attached', 'accepted'], lines.join('\n'))
  } finally {
    closeSync(reader)
    stop(gate.pid)
  }
})

test('a log nothing can write (held exclusively): the helper still presses Enter, says why on stderr, and exits 6, not 0', { skip, timeout: 120_000 }, async () => {
  const dir = scratchDir('hoai-gate-console-')
  const logFile = join(dir, 'win32-gate-helper.log')
  writeFileSync(logFile, '')
  // libuv's UV_FS_O_EXLOCK (share nothing), which node does not export by name.
  const exclusive = openSync(logFile, constants.O_RDWR | 0x10000000)
  const gate = startFakeGate(dir)
  try {
    const { code, stderr } = await runHelper(gate.pid, logFile)
    assert.equal(await waitForFile(gate.result, 10_000), true, 'the fake gate got its Enter')
    assert.equal(code, 6, `an Enter the log cannot show is not proven (stderr: ${stderr.slice(0, 400)})`)
    assert.match(stderr, /log write refused/)
    assert.doesNotMatch(stderr, /\b(attached|accepted)\b/, 'the fallback note never reads as a pass')
  } finally {
    closeSync(exclusive)
    stop(gate.pid)
  }
  assert.equal(readFileSync(logFile, 'utf8'), '')
})

for (const [screen, what] of [['quoted', 'another question under the gate\'s words'], ['reworded', 'the gate with another first option']] as const) {
  test(`${what}: no Enter, exit 4 once the time is up, and the log says what stood there`, { skip, timeout: 120_000 }, async () => {
    const dir = scratchDir('hoai-gate-console-')
    const logFile = join(dir, 'win32-gate-helper.log')
    const gate = startFakeGate(dir, '', screen)
    try {
      const { code, stderr } = await runHelper(gate.pid, logFile, [], 8)
      assert.equal(code, 4, stderr)
      assert.equal(existsSync(gate.result), false, 'nothing was pressed')
      assert.deepEqual(logged(logFile).slice(1), ['attached', "timeout: the gate's words are on screen, its rows are not the known ones, nothing pressed"])
    } finally {
      stop(gate.pid)
    }
  })
}

for (const [form, answered] of [
  ['summary', 'summary'],
  ['conversation', 'conversation'],
  ['narrow', 'conversation'],
  ['summary, other numbers', 'summary'],
  ['conversation, other numbers', 'conversation'],
  ['whole limit', 'conversation'],
  ['marker of a plain console', 'conversation'],
  ['far down a small window', 'conversation'],
  ['recorded summary', 'summary'],
  ['recorded conversation', 'conversation'],
  ['recorded summary, other numbers', 'summary'],
  ['recorded conversation, other numbers', 'conversation'],
  ['recorded conversation, whole limit', 'conversation'],
] as const) {
  test(`the old chat question after the gate (${form}): one more Enter, on the row that keeps the chat, logged, and exit 0`, { skip, timeout: 120_000 }, async () => {
    const dir = scratchDir('hoai-gate-console-')
    const logFile = join(dir, 'win32-gate-helper.log')
    const gate = startFakeGate(dir, form)
    try {
      const { code, stderr } = await runHelper(gate.pid, logFile)
      await judged(gate, logFile, async () => {
        assert.equal(code, 0, stderr)
        assert.deepEqual(logged(logFile).slice(1), ['attached', 'accepted', `old chat answered: ${answered}`])
        assert.equal(await waitForEnd(gate.pid, 20_000), true, 'the question ends 3 s after its Enter')
        assert.equal(readFileSync(gate.result, 'utf8'), '2', 'the gate and the question got one Enter each')
      })
    } finally {
      stop(gate.pid)
    }
  })
}

for (const [form, what] of [
  ['reworded', 'the old chat question with other words on the marked row'],
  ['priced summary', 'the summary question with a price after its own words'],
  ['priced conversation', 'the old chat question with a price in its words'],
  ['summary, a price beside a rare sign', 'the summary question with a price on a row that Windows may not hand over'],
  ['conversation, a price beside a rare sign', 'the old chat question with a price on a row that Windows may not hand over'],
  ['priced footer', 'the old chat question with a price in its footer'],
  ['lone sign', 'the old chat question with nothing but a currency sign more than its own words'],
  ['whole limit, priced', 'the old chat question that takes all of the usage limit, with a price under that'],
  ['quoted', 'another screen under a quote of the old chat question'],
] as const) {
  test(`${what}: no Enter for it, and the gate still exits 0 once the watch is over`, { skip, timeout: 120_000 }, async () => {
    const dir = scratchDir('hoai-gate-console-')
    const logFile = join(dir, 'win32-gate-helper.log')
    const gate = startFakeGate(dir, form)
    try {
      const { code, stderr } = await runHelper(gate.pid, logFile, ['-OldChatSeconds', '5'])
      await judged(gate, logFile, () => {
        assert.equal(code, 0, stderr)
        assert.equal(readFileSync(gate.result, 'utf8'), '1', 'the gate got its Enter, the question none')
        assert.deepEqual(logged(logFile).slice(1), ['attached', 'accepted', 'old chat: a question is on screen that HOAI does not answer by itself. It may cost money, so nothing was pressed'])
      })
    } finally {
      stop(gate.pid)
    }
  })
}
