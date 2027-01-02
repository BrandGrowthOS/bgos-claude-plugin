/**
 * account-keys: how a verified owner tap answers Claude Code's account screen, one key at a time. The
 * rules (which screen, which row, whose login) are lib/account-screen.mjs; the effects live here.
 *
 *   walkAccountScreen(...)      from the first look to "Continue", on any screen that can be read and
 *                               given a key
 *   consoleAccountScreen(...)   the console of a Windows agent, through bin/win32-account-screen.ps1:
 *                               one hidden helper prints the screen while an account heading is on it,
 *                               and one short helper per key writes it, only when the screen still has
 *                               the approved hash
 *   watchConsoleAccount(...)    read only, for a start on Windows (bin/hoai-core.mjs)
 *   win32ShimClaude(...)        the claude under the npm shim (cmd.exe /c claude.cmd), the process a key is
 *                               checked against, not cmd.exe
 *   tmuxAccountScreen(...)      a tmux pane on macOS and Linux: the pane is read again right before a key, and tmux sends it only
 *                               while the question still stands there, in one step
 *   consoleLease(...)           one walk at a time on a console, across processes
 *
 * THE RULE OF THE KEYS: one key, then nothing until the screen shows what that key did. An arrow has
 * worked when the marker is read one row further; Enter on Copy when the confirm screen is read; Enter
 * on Continue when a live session is read where the screen was. A repaint can come seconds late on a busy computer, and an
 * arrow sent meanwhile would still be on its way when the marker reaches the wanted row: the Enter
 * after it would pick the row below Copy, "Continue, and don't ask again". So a key that has not shown
 * is only waited for, never sent again, and one that never shows ends the walk with a name.
 *
 * ONE WALK, ONE CLAUDE, ONE CONSOLE. Concurrent walks could each send their arrow before the
 * other's showed. A walk holds the console
 * before its first key (consoleLease), asks before every look and every key whether the claude it began
 * with is still the one there, and ends when its screen goes away with an arrow out. The claude is that
 * PROCESS, known by its pid and its start: a pid alone may be another process's once its own ended. The
 * screen asks for both again right before it writes the key (on Windows the press helper itself, after
 * its own start of a second or two, in which a claude killed from outside would otherwise leave the key
 * in the console for the next one, whose screen opens on Exit), and a start it cannot read sends no
 * key. Its first key waits
 * until the account screen has stood KEY_WAIT_MS: a key an earlier walk left in the console, for a claude
 * that ended before it read it, is read with the new screen and has shown by then. After Continue, the
 * chat counts as copied only once a live session is seen (lib/account-screen.mjs recoveredChat).
 *
 * There are three keys in this file, and no way to pass another or any text. The login is compared
 * here and never given to another process: no command line carries it.
 */

import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { win32 } from 'node:path'

import { PANE_WIDTH_ROW, accountHeadRow, planAccountScreen, sameAccountContext, recoveredChat } from './account-screen.mjs'
import { KEY_KEPT, KEY_SENT, SCREEN_EXEC_TIMEOUT_MS, cursorOf, defaultLimitHelperDir, parseHelperScreen, sha256Hex, tmuxCaptureArgs, tmuxCursorArgs, tmuxEnterArgs, tmuxPanePidArgs } from './limit-keys.mjs'
import { marksFrom } from './limit-screen.mjs'

/**
 * One tmux call for an account read: the pane, then its width as one more row (`hoai-pane-width:<n>`). A
 * capture leaves out the blank cells at the end of each row, so the width cannot be read off the rows,
 * and the menu's rule must be exactly as wide as the pane (lib/account-screen.mjs). The second command
 * runs only after the first, in the same call, so the two describe the same pane.
 * @param {string} socket
 */
export function tmuxAccountCaptureArgs(socket) {
  return [...tmuxCaptureArgs(socket), ';', 'display-message', '-p', '-t', `=${socket}:`, `${PANE_WIDTH_ROW}#{pane_width}`]
}
import { joinDir } from './agent-inventory.mjs'
import { parseWin32ProcessRows, win32ShimTargets } from './process-tree.mjs'

export const WIN32_ACCOUNT_HELPER_FILE = 'win32-account-screen.ps1'
/** How long a key may take to show. */
export const KEY_WAIT_MS = 15_000
/** Arrows in one walk: both screens need three, so more means the screen is not the one it looks like. */
export const MAX_ARROWS = 6
/** A refusal has to hold this long: a screen that is half painted looks wrong for a moment. */
const REFUSE_HOLD_MS = 2_000
/** An account screen that never reads the same twice is given up on. */
const SETTLE_MS = 15_000
const TMUX_LOOK_MS = 400
/** How long after a start the Windows console is watched for the screen. */
export const START_WATCH_SECONDS = 300
/** The longest a console helper may go without a line: the first comes after a PowerShell start and a
 *  compile, the others every 0.4 s. */
