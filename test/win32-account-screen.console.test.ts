/**
 * The real bin/win32-account-screen.ps1 against a FAKE console: a hidden console holding a small node
 * program that shows Claude Code's account screens, moves its marker as Claude does, repaints late when
 * told to, and records every key byte and every row an Enter picked. Never a real claude, a real agent
 * or a real login: that program is the only thing the helper attaches to. Windows only (console API
 * through PowerShell 5.1); skipped elsewhere.
 *
 * What only this file proves: the arrows and the Enter arrive in a real console as ESC [ B, ESC [ A and
 * CR, once each; the rows read back pass the rules; a late repaint gets no second arrow; a screen that
 * changed, a row nobody could read, another login and a bad argument get nothing; a claude that has ended, or a start that is not
 * its pid's, gets nothing either, asked right before the key; and the watch ends by itself.
 *
 * Run: npx tsx --test test/win32-account-screen.console.test.ts
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { consoleAccountScreen, walkAccountScreen, win32AccountHelperArgs } from '../lib/account-keys.mjs'
import { ACCOUNT_HEAD } from '../lib/account-screen.mjs'
import { CHAT, LOGIN_B, LOGIN_C, accountScreen, confirmScreen, windowsScreen } from './helpers/account-screens'
import { scratchDir } from './helpers/scratch-dirs'

const skip = process.platform !== 'win32' ? 'the helper drives the Windows console API' : false
const BIN_DIR = fileURLToPath(new URL('../bin/', import.meta.url)).replace(/[\\/]+$/, '')

// Every key is taken at once; only the paint is late, as in a busy Claude.
const FAKE_CLAUDE = `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
const [specFile, keysFile, picksFile] = process.argv.slice(2)
const spec = JSON.parse(readFileSync(specFile, 'utf8'))
writeFileSync(keysFile, '')
writeFileSync(picksFile, '')
let name = spec.start
let at = spec.at[name] ?? 0
const paint = () => process.stdout.write('\\x1b[2J\\x1b[H' + (spec.screens[name][at] ?? ''))
paint()
process.stdin.setRawMode(true)
process.stdin.resume()
process.stdin.on('data', (chunk) => {
  appendFileSync(keysFile, Buffer.from(chunk).toString('hex') + '\\n')
  for (const key of chunk.toString('latin1').match(/\\x1b\\[[A-Z]|[^]/g) ?? []) {
    const rows = spec.screens[name].length
    if (key === '\\x1b[A') at = Math.max(0, at - 1)
    else if (key === '\\x1b[B') at = Math.min(rows - 1, at + 1)
    else if (key === '\\r') {
      appendFileSync(picksFile, name + ':' + at + '\\n')
      name = name === 'account' && at === 2 ? 'confirm' : 'chat'
      at = spec.at[name] ?? 0
    }
  }
  setTimeout(paint, spec.lateMs)
})
setTimeout(() => process.exit(3), 170_000)
`

const psQuote = (value: string) => `'${value.replace(/'/g, "''")}'`
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function startFakeClaude(opts: { start?: 'account' | 'confirm' | 'chat'; lateMs?: number; marker?: '>' | '❯'; chat?: string; under?: string } = {}) {
  const dir = scratchDir('hoai-account-console-')
  const [script, spec, keys, picks] = ['fake-claude.mjs', 'spec.json', 'keys.txt', 'picks.txt'].map((f) => join(dir, f)) as [string, string, string, string]
  writeFileSync(script, FAKE_CLAUDE)
  const drawn = (text: string) => (opts.marker === '❯' ? text : windowsScreen(text)).replace(ACCOUNT_HEAD, opts.under ? `${ACCOUNT_HEAD}\n${opts.under}` : ACCOUNT_HEAD)
  const screens = { account: [0, 1, 2, 3].map((at) => drawn(accountScreen({ at }))), confirm: [0, 1].map((at) => drawn(confirmScreen({ at }))), chat: [opts.chat ?? CHAT] }
  writeFileSync(spec, JSON.stringify({ start: opts.start ?? 'account', at: { account: 0, confirm: 1 }, lateMs: opts.lateMs ?? 0, screens }))
  const argList = [script, spec, keys, picks].map((a) => psQuote(`"${a}"`)).join(',')
  const ps = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', `$p = Start-Process -FilePath ${psQuote(process.execPath)} -ArgumentList ${argList} -WindowStyle Hidden -PassThru; $p.Id`],
    { encoding: 'utf8', windowsHide: true, timeout: 60_000 },
  )
  const pid = Number(String(ps.stdout).trim())
  assert.ok(Number.isInteger(pid) && pid > 0, `the fake Claude started (${ps.stderr})`)
  const lines = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : [])
  return {
    pid,
    keys: () => lines(keys),
    picks: () => lines(picks),
    stop: () => {
      try {
        process.kill(pid)
      } catch {
        // already gone
      }
    },
  }
}

/** What a press is bound to: the stop and the session of this claude, as its daemon writes them down, and both still so. */
function bound(claudePid: number): Record<string, string | undefined> {
  const dir = scratchDir('hoai-account-binding-')
  const [statePath, stopPath] = [join(dir, 'state.json'), join(dir, 'stop.json')]
  const session = { sessionId: 's', sessionGeneration: 'g' }
  const stop = { key: 'k', ...session, frame: 'f', validFrom: 5 }
  writeFileSync(statePath, JSON.stringify({ claudePid, ...session }))
  writeFileSync(stopPath, JSON.stringify({ ...stop, actionable: true }))
  return { ...process.env, HOAI_ACCOUNT_BINDING: JSON.stringify({ statePath, stopPath, ...stop }) }
}

