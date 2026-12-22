/**
 * The real bin/win32-accept-dev-channels.ps1 against a FAKE console (board row d806c69f).
 *
 * The console is a hidden one holding a small node program that prints the dev-channels gate's
 * marker text and waits for one Enter, the way Claude Code's gate does. Never a real claude: that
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
 * Enter, on the row that keeps the chat, however long it stays up; with other words on that row, or
 * another screen under a quote of the question, it gets none.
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
import { scratchDir } from './helpers/scratch-dirs'

const skip = process.platform !== 'win32' ? 'the helper drives the Windows console API' : false
const BIN_DIR = fileURLToPath(new URL('../bin/', import.meta.url)).replace(/[\\/]+$/, '')

const FAKE_GATE = `import { writeFileSync } from 'node:fs'
const result = process.argv[2]
process.stdout.write('WARNING: Loading development channels\\n\\n  1. I am using this for local development\\n  2. Exit\\n')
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

/** The old chat question's two forms as a console shows them (the recorded rows), the second one also as a window of 80
 *  columns wraps it; one with other words; and another screen, its marker unknown, under a quote of the question. */
const OLD_CHAT: Record<string, string[]> = {
  summary: [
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
    'Resume this conversation?',
    'This conversation has been inactive for 3d and is 21k tokens long.',
    '',
    '\u276f 1. Resume',
    '  2. Start a new conversation     Claude can look this one up if you refer to it later',
    '',
    'enter to confirm \u00b7 esc to resume',
  ],
  narrow: [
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
  reworded: ['Resume this conversation?', '', '\u276f 1. Continue', '  2. Start a new conversation', '', 'enter to confirm \u00b7 esc to resume'],
  quoted: [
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

/** The gate, then on its Enter a cleared screen with the old chat question: the result file counts the Enters. The
 *  question stays on the screen for 3 s after its own Enter, so a helper that went on pressing would be counted. */
const FAKE_OLD_CHAT = `import { writeFileSync } from 'node:fs'
const [result, form] = process.argv.slice(2)
const QUESTION = ${JSON.stringify(OLD_CHAT)}[form]
let enters = 0
process.stdout.write('WARNING: Loading development channels\\n\\n  1. I am using this for local development\\n  2. Exit\\n')
process.stdin.setRawMode(true)
process.stdin.resume()
process.stdin.on('data', (chunk) => {
  if (!chunk.includes(13)) return
  enters += 1
  writeFileSync(result, String(enters))
  if (enters === 1) process.stdout.write('\\x1b[2J\\x1b[H' + QUESTION.join('\\n') + '\\n')
  if (enters === 2) setTimeout(() => process.exit(0), 3_000)
})
setTimeout(() => process.exit(3), 90_000)
`

const psQuote = (value: string) => `'${value.replace(/'/g, "''")}'`

/** A hidden console of its own (Start-Process, as the agent task's wscript gives hoai one), holding the fake gate. */
function startFakeGate(dir: string, oldChat = ''): { pid: number; result: string } {
  const script = join(dir, 'fake-gate.mjs')
  const result = join(dir, 'fake-gate.result')
  writeFileSync(script, oldChat ? FAKE_OLD_CHAT : FAKE_GATE)
  const argList = [script, result, ...(oldChat ? [oldChat] : [])].map((a) => psQuote(`"${a}"`)).join(',')
  const ps = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', `$p = Start-Process -FilePath ${psQuote(process.execPath)} -ArgumentList ${argList} -WindowStyle Hidden -PassThru; $p.Id`],
    { encoding: 'utf8', windowsHide: true, timeout: 60_000 },
  )
  const pid = Number(String(ps.stdout).trim())
  assert.ok(Number.isInteger(pid) && pid > 0, `the fake gate started (${ps.stderr})`)
  return { pid, result }
}

function runHelper(consolePid: number, logFile: string, more: string[] = []): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('powershell.exe', [...win32GateHelperArgs({ scriptDir: BIN_DIR, consolePid, timeoutSeconds: 60, logFile }), ...more], {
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

for (const [form, logged] of [['summary', 'summary'], ['conversation', 'conversation'], ['narrow', 'conversation']] as const) {
  test(`the old chat question after the gate (${form}): one more Enter, on the row that keeps the chat, logged, and exit 0`, { skip, timeout: 120_000 }, async () => {
    const dir = scratchDir('hoai-gate-console-')
    const logFile = join(dir, 'win32-gate-helper.log')
    const gate = startFakeGate(dir, form)
    try {
      const { code, stderr } = await runHelper(gate.pid, logFile)
      assert.equal(code, 0, stderr)
      assert.equal(await waitForEnd(gate.pid, 20_000), true, 'the question ends 3 s after its Enter')
      assert.equal(readFileSync(gate.result, 'utf8'), '2', 'the gate and the question got one Enter each')
      const lines = readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => line.replace(/^\S+ pid=\d+ /, ''))
      assert.deepEqual(lines.slice(1), ['attached', 'accepted', `old chat answered: ${logged}`], lines.join('\n'))
    } finally {
      stop(gate.pid)
    }
  })
}

for (const [form, what] of [['reworded', 'the old chat question with other words on the marked row'], ['quoted', 'another screen under a quote of the old chat question']] as const) {
  test(`${what}: no Enter for it, and the gate still exits 0 once the watch is over`, { skip, timeout: 120_000 }, async () => {
    const dir = scratchDir('hoai-gate-console-')
    const logFile = join(dir, 'win32-gate-helper.log')
    const gate = startFakeGate(dir, form)
    try {
      const { code, stderr } = await runHelper(gate.pid, logFile, ['-OldChatSeconds', '5'])
      assert.equal(code, 0, stderr)
      assert.equal(readFileSync(gate.result, 'utf8'), '1', 'the gate got its Enter, the question none')
      const lines = readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => line.replace(/^\S+ pid=\d+ /, ''))
      assert.deepEqual(lines.slice(1), ['attached', 'accepted', 'old chat: none answered in 5 s'], lines.join('\n'))
    } finally {
      stop(gate.pid)
    }
  })
}