export const FIRST_LOOK_LIMIT_MS = 30_000
export const LOOK_LIMIT_MS = 10_000
/** In an agent's state folder: the files of the walk that holds its console (consoleLease). */
export const ACCOUNT_CONSOLE_DIR = 'account-console'
/** A holder that has had the console this long without a key has hung: it holds it no more. */
const LEASE_MS = 10 * 60_000
const LEASE_NAME_RE = /^walk-\d+-[0-9a-f]{12}\.json$/

const TMUX_KEYS = Object.freeze({ up: 'Up', down: 'Down', enter: 'Enter' })

/**
 * @typedef {'up' | 'down' | 'enter'} AccountKey
 * @typedef {'sent' | 'changed' | 'recovered' | 'not_sent' | 'gone' | 'unknown'} PressAnswer `changed`, `not_sent` and
 *   `gone`: no key went out, for certain; `gone`: the claude was not that process any more, asked right
 *   before the key. `unknown`: it may have.
 * @typedef {{ text: string, hash: string | null, partial?: boolean, live?: boolean, size?: { rows: number, width: number } } | { ended: string }} Look
 *   `live`: a console helper saw no account heading and a session up (it sends no text then). `size`: it saw neither, in a window this big.
 * @typedef {{ look: () => Promise<Look>, press: (key: AccountKey, hash: string | null, claudePid: number) => Promise<PressAnswer>, close: () => void }} AccountScreen
 *   `press`: for the claude the walk began with, by its pid; the screen knows its start.
 * @typedef {{ outcome: 'answered' | 'refused' | 'stuck' | 'unreadable' | 'held' | 'ended' | 'none', gate: 'account' | 'copy' | null,
 *   why: string, answered: Array<'account' | 'copy'>, keySent: boolean, recovered?: boolean }} AccountResult
 */

/**
 * Answer the account screen: "Copy to <login> and continue", then "Continue".
 * @param {{ look: AccountScreen['look'], press: AccountScreen['press'], login: () => string | null, now: () => number,
 *   waitForMs: number, enough?: () => boolean, beforeFirstKey?: () => boolean, claude: (continued?: boolean) => number | null,
 *   claim: () => Lease | null, claimWaitMs?: number, approvedFrame?: string | null, ownerApproved?: boolean }} ctx `login`: read again at every look, so a second
 *   switch in between is seen. `waitForMs`: how long to look for the screen at all; `enough`: or until this
 *   says so. `beforeFirstKey`: writes the record of this try; false, and no key goes out. `claude`: the pid
 *   of the claude on this screen now, null when there is none; keys go only to the one the walk began with.
 *   Asked with true once Continue is sent: the copy may be another session of that same claude.
 *   `claim`: the console for this walk (consoleLease), null while another holds it; `claimWaitMs`: how long
 *   to wait for it.
 * @returns {Promise<AccountResult>}
 */