async function answer(pid: number, login: string | null, waitForMs = 40_000): Promise<any> {
  // the fake Claude is the console and the claude on it
  const env = bound(pid)
  const exec: any = async (_file: string, args: string[]) => run(args, env)
  const screen = consoleAccountScreen({ consolePid: pid, claudePid: pid, seconds: 150, helperDir: BIN_DIR, exec })
  try {
    // the fake Claude is the one claude, and nobody else walks its console
    const free = { key() {}, seen() {}, release() {} }
    return await walkAccountScreen({ ownerApproved: true, look: screen.look, press: screen.press, login: () => login, now: Date.now, waitForMs, claude: () => pid, claim: () => free })
  } finally {
    screen.close()
  }
}

/** One helper run to its end. */
function run(args: string[], env: Record<string, string | undefined> = process.env): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('powershell.exe', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}

for (const [marker, lateMs] of [['>', 0], ['>', 1_500], ['❯', 0]] as const) {
  test(`both screens are answered in a real console, the marker a "${marker}", repainted ${lateMs} ms late: five keys, Copy and Continue`, { skip, timeout: 240_000 }, async () => {
    const claude = startFakeClaude({ lateMs, marker })
    try {
      const result = await answer(claude.pid, LOGIN_B)
      assert.deepEqual([result.outcome, result.why, result.answered], ['answered', 'answered', ['account', 'copy']])
      assert.deepEqual(claude.keys(), ['1b5b42', '1b5b42', '0d', '1b5b41', '0d'], 'down, down, Enter, up, Enter, and nothing else')
      assert.deepEqual(claude.picks(), ['account:2', 'confirm:0'])
    } finally {
      claude.stop()
    }
  })
}

test('another login on the screen, or none known: not one key reaches the console', { skip, timeout: 240_000 }, async () => {
  const claude = startFakeClaude()
  try {
    for (const [login, why] of [[LOGIN_C, 'other_login'], [null, 'login_unknown']] as const) {
      const result = await answer(claude.pid, login)
      assert.deepEqual([result.outcome, result.gate, result.why], ['refused', 'account', why])
    }
    await sleep(1_500)
    assert.deepEqual(claude.keys(), [])
  } finally {
    claude.stop()
  }
})

test('a row under the heading that nobody could read: not one key reaches the console', { skip, timeout: 240_000 }, async () => {
  // A sign of two UTF-16 units, alone on its row: many versions of Windows hand over nothing for it, newer ones U+FFFD.
  const claude = startFakeClaude({ under: '\u{1f6c8}' })
  try {
    const result = await answer(claude.pid, LOGIN_B)
    assert.deepEqual([result.outcome, result.gate, result.why], ['refused', 'account', 'row_unread'], result.words)
    await sleep(1_500)
    assert.deepEqual(claude.keys(), [])
  } finally {
    claude.stop()
  }
})