export async function walkAccountScreen({ look, press, login, now, waitForMs, enough = () => false, beforeFirstKey = () => true, claude, claim, claimWaitMs = 0, approvedFrame = undefined, ownerApproved = false }) {
  const startedAt = now()
  /** @type {Array<'account' | 'copy'>} */
  const answered = []
  /** The key whose effect has not been read yet. @type {{ key: AccountKey, gate: 'account' | 'copy', at: number, want: number, atMs: number } | null} */
  let sent = null
  let keySent = false
  let recorded = false
  let arrows = 0
  let before = null
  let menu = null
  let gone = 0
  let seenAt = null
  let unsettledSince = null
  /** @type {{ why: string, sinceMs: number } | null} */
  let refused = null
  /** The console, once this walk holds it. @type {Lease | null} */
  let lease = null
  let busySince = null
  const end = (outcome, gate, why) => {
    // A key that has not shown may still land: the console stays held until it could have.
    lease?.release(sent ? sent.atMs : null)
    lease = null
    return { outcome, gate, why, answered, keySent }
  }
  if (typeof claude !== 'function' || typeof claim !== 'function') return end('ended', null, 'no_claude')
  const forClaude = claude()
  if (forClaude === null) return end('ended', null, 'no_claude')

  for (;;) {
    const read = await look()
    const gate = sent?.gate ?? (answered.length ? 'copy' : seenAt === null ? null : 'account')
    if ('ended' in read) return end('ended', gate, read.ended)
    // Ended, or started again: whatever stands here now is not what this walk was answering.
    // After Continue (`true`) no key is ever planned again, only its effect is read.
    if (claude(sent?.gate === 'copy' && sent.key === 'enter') !== forClaude) return end('ended', gate, 'claude_changed')
    const settled = read.text === before
    before = read.text
    unsettledSince = settled ? null : (unsettledSince ?? now())
    const plan = planAccountScreen(read.text, { login: ownerApproved === true ? login() : null, ownerApproved })
    if (read.partial && !ownerApproved) return end('refused', 'account', 'owner_required')
    const up = plan.act !== 'none'

    // A live frame consumes this episode's authorization even before a
    // first key or between repaints. The read-only startup watch keeps looking.
    if (ownerApproved && !up && (read.live === true || recoveredChat(read.text))) {
      if (sent?.key === 'enter' && sent.gate === 'copy') {
        answered.push('copy')
        sent = null
        return end('answered', null, 'answered')
      }
      if (sent?.key === 'enter') {
        answered.push('account')
        return { ...end('stuck', 'copy', 'no_confirm_screen'), recovered: true }
      }
      return { ...end('none', null, keySent ? 'screen_went_away' : plan.why), recovered: true }
    }

    // A card binds the first frame, including the marker. While a key
    // is outstanding, only that key's own repaint may change the menu.
    // The last Enter can only wait for recovery. It never plans more keys.
    if (ownerApproved && !(sent?.gate === 'copy' && sent.key === 'enter')) {
      if (plan.act === 'refuse') {
        if (sent?.key === 'enter' && sent.gate === 'account' && plan.gate === 'copy') answered.push('account')
        return end('refused', plan.gate, plan.why)
      }
      if (!up && (menu || approvedFrame !== undefined)) return end('none', null, 'screen_went_away')
      if (plan.act === 'press') {
        if (!keySent && approvedFrame !== undefined && sha256Hex(read.text) !== approvedFrame) return end('ended', null, 'screen_changed')
        const shape = read.text.replace(/^  [❯>] /gm, '    ')
        if (menu && menu.gate !== plan.gate) {
          if (sent?.key !== 'enter' || sent.gate !== 'account' || plan.gate !== 'copy') return end('stuck', plan.gate, 'came_back')
          if (!sameAccountContext(menu.shape, shape)) return end('ended', plan.gate, 'screen_changed')
        } else if (menu && (shape !== menu.shape || (!settled && (!sent || sent.key === 'enter')))) {
          return end('ended', plan.gate, 'screen_changed')
        }
        menu = { gate: plan.gate, shape }
      }
    }

    if (sent) {
      gone = up ? 0 : gone + 1
      if (sent.key === 'enter') {
        if (sent.gate === 'account' && up && plan.gate === 'copy') {
          answered.push('account')
          sent = null
        }
      } else if (plan.act === 'press' && plan.gate === sent.gate && plan.want === sent.want && plan.at !== sent.at) {
        if (plan.at !== sent.at + (sent.key === 'down' ? 1 : -1)) return end('stuck', plan.gate, 'marker_moved_itself')
        sent = null
      }
      if (sent) {
        if (now() - sent.atMs < KEY_WAIT_MS) continue
        // Continue was taken, and no session came up: nothing says the chat was copied.
        if (sent.gate === 'copy' && sent.key === 'enter' && gone >= 2) return end('stuck', 'copy', 'session_not_seen')
        return end('stuck', sent.gate, 'key_not_seen')
      }
      // The key has shown. Whatever comes next needs two equal reads of its own.
      lease?.seen()
      seenAt = now()
      refused = null
      continue
    }

    if (plan.act === 'none') {
      seenAt = null
      refused = null
      if (now() - startedAt >= waitForMs || enough()) return end('none', null, plan.why)
      continue
    }
    seenAt ??= now()
    if (plan.act === 'refuse') {
      if (refused?.why !== plan.why) refused = { why: plan.why, sinceMs: now() }
      else if (now() - refused.sinceMs >= REFUSE_HOLD_MS) return end('refused', plan.gate, plan.why)
      continue
    }
    refused = null
    // "Copy" again after it was taken: somebody went back.
    if (plan.gate === 'account' && answered.length) return end('stuck', 'account', 'came_back')
    if (!settled) {
      if (now() - /** @type {number} */ (unsettledSince) >= SETTLE_MS) return end('stuck', plan.gate, 'never_settled')
      continue
    }
    // The first key waits until the screen has stood as long as any key may take to show.
    if (!keySent && now() - seenAt < KEY_WAIT_MS) continue
    if (plan.key !== 'enter' && arrows >= MAX_ARROWS) return end('stuck', plan.gate, 'too_many_arrows')
    if (!lease) {
      lease = claim()
      if (!lease) {
        busySince ??= now()
        if (now() - busySince >= claimWaitMs) return end('held', plan.gate, 'console_busy')
        continue
      }
    }
    if (!recorded) {
      if (!beforeFirstKey()) return end('held', plan.gate, 'not_recorded')
      recorded = true
    }
    if (claude() !== forClaude) return end('ended', plan.gate, 'claude_changed')
    lease.key(now())
    const pressed = await press(plan.key, read.hash, forClaude)
    if (pressed !== 'sent' && pressed !== 'unknown') lease.seen()
    if (pressed === 'recovered') return { ...end('none', null, 'screen_went_away'), recovered: true }
    if (pressed === 'changed') return end('ended', plan.gate, 'screen_changed')
    if (pressed === 'not_sent') return end('unreadable', plan.gate, 'key_not_written')
    if (pressed === 'gone') return end('ended', plan.gate, 'claude_changed')
    keySent = true
    gone = 0
    if (plan.key !== 'enter') arrows += 1
    sent = { key: plan.key, gate: plan.gate, at: plan.at, want: plan.want, atMs: now() }
  }
}

/**
 * @typedef {{ key: (atMs: number) => void, seen: () => void, release: (keyAtMs: number | null) => void }} Lease
 *   `key`: a key goes out now; `seen`: no key of this walk is on its way; `release`: the walk is over, with
 *   the time of a key that may still land, or null.
 * @typedef {{ mkdir: (path: string) => void, write: (path: string, text: string) => void, read: (path: string) => string | null,
 *   list: (path: string) => string[], rm: (path: string) => void }} LeaseFs
 */

/** @type {LeaseFs} */
const leaseFs = {
  mkdir: (path) => mkdirSync(path, { recursive: true }),
  write: (path, text) => writeFileSync(path, text, { mode: 0o600 }),
  read: (path) => {
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return null
    }
  },
  list: (path) => readdirSync(path),
  rm: (path) => rmSync(path, { force: true }),
}

/** A holder's file: its process, until when it holds, and when its last key not yet seen went out. */
function parseLease(text) {
  try {
    const held = JSON.parse(text ?? '')
    if (Number.isInteger(held?.pid) && held.pid > 0 && Number.isFinite(held.untilMs) && (held.keyAtMs === null || Number.isFinite(held.keyAtMs))) {
      return { pid: held.pid, untilMs: held.untilMs, keyAtMs: held.keyAtMs }
    }
  } catch {
    // being written, or not a holder's file
  }
  return null
}

/**
 * ONE WALK AT A TIME ON A CONSOLE, across processes: hoai's walk at a start and the watcher's on a running
 * agent may meet on one. A walk writes a file of its own in `dir` FIRST and looks for another one only
 * then, so of two that come at once at least one sees the other: one goes on, or both step back, never
 * both on. A file holds the console while its process lives and it is younger than LEASE_MS since its
 * last key, and also, after its process ended or its walk did, while a key of it may still land
 * (KEY_WAIT_MS). Files that hold nothing are removed by the next walk; one being written is left.
 * @param {{ dir: string, now: () => number, pidAlive: (pid: number) => boolean, pid?: number, fs?: LeaseFs }} opts
 * @returns {{ take: () => Lease | null }}
 */
export function consoleLease({ dir, now, pidAlive, pid = process.pid, fs = leaseFs }) {
  const holds = (held) => held !== null && now() < held.untilMs && (pidAlive(held.pid) || (held.keyAtMs !== null && now() < held.keyAtMs + KEY_WAIT_MS))
  return {
    take() {
      const name = `walk-${pid}-${randomBytes(6).toString('hex')}.json`
      const mine = joinDir(dir, name)
      const write = (keyAtMs, untilMs) => fs.write(mine, `${JSON.stringify({ schemaVersion: 1, pid, untilMs, keyAtMs })}\n`)
      const quietly = (fn) => {
        try {
          fn()
        } catch {
          // a disk that refuses now refuses the next walk its file too
        }
      }
      try {
        fs.mkdir(dir)
        write(null, now() + LEASE_MS)
        for (const other of fs.list(dir)) {
          if (other === name || !LEASE_NAME_RE.test(other)) continue
          const held = parseLease(fs.read(joinDir(dir, other)))
          if (holds(held)) {
            quietly(() => fs.rm(mine))
            return null
          }
          if (held !== null) fs.rm(joinDir(dir, other))
        }
      } catch {
        quietly(() => fs.rm(mine))
        return null
      }
      return {
        key: (atMs) => quietly(() => write(atMs, now() + LEASE_MS)),
        seen: () => quietly(() => write(null, now() + LEASE_MS)),
        release: (keyAtMs) => quietly(() => (keyAtMs !== null && now() < keyAtMs + KEY_WAIT_MS ? write(keyAtMs, keyAtMs + KEY_WAIT_MS) : fs.rm(mine))),
      }
    },
  }
}

const isPid = (pid) => Number.isInteger(pid) && pid > 0
/** A process's start as the console helper says it: a FILETIME count, never 0. */
const FILETIME_RE = /^[1-9][0-9]{0,17}$/

/**
 * powershell.exe arguments for the console helper, or null for anything but positive pids (the console's
 * and its claude's), a watch of some seconds, or a press of one of the three keys with a sha256 and the
 * claude's start as the watch said it.
 * @param {{ helperDir: string | null, consolePid: number, claudePid: number | null, mode: 'watch' | 'press', seconds?: number, key?: string,
 *   expectHash?: string | null, claudeStart?: string | null }} opts
 */