test('a press on a screen that is not the approved one, and every bad argument, sends nothing', { skip, timeout: 240_000 }, async () => {
  const claude = startFakeClaude()
  try {
    await sleep(3_000)
    const stale = await run(win32AccountHelperArgs({ helperDir: BIN_DIR, consolePid: claude.pid, claudePid: claude.pid, mode: 'press', key: 'enter', expectHash: 'a'.repeat(64), claudeStart: '133790123456789012' })!)
    assert.equal(stale.code, 7, stale.stderr)
    const base = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(BIN_DIR, 'win32-account-screen.ps1')]
    const me = ['-ConsolePid', String(claude.pid), '-ClaudePid', String(claude.pid)]
    for (const args of [
      ['-ConsolePid', `${claude.pid}x`, '-ClaudePid', String(claude.pid), '-Mode', 'press', '-Key', 'enter', '-ExpectHash', 'a'.repeat(64), '-ClaudeStart', '133790123456789012'],
      [...me, '-Mode', 'press', '-Key', 'escape', '-ExpectHash', 'a'.repeat(64), '-ClaudeStart', '133790123456789012'],
      [...me, '-Mode', 'press', '-Key', '3', '-ExpectHash', 'a'.repeat(64), '-ClaudeStart', '133790123456789012'],
      [...me, '-Mode', 'press', '-Key', 'enter', '-ClaudeStart', '133790123456789012'],
      [...me, '-Mode', 'press', '-ExpectHash', 'a'.repeat(64), '-ClaudeStart', '133790123456789012'],
      [...me, '-Mode', 'type', '-Key', 'enter', '-ExpectHash', 'a'.repeat(64), '-ClaudeStart', '133790123456789012'],
      [...me, '-Mode', 'press', '-Key', 'enter', '-ExpectHash', 'a'.repeat(64)],
      [...me, '-Mode', 'press', '-Key', 'enter', '-ExpectHash', 'a'.repeat(64), '-ClaudeStart', '0'],
      ['-ConsolePid', String(claude.pid), '-Mode', 'press', '-Key', 'enter', '-ExpectHash', 'a'.repeat(64), '-ClaudeStart', '133790123456789012'],
    ]) assert.notEqual((await run([...base, ...args])).code, 0, args.join(' '))
    await sleep(1_500)
    assert.deepEqual(claude.keys(), [])
  } finally {
    claude.stop()
  }
})

for (const [label, chat, said] of [
  ['live chat', CHAT, 'HOAI-SCREEN-CLEAR LIVE'],
  ['copy in progress', '  \u25cf Copying the session...', 'HOAI-SCREEN-CLEAR'],
  ['a wrapped heading', CHAT + '\nThis session belongs to\nanother account', 'HOAI-SCREEN-PARTIAL'],
  ['one option', CHAT + '\n> Continue', 'HOAI-SCREEN-PARTIAL'],
  // No live chat and no question under the box either, as lib/account-screen.mjs accountScreenInfo says.
  ['mixed rows above a box', 'This session belongs to another account\n' + CHAT, 'HOAI-SCREEN-CLEAR'],
  ['first border cell above a box', '▔\n' + CHAT, 'HOAI-SCREEN-CLEAR'],
  ['a status line under the box', CHAT + '\n  opus-5 | main | 42% context', 'HOAI-SCREEN-CLEAR LIVE'],
  ['multiline draft', CHAT.replace('❯ ', '❯ typing\n  second line'), 'HOAI-SCREEN-CLEAR LIVE'],
] as const) {
  test(`the watch reports ${label} with one plain line, ${said}, and ends when its time is up`, { skip, timeout: 120_000 }, async () => {
    const claude = startFakeClaude({ start: 'chat', chat })
    try {
      await sleep(2_000)
      const out = await run(win32AccountHelperArgs({ helperDir: BIN_DIR, consolePid: claude.pid, claudePid: claude.pid, mode: 'watch', seconds: 4 })!)
      assert.equal(out.code, 0, out.stderr)
      const [first, ...lines] = out.stdout.split(/\r?\n/).filter(Boolean)
      assert.match(first ?? '', /^HOAI-CLAUDE [1-9][0-9]{0,17}$/, 'first, once: when the claude started')
      assert.ok(lines.length >= 3, `${lines.length} looks`)
      // a screen that is neither comes with the size of the window, and nothing else
      const size = said === 'HOAI-SCREEN-CLEAR' ? / [1-9]\d*x[1-9]\d*$/ : /$/
      assert.deepEqual([...new Set(lines.map((row) => (size.test(row) ? row.replace(size, '') : `no size: ${row}`)))], [said])
      const stale = await run(win32AccountHelperArgs({ helperDir: BIN_DIR, consolePid: claude.pid, claudePid: claude.pid, mode: 'press', key: 'enter', expectHash: 'a'.repeat(64), claudeStart: '133790123456789012' })!)
      assert.equal(stale.code, said === 'HOAI-SCREEN-CLEAR LIVE' ? 9 : 7, stale.stderr)
      assert.deepEqual(claude.keys(), [], 'a watch sends nothing')
    } finally {
      claude.stop()
    }
  })
}