export function win32AccountHelperArgs({ helperDir, consolePid, claudePid, mode, seconds, key, expectHash, claudeStart }) {
  if (!helperDir || !isPid(consolePid) || !isPid(claudePid)) return null
  const head = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', joinDir(helperDir, WIN32_ACCOUNT_HELPER_FILE), '-ConsolePid', String(consolePid), '-ClaudePid', String(claudePid), '-Mode']
  if (mode === 'watch') return Number.isInteger(seconds) && seconds > 0 ? [...head, 'watch', '-Seconds', String(seconds)] : null
  if (mode !== 'press' || !Object.hasOwn(TMUX_KEYS, String(key)) || !/^[0-9a-f]{64}$/.test(String(expectHash)) || typeof claudeStart !== 'string' || !FILETIME_RE.test(claudeStart)) return null
  return [...head, 'press', '-Key', String(key), '-ExpectHash', String(expectHash), '-ClaudeStart', claudeStart]
}

/** What the helper's exit says about a press: 0 sent, 7 the screen had changed, 8 the claude was not that
 *  process any more, 9 a live session replaced the question, and 2, 4, 5 and 64 come before the key is written. Any other end may have left a key
 *  behind. */
const PRESS_EXITS = new Map([[0, 'sent'], [7, 'changed'], [8, 'gone'], [9, 'recovered'], [2, 'not_sent'], [4, 'not_sent'], [5, 'not_sent'], [64, 'not_sent']])
const WATCH_ENDS = new Map([[0, 'time_up'], [2, 'no_console'], [4, 'screen_unreadable'], [5, 'helper_blocked']])

function execHelper(file, args, { timeoutMs }) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true }, (error, stdout) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : null) : 0, stdout: String(stdout ?? '') })
    })
  })
}

/**
 * When a process started, as its system keeps it, or null when that cannot be read: it ended, or the
 * system does not say. Linux: field 22 of /proc/<pid>/stat (clock ticks after boot); macOS: what ps says
 * for lstart. On Windows the console helper reads it itself. With its pid it names one process: a pid
 * alone may be another process's once its own ended. A process that has ended but is not reaped yet (a
 * zombie: Linux state Z or X in field 3, a ps state with Z on macOS) keeps its pid and its start until its
 * parent waits for it, and reads no screen: it has none.
 * @param {number} pid
 * @param {{ platform?: string, readFile?: (path: string) => string | null, exec?: (file: string, args: string[], opts: { timeoutMs: number }) => Promise<{ code: number | null, stdout?: string }> }} [opts]
 * @returns {Promise<string | null>}
 */
export async function processStart(pid, { platform = process.platform, readFile = (path) => readFileSync(path, 'utf8'), exec = execHelper } = {}) {
  if (!isPid(pid)) return null
  try {
    if (platform === 'linux') {
      const stat = readFile(`/proc/${pid}/stat`)
      if (typeof stat !== 'string') return null
      // The name in parentheses may hold spaces and parentheses itself: the fields count from the last ")".
      const close = stat.lastIndexOf(')')
      const fields = close < 0 ? [] : stat.slice(close + 2).split(' ')
      if (fields.length === 0 || /^[ZXx]$/.test(fields[0])) return null
      const started = fields[19]
      return started !== undefined && /^[0-9]+$/.test(started) ? started : null
    }
    if (platform === 'darwin') {
      const out = await exec('/bin/ps', ['-o', 'stat=', '-o', 'lstart=', '-p', String(pid)], { timeoutMs: SCREEN_EXEC_TIMEOUT_MS })
      const said = out.code === 0 ? String(out.stdout ?? '').trim() : ''
      const row = said.includes('\n') ? null : /^(\S+)\s+(\S.*)$/.exec(said)
      return row && !row[1].includes('Z') ? row[2].trim() : null
    }
  } catch {
    // gone, or not ours to read
  }
  return null
}

/**
 * The parent of process `pid`, or null when it cannot be read: field 4 of /proc/<pid>/stat on Linux, ps on macOS.
 * @param {number} pid
 * @param {{ platform?: string, readFile?: (path: string) => string | null, exec?: (file: string, args: string[], opts: { timeoutMs: number }) => Promise<{ code: number | null, stdout?: string }> }} [opts]
 * @returns {Promise<number | null>}
 */
export async function processParent(pid, { platform = process.platform, readFile = (path) => readFileSync(path, 'utf8'), exec = execHelper } = {}) {
  if (!isPid(pid)) return null
  let said = ''
  try {
    if (platform === 'linux') {
      const stat = String(readFile(`/proc/${pid}/stat`) ?? '')
      const close = stat.lastIndexOf(')')
      said = close < 0 ? '' : (stat.slice(close + 2).split(' ')[1] ?? '')
    } else if (platform === 'darwin') {
      const out = await exec('/bin/ps', ['-o', 'ppid=', '-p', String(pid)], { timeoutMs: SCREEN_EXEC_TIMEOUT_MS })
      said = out.code === 0 ? String(out.stdout ?? '').trim() : ''
    }
  } catch {
    // gone, or not ours to read
  }
  return /^[1-9]\d{0,9}$/.test(said) ? Number(said) : null
}

/** So many processes at most stand between a pane's own one and the claude in it (run.sh, hoai, the gate, a shim). */
const PANE_DEPTH = 16

/** When the claude under the npm shim is looked for after the shim started: cmd.exe starts it within a moment, a busy
 *  computer and PowerShell's own start take seconds. Four looks over about ten seconds, each one PowerShell start. */
const SHIM_CLAUDE_WAITS_MS = [500, 1_500, 3_000, 5_000]
const SHIM_LIST_TIMEOUT_MS = 15_000
/** Every Windows process as `<pid> <parent pid> <start ms or -> <name>` lines (lib/process-tree.mjs
 *  parseWin32ProcessRows), with only those four properties asked of WMI: a command line is never loaded, not only
 *  never printed. */
export const WIN32_SHIM_ROWS_SCRIPT =
  "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name | ForEach-Object { '{0} {1} {2} {3}' -f " +
  "$_.ProcessId, $_.ParentProcessId, $(if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { '-' }), $_.Name }"

/**
 * The claude under the npm shim, or null. hoai starts an npm install's claude.cmd as `cmd.exe /c claude.cmd`, and the
 * shim runs claude under that cmd.exe: node with cli.js up to Claude Code 2.1.112, bin\claude.exe from 2.1.113 on
 * (npm's own shim runs a bin with no #! line directly). That process, and not cmd.exe, is the one a key must be
 * checked against: cmd.exe outlives a killed claude for a moment, so its pid and start would let a key through to the
 * claude that comes next. It is the one node.exe or claude.exe the shim started, through any further cmd.exe
 * layer and never deeper (lib/process-tree.mjs win32ShimTargets: claude's own children are not its, and neither is a
 * process older than its named parent, a stranger under a reused pid). None yet, two, or no shim: null.
 * @param {{ pid: number, ppid: number, startedAtMs: number | null, name: string }[]} processes
 * @param {number} shimPid
 * @returns {number | null}
 */
export function shimClaudePid(processes, shimPid) {
  const rows = Array.isArray(processes) ? processes : []
  // Nothing unless shimPid is in the table as cmd.exe (win32ShimTargets).
  const under = new Set(win32ShimTargets(rows, shimPid))
  const claudes = rows.filter((p) => under.has(p.pid) && /^(node|claude)\.exe$/i.test(p.name))
  return claudes.length === 1 ? claudes[0].pid : null
}

/**
 * Look for the claude under the npm shim `shimPid` (shimClaudePid) in the process table, read by the System32
 * PowerShell, names and starts only, never a command line: a few looks while it is not there yet, none once `still()`
 * says the shim's launch is over. Null when it was not found or could not be read: then no key goes out.
 * @param {number} shimPid
 * @param {{ exec?: (file: string, args: string[], opts: { timeoutMs: number }) => Promise<{ code: number | null, stdout?: string }>,
 *   env?: Record<string, string | undefined>, sleep?: (ms: number) => Promise<void>, still?: () => boolean }} [opts]
 * @returns {Promise<number | null>}
 */
export async function win32ShimClaude(shimPid, { exec = execHelper, env = process.env, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.()), still = () => true } = {}) {
  const powershell = win32PowerShell(env)
  if (!isPid(shimPid) || !powershell) return null
  for (const ms of SHIM_CLAUDE_WAITS_MS) {
    await sleep(ms)
    if (!still()) return null
    try {
      const out = await exec(powershell, ['-NoProfile', '-NonInteractive', '-Command', WIN32_SHIM_ROWS_SCRIPT], { timeoutMs: SHIM_LIST_TIMEOUT_MS })
      const pid = out?.code === 0 ? shimClaudePid(parseWin32ProcessRows(out.stdout), shimPid) : null
      if (pid !== null) return still() ? pid : null
    } catch {
      // no reading: look again
    }
  }
  return null
}

/**
 * The System32 powershell by its full path, or null without a SystemRoot: a bare `powershell.exe` is looked
 * up in the current folder first, and that may be an agent's.
 * @param {Record<string, string | undefined>} [env]
 */
export function win32PowerShell(env = process.env) {
  const root = env?.SystemRoot || env?.SYSTEMROOT
  return typeof root === 'string' && root ? win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : null
}