test('the watch ends with exit 2 when the agent is gone, and when there was never one', { skip, timeout: 120_000 }, async () => {
  const claude = startFakeClaude()
  const watching = run(win32AccountHelperArgs({ helperDir: BIN_DIR, consolePid: claude.pid, claudePid: claude.pid, mode: 'watch', seconds: 90 })!)
  await sleep(6_000)
  claude.stop()
  assert.equal((await watching).code, 2)
  const gone = await run(win32AccountHelperArgs({ helperDir: BIN_DIR, consolePid: claude.pid, claudePid: claude.pid, mode: 'watch', seconds: 5 })!)
  assert.equal(gone.code, 2, gone.stdout + gone.stderr)
  assert.doesNotMatch(gone.stdout, /HOAI-SCREEN/)
})

test('a key goes only to the claude the walk began with: a start that is not its pid\'s, or a claude that has ended, gets nothing; the right one gets its key', { skip, timeout: 240_000 }, async () => {
  const owner = startFakeClaude()
  const other = startFakeClaude({ start: 'chat' })
  try {
    await sleep(3_000)
    /** One short watch of the owner's console for `claudePid`: the start it says, and the screen's hash. */
    const look = async (claudePid: number) => {
      const out = await run(win32AccountHelperArgs({ helperDir: BIN_DIR, consolePid: owner.pid, claudePid, mode: 'watch', seconds: 2 })!)
      const lines = out.stdout.split(/\r?\n/).filter(Boolean)
      const hash = /^HOAI-SCREEN ([0-9a-f]{64}) /.exec(lines.find((row) => row.startsWith('HOAI-SCREEN ')) ?? '')?.[1] ?? ''
      return { said: lines[0] ?? '', start: /^HOAI-CLAUDE ([1-9][0-9]{0,17})$/.exec(lines[0] ?? '')?.[1] ?? '', hash, out }
    }
    const press = (claudePid: number, claudeStart: string, expectHash: string, env?: Record<string, string | undefined>) =>
      run(win32AccountHelperArgs({ helperDir: BIN_DIR, consolePid: owner.pid, claudePid, mode: 'press', key: 'down', expectHash, claudeStart })!, env ?? bound(claudePid))
    const theirs = await look(other.pid)
    assert.ok(theirs.start && theirs.hash, theirs.out.stdout + theirs.out.stderr)
    // its pid, with a start that is not its own: another process, as when the pid was given again
    const wrong = await press(other.pid, String(BigInt(theirs.start) + BigInt(1)), theirs.hash)
    assert.equal(wrong.code, 8, wrong.stdout + wrong.stderr)
    // itself, by its pid and its start, and alive: but it is on a console of its own, and this one is the owner's
    const elsewhere = await press(other.pid, theirs.start, theirs.hash)
    assert.equal(elsewhere.code, 2, elsewhere.stdout + elsewhere.stderr)
    other.stop()
    let after = await look(other.pid)
    for (let i = 0; i < 10 && after.said !== 'HOAI-CLAUDE UNREADABLE'; i++) after = await look(other.pid)
    assert.equal(after.said, 'HOAI-CLAUDE UNREADABLE', 'a claude that has ended has no start to read')
    const ended = await press(other.pid, theirs.start, theirs.hash)
    assert.equal(ended.code, 8, ended.stdout + ended.stderr)
    await sleep(1_500)
    assert.deepEqual(owner.keys(), [], 'not one key reached the console')
    // the claude that is there, by its own pid and start: its key
    const own = await look(owner.pid)
    assert.ok(own.start && own.hash, own.out.stdout + own.out.stderr)
    // but not without what the tap was for
    const { HOAI_ACCOUNT_BINDING: _, ...unbound } = process.env
    assert.equal((await press(owner.pid, own.start, own.hash, unbound)).code, 8)
    assert.equal((await press(owner.pid, own.start, own.hash, bound(other.pid))).code, 8)
    await sleep(1_500)
    assert.deepEqual(owner.keys(), [])
    const sent = await press(owner.pid, own.start, own.hash)
    assert.equal(sent.code, 0, sent.stdout + sent.stderr)
    await sleep(1_500)
    assert.deepEqual(owner.keys(), ['1b5b42'])
  } finally {
    owner.stop()
    other.stop()
  }
})