/**
 * The account screen on a Windows agent's console, for the claude `claudePid`. Starts the one hidden helper
 * that watches it. A look waits for the helper's next line no longer than `limits` (FIRST_LOOK_LIMIT_MS,
 * LOOK_LIMIT_MS): then the helper is stopped and the looks end. The helper's first line is when that
 * claude started; every press gives it back, and the press helper writes the key only while the process
 * under that pid has that start. No start said, and no key goes out.
 * @param {{ consolePid: number, claudePid: number | null, seconds: number, helperDir?: string, spawnImpl?: typeof spawn, env?: Record<string, string | undefined>,
 *   limits?: { firstMs: number, nextMs: number },
 *   exec?: (file: string, args: string[], opts: { timeoutMs: number }) => Promise<{ code: number | null }> }} opts
 * @returns {AccountScreen}
 */
export function consoleAccountScreen({ consolePid, claudePid, seconds, helperDir = defaultLimitHelperDir(), spawnImpl = spawn, exec = execHelper, env = process.env, limits = { firstMs: FIRST_LOOK_LIMIT_MS, nextMs: LOOK_LIMIT_MS } }) {
  const powershell = win32PowerShell(env)
  /** When the claude started, as the watch said it first: null until then, and for good if it could not. */
  let claudeStart = null
  let startSaid = false
  /** @type {Look[]} */
  const looks = []
  /** @type {Array<(look: Look) => void>} */
  const waiting = []
  let ended = null
  let heard = false
  let timer = null
  let child = null
  const stopTimer = () => {
    if (timer !== null) clearTimeout(timer)
    timer = null
  }
  const give = (look) => {
    heard = true
    const next = waiting.shift()
    if (next) {
      stopTimer()
      next(look)
    } else looks.push(look)
  }
  const finish = (why) => {
    if (ended) return
    ended = { ended: why }
    stopTimer()
    for (const next of waiting.splice(0)) next(ended)
  }
  const kill = () => {
    try {
      child?.kill()
    } catch {
      // it ended by itself
    }
  }
  let rest = ''
  const onData = (chunk) => {
    rest += chunk.toString('latin1')
    const lines = rest.split('\n')
    rest = lines.pop() ?? ''
    for (const line of lines) {
      const plain = line.trim()
      const clear = /^HOAI-SCREEN-CLEAR(?: ([1-9]\d{0,4})x([1-9]\d{0,4}))?$/.exec(plain)
      if (plain.startsWith('HOAI-CLAUDE ')) {
        // Said once, before the first look: a later line changes nothing.
        if (!startSaid) claudeStart = /^HOAI-CLAUDE ([1-9][0-9]{0,17})$/.exec(line.replace(/\r$/, ''))?.[1] ?? null
        startSaid = true
      } else if (clear) give({ text: '', hash: null, ...(clear[1] ? { size: { rows: Number(clear[1]), width: Number(clear[2]) } } : {}) })
      // No account heading, and a session up: only that, never a word of the chat.
      else if (plain === 'HOAI-SCREEN-PARTIAL') give({ text: '', hash: null, partial: true })
      else if (plain === 'HOAI-SCREEN-CLEAR LIVE') give({ text: '', hash: null, live: true })
      else {
        const screen = parseHelperScreen(line)
        if (screen) give(screen)
      }
    }
  }
  const args = win32AccountHelperArgs({ helperDir, consolePid, claudePid, mode: 'watch', seconds })
  if (!args || !powershell) finish('helper_not_started')
  else {
    try {
      // Not detached: a detached powershell exits 0 without running the script. Hidden: no window.
      child = spawnImpl(powershell, args, { stdio: ['ignore', 'pipe', 'ignore'], detached: false, windowsHide: true, shell: false })
      child.stdout?.on('data', onData)
      child.on('error', () => finish('helper_not_started'))
      child.on('exit', (code) => finish(code === null ? 'helper_stopped' : (WATCH_ENDS.get(code) ?? `helper_exit_${code}`)))
      child.unref?.()
    } catch {
      finish('helper_not_started')
    }
  }
  return {
    look: () => {
      const ready = looks.shift() ?? ended
      if (ready) return Promise.resolve(ready)
      return new Promise((resolve) => {
        waiting.push(resolve)
        timer = setTimeout(() => {
          timer = null
          finish('look_timeout')
          kill()
        }, heard ? limits.nextMs : limits.firstMs)
        timer.unref?.()
      })
    },
    press: async (key, hash, forClaude) => {
      // Only for the claude this screen watches, and only with its start to check right before the key.
      if (forClaude !== claudePid) return 'not_sent'
      const pressArgs = win32AccountHelperArgs({ helperDir, consolePid, claudePid, mode: 'press', key, expectHash: hash, claudeStart })
      if (!pressArgs || !powershell) return 'not_sent'
      const out = await exec(powershell, pressArgs, { timeoutMs: SCREEN_EXEC_TIMEOUT_MS })
      return /** @type {PressAnswer} */ (PRESS_EXITS.get(/** @type {number} */ (out.code)) ?? 'unknown')
    },
    close: () => {
      finish('closed')
      kill()
    },
  }
}

/**
 * Observe a Windows start. This launcher has no owner answer and no press capability.
 * @param {{ consolePid: number, claude: () => number | null, enough?: () => boolean, now?: () => number, seconds?: number, helperDir?: string, spawnImpl?: typeof spawn,
 *   exec?: Parameters<typeof consoleAccountScreen>[0]['exec'], env?: Record<string, string | undefined> }} opts
 * @returns {{ done: Promise<AccountResult>, stop: () => void }}
 */
export function watchConsoleAccount({ consolePid, claude, enough, now = Date.now, seconds = START_WATCH_SECONDS, helperDir, spawnImpl, exec, env }) {
  const screen = consoleAccountScreen({ consolePid, claudePid: claude(), seconds, helperDir, spawnImpl, exec, env })
  const done = walkAccountScreen({
    look: screen.look, claude, now, waitForMs: seconds * 1_000, enough,
    login: () => null, claim: () => null, press: async () => 'not_sent',
  }).finally(screen.close)
  return { done, stop: screen.close }
}

/**
 * The account screen in an agent's tmux pane, for the claude `claudePid`: its start is read at the first
 * look (processStart) and again right before every key, which goes out only while the two are the same. The
 * pane must run that claude: its own process is the claude or one of its parents (`parentOf`, processParent).
 * @param {{ tmux: string, sockets: string[], exec: (file: string, args: string[], opts: { timeoutMs: number }) => Promise<{ code: number | null, stdout: string }>,
 *   sleep: (ms: number) => Promise<void>, still?: () => boolean, claudePid?: number | null, startOf?: (pid: number) => Promise<string | null>,
 *   parentOf?: (pid: number) => Promise<number | null> }} opts
 * @returns {AccountScreen}
 */
export function tmuxAccountScreen({ tmux, sockets, exec, sleep, still = () => true, claudePid = null, startOf = async () => null, parentOf = async () => null }) {
  let socket = null
  /** When the claude started, read at the first look; null when it could not be. @type {string | null | undefined} */
  let claudeStart
  const startNow = async () => {
    try {
      return isPid(claudePid) ? await startOf(/** @type {number} */ (claudePid)) : null
    } catch {
      return null
    }
  }
  /** Does this pane run the claude, and not another session of the same agent? What cannot be read is no proof. */
  const holdsClaude = async (name) => {
    const out = await exec(tmux, tmuxPanePidArgs(name), { timeoutMs: SCREEN_EXEC_TIMEOUT_MS })
    const pane = out.code === 0 && /^\d+$/.test(String(out.stdout).trim()) ? Number(out.stdout) : 0
    if (pane <= 1) return false
    let pid = claudePid
    for (let up = 0; up < PANE_DEPTH && pid !== null && pid > 1; up++) {
      if (pid === pane) return true
      pid = await parentOf(pid).catch(() => null)
    }
    return false
  }
  const read = async (name) => {
    const out = await exec(tmux, tmuxAccountCaptureArgs(name), { timeoutMs: SCREEN_EXEC_TIMEOUT_MS })
    return out.code === 0 ? { text: out.stdout, hash: sha256Hex(out.stdout) } : null
  }
  return {
    look: async () => {
      if (claudeStart === undefined) claudeStart = await startNow()
      if (socket) await sleep(TMUX_LOOK_MS)
      for (const name of socket ? [socket] : sockets) {
        const screen = await read(name)
        if (!screen) continue
        socket = name
        return screen
      }
      return { ended: 'no_tmux' }
    },
    press: async (key, hash, forClaude) => {
      if (!socket || !Object.hasOwn(TMUX_KEYS, key) || forClaude !== claudePid || typeof claudeStart !== 'string') return 'not_sent'
      const cursor = cursorOf(await exec(tmux, tmuxCursorArgs(socket), { timeoutMs: SCREEN_EXEC_TIMEOUT_MS }))
      const again = await read(socket)
      if (!again || cursor === null) return 'not_sent'
      if (again.hash !== hash) return recoveredChat(again.text) ? 'recovered' : 'changed'
      const holds = await holdsClaude(socket)
      // Right before the key: the same process, by its start. One that ended, or another under its pid, gets none.
      if ((await startNow()) !== claudeStart || !still()) return 'gone'
      if (!holds) return 'not_sent'
      // tmux itself looks once more and sends in one step: every row of the question where it was, and the marker with it.
      const marks = marksFrom(again.text.split(/\r?\n/).filter((row) => !row.startsWith(PANE_WIDTH_ROW)).join('\n'), accountHeadRow(again.text))
      if (marks === null) return 'not_sent'
      const out = await exec(tmux, tmuxEnterArgs(socket, marks, cursor, TMUX_KEYS[key]), { timeoutMs: SCREEN_EXEC_TIMEOUT_MS })
      const said = out.code === 0 ? String(out.stdout ?? '').trim() : null
      return said === KEY_SENT ? 'sent' : said === KEY_KEPT ? 'changed' : 'unknown'
    },
    close: () => {},
  }
}
