/**
 * helper-check-claude: running the installed Claude Code for scripts/helper-check.mjs, and nothing else.
 *
 * Every run is a THROWAWAY one: a new folder with its own home, Claude config folder, project and temp
 * folder, and an environment made up from nothing (cleanEnv), so no key, token, login or setting of the
 * person running the check can reach it. Nothing here signs in, answers an account screen or reads a
 * credential. The only key ever sent is ONE Enter, and only on a screen the start up gate block itself names
 * the first run theme picker (the caller's screen check, see runSteps), to see the login method screen behind it.
 *
 * Only a program this check started is ever read, pressed or stopped, and only while it still is that
 * program: before every read, key and stop it is asked for again (runSteps). One that is gone is reported as
 * "claude exited at start" with its exit code and is not touched again.
 *
 * Screens are painted the way the Helper reads them on each platform:
 *   macOS, Linux  claude under `script` (posixProc), so it has a terminal, and the raw bytes it writes are what
 *                 the start up gate block (lib/gate-block.tcl, run under expect) reads.
 *   Windows       claude.exe in a hidden console of its own, started and held by a keeper (startKept) that keeps
 *                 its process handle, so Windows gives its number to no other program while the check uses it.
 *                 It is read and pressed through the Helper's own Windows reader (bin/win32-limit-screen.ps1,
 *                 via lib/limit-keys.mjs), as the limit watch reads an agent's console.
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { pressEnterOnce, readAgentScreen, WIN32_LIMIT_HELPER_FILE_NAME } from '../lib/limit-keys.mjs'

/** A screen counts as painted once nothing new came for this long. */
const QUIET_MS = 2_500
/** The longest a screen may take to paint (a cold start after an update is slow). */
const PAINT_MAX_MS = 60_000
/** A print turn on a signed out folder ends in seconds; this only bounds a hang. */
const PRINT_TIMEOUT_MS = 120_000
/** The gate block's Tcl on a few screens ends in a second; this only bounds a hang. */
const TCL_TIMEOUT_MS = 60_000
/** The keeper answers "check" in well under a second; past this it counts as gone. */
const KEEPER_ANSWER_MS = 20_000

// -- where things are ---------------------------------------------------------------------------------

/**
 * The Claude Code to check: `arg` when given, else the first claude on PATH. `binary` is the file that
 * holds Claude Code's text: the native executable, or cli.js for an npm install.
 * @returns {{ command: string, binary: string } | null}
 */
export function findClaude({ arg, env = process.env, platform = process.platform }) {
  const win = platform === 'win32'
  let command = arg ? resolve(arg) : null
  if (!command) {
    const path = String(env.PATH ?? env.Path ?? '')
    const names = win ? ['claude.exe', 'claude.cmd'] : ['claude']
    outer: for (const dir of path.split(win ? ';' : delimiter).filter(Boolean)) {
      for (const name of names) {
        const candidate = join(dir, name)
        if (existsSync(candidate)) {
          command = candidate
          break outer
        }
      }
    }
  }
  if (!command || !existsSync(command)) return null
  let binary = command
  try {
    binary = realpathSync(command)
  } catch {
    // keep the command itself
  }
  if (/\.cmd$/i.test(binary)) {
    const cli = join(dirname(binary), 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js')
    if (existsSync(cli)) binary = cli
  }
  return { command, binary }
}

/** expect or tclsh to run the gate block's own Tcl, or null. Git for Windows ships a tclsh. */
export function findTcl({ platform = process.platform, env = process.env }) {
  const expectPaths = [env.HOAI_TEST_EXPECT, '/usr/bin/expect', '/opt/homebrew/bin/expect', '/usr/local/bin/expect']
  for (const p of expectPaths) if (p && existsSync(p)) return { file: p, args: ['-f'] }
  const win = platform === 'win32'
  const path = String(env.PATH ?? env.Path ?? '').split(win ? ';' : delimiter).filter(Boolean)
  for (const dir of path) {
    for (const name of win ? ['tclsh.exe', 'tclsh86.exe'] : ['tclsh', 'tclsh8.6', 'tclsh9.0']) {
      if (existsSync(join(dir, name))) return { file: join(dir, name), args: [] }
    }
  }
  if (win) {
    const roots = [env.ProgramFiles, env.ProgramW6432, 'C:\\Program Files'].filter(Boolean)
    for (const dir of path) if (/[\\/]Git[\\/]cmd[\\/]?$/i.test(dir)) roots.unshift(dirname(dirname(dir)))
    for (const root of roots) {
      for (const p of [join(root, 'Git', 'mingw64', 'bin', 'tclsh.exe'), join(root, 'mingw64', 'bin', 'tclsh.exe')]) {
        if (existsSync(p)) return { file: p, args: [] }
      }
    }
  }
  return null
}

/**
 * Run a Tcl script (written into `dir`) and return what it printed. Tcl gets a made up environment (`env`, or
 * a throwaway one in `dir`), never the shell's, and is stopped if it runs past its time.
 */
export async function runTcl(tcl, script, dir, env = null) {
  const file = join(dir, `helper-check-${process.pid}-${Date.now()}.tcl`)
  writeFileSync(file, script)
  const own = env ?? cleanEnv({ t: { root: dir, home: dir, config: dir, project: dir, tmp: dir }, claudeDir: dirname(tcl.file) })
  const out = await execCollect(tcl.file, [...tcl.args, file], { env: own, cwd: dir, timeoutMs: TCL_TIMEOUT_MS })
  if (out.code === 0) return out.stdout
  throw new Error(out.timedOut ? `tcl ran past ${TCL_TIMEOUT_MS / 1000} s and was stopped` : `tcl exited ${out.code}: ${out.stderr.trim().slice(0, 300)}`)
}

// -- a throwaway run --------------------------------------------------------------------------------

/** A new throwaway folder under `base`: home, config, project and tmp. */
export function throwaway(base, name) {
  mkdirSync(base, { recursive: true })
  const root = mkdtempSync(join(base, `${name}-`))
  const t = { root, home: join(root, 'home'), config: join(root, 'config'), project: join(root, 'project'), tmp: join(root, 'tmp') }
  for (const dir of [t.home, t.config, t.project, t.tmp]) mkdirSync(dir, { recursive: true })
  // Windows answers "no such folder" for an app data folder that is not there, and PowerShell then keeps its cache
  // in the folder the check was started from.
  if (process.platform === 'win32') for (const dir of ['Local', 'Roaming']) mkdirSync(join(t.home, 'AppData', dir), { recursive: true })
  return t
}

/** The default place for throwaway folders. */
export function defaultScratch() {
  return join(tmpdir(), 'helper-check')
}

/**
 * The environment of a throwaway run, made up from nothing. Only what a process needs to start is taken
 * from `from` (on Windows the system folders); home, config, temp and PATH are the throwaway's own.
 */
export function cleanEnv({ t, claudeDir, platform = process.platform, from = process.env }) {
  const get = (name) => {
    for (const key of Object.keys(from)) if (key.toUpperCase() === name.toUpperCase()) return from[key]
    return undefined
  }
  const env = {}
  if (platform === 'win32') {
    for (const name of ['SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'CommonProgramFiles', 'PSModulePath']) {
      const value = get(name)
      if (value) env[name] = value
    }
    const root = env.SystemRoot || 'C:\\Windows'
    env.PATH = [claudeDir, `${root}\\System32`, root, `${root}\\System32\\WindowsPowerShell\\v1.0`].join(';')
    env.USERPROFILE = t.home
    env.HOME = t.home
    env.APPDATA = `${t.home}\\AppData\\Roaming`
    env.LOCALAPPDATA = `${t.home}\\AppData\\Local`
    env.TEMP = t.tmp
    env.TMP = t.tmp
  } else {
    env.PATH = [claudeDir, '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin', '/opt/homebrew/bin'].join(':')
    env.HOME = t.home
    env.TMPDIR = t.tmp
    env.TERM = 'xterm-256color'
    env.LANG = 'C.UTF-8'
    env.XDG_CONFIG_HOME = `${t.home}/.config`
    env.XDG_DATA_HOME = `${t.home}/.local/share`
    env.XDG_CACHE_HOME = `${t.home}/.cache`
    env.XDG_STATE_HOME = `${t.home}/.local/state`
  }
  env.CLAUDE_CONFIG_DIR = t.config
  env.DISABLE_AUTOUPDATER = '1'
  env.DISABLE_TELEMETRY = '1'
  env.DISABLE_ERROR_REPORTING = '1'
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
  return env
}

/**
 * Run a program to its end and return its output and exit code. Past `timeoutMs` it is stopped through the
 * handle node holds on its own child (never by a process number), and only while it still runs.
 */
export function execCollect(file, args, { env, cwd, timeoutMs = 30_000 } = {}) {
  return new Promise((resolvePromise) => {
    let out = ''
    let err = ''
    let timedOut = false
    let exited = false
    let child
    try {
      child = spawn(file, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    } catch (error) {
      resolvePromise({ code: -1, stdout: '', stderr: String(error?.message ?? error), timedOut: false })
      return
    }
    const timer = setTimeout(() => {
      timedOut = true
      if (!exited) child.kill()
    }, timeoutMs)
    child.stdout.on('data', (d) => (out += d.toString('utf8')))
    child.stderr.on('data', (d) => (err += d.toString('utf8')))
    child.on('exit', () => (exited = true))
    child.on('error', (error) => {
      clearTimeout(timer)
      resolvePromise({ code: -1, stdout: out, stderr: `${err}${String(error?.message ?? error)}`, timedOut })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolvePromise({ code: code ?? -1, stdout: out, stderr: err, timedOut })
    })
  })
}

/** The version Claude Code reports, e.g. "2.1.352", or null. */
export async function claudeVersion(command, env) {
  const out = await execCollect(command, ['--version'], { env, timeoutMs: 30_000 })
  const m = /(\d+\.\d+\.\d+)/.exec(`${out.stdout}`)
  return m ? m[1] : null
}

// -- print turns ------------------------------------------------------------------------------------

/** One signed out print turn with `args`: what it printed and its exit code. */
export async function printTurn({ command, args, t, env }) {
  const out = await execCollect(command, [...args, '-p', 'Reply with the word ok.'], { env, cwd: t.project, timeoutMs: PRINT_TIMEOUT_MS })
  return { out: `${out.stdout}${out.stderr}`, code: out.code, timedOut: out.timedOut }
}

/** The conversation file of session `id` in the throwaway config folder, as text, or ''. */
export function sessionText(t, id) {
  const projects = join(t.config, 'projects')
  if (!existsSync(projects)) return ''
  for (const dir of readdirSync(projects)) {
    const file = join(projects, dir, `${id}.jsonl`)
    if (existsSync(file)) return readFileSync(file, 'utf8')
  }
  return ''
}

// -- paints -----------------------------------------------------------------------------------------

/** Single quote for sh. */
function shq(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`
}

/** The `script` argv that runs claude in a 120 by 45 terminal (util-linux on Linux, BSD on macOS). */
export function scriptArgv({ platform, claude, args }) {
  const size = 'stty cols 120 rows 45 2>/dev/null'
  if (platform === 'darwin') return ['script', '-q', '/dev/null', 'sh', '-c', `${size}; exec "$0" "$@"`, claude, ...args]
  return ['script', '-qfec', `${size}; exec ${[claude, ...args].map(shq).join(' ')}`, '/dev/null']
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Does this text have any word in it once escapes are gone? */
function hasWords(text) {
  return /[A-Za-z]{3}/.test(String(text).replace(/\x1b\[[0-9:;<=>?]*[ -/]*[@-~]/g, ' ').replace(/\x1b[\]P_^X][^\x07\x1b]*(?:\x07|\x1b\\)?/g, ' '))
}

/** Where the stream ended by `atMs`: the end of the last chunk that came by then, or 0. */
export function streamEnd(chunks, atMs) {
  let end = 0
  for (const chunk of chunks) if (chunk.t <= atMs) end = chunk.end
  return end
}

/** A step 'by:N' or 'after:N' as { by, ms }, or null. */
function timed(step) {
  const m = /^(by|after):(\d+)$/.exec(String(step))
  return m ? { by: m[1] === 'by', ms: Number(m[2]) } : null
}

/** What to say about a started program that is no longer the check's to touch. */
function goneWhy(who) {
  if (who?.state === 'exited') return `claude exited at start (exit code ${Number.isInteger(who.code) ? who.code : 'unknown'})`
  if (who?.state === 'other') return `claude exited at start; its process number now belongs to another program (${who.name || 'unknown'}), which the check leaves alone`
  return `claude exited at start or could not be asked for (${who?.why ?? 'no answer'}), so the check stopped touching it`
}

/** The program this check started is no longer there to touch. */
class Gone extends Error {
  constructor(who) {
    super(goneWhy(who))
    this.who = who
  }
}

/**
 * Walk a paint's steps on ONE started program `proc`, and return one screen per 'read', 'by:N' or 'after:N'
 * step and why it stopped early (null when every step ran).
 *
 *   read      the screen once it settled
 *   by:N      what had SURELY shown within N ms of the first words: a read that ended later does not count,
 *             and the screen is empty when no read was quick enough
 *   after:N   what shows once N ms have SURELY passed since the screen of the read before it was there
 *   enter     ONE Enter, only when `approve(screen)` says yes for the screen just read, and only on that very
 *             screen (the program refuses a screen that changed since). Without `approve`, no key at all.
 *
 * Before every step, key and stop the program is asked who it is (`proc.who()`): still the one this check
 * started, or gone. Once it is gone nothing reads, presses or stops it again. At the end it is stopped, only
 * while it is still ours.
 * @param {{ steps: string[], approve?: (screen: string) => Promise<{ ok: boolean, why: string }>, proc: any }} p
 * @returns {Promise<{ screens: string[], stop: string | null, started: { pid: number, start: string } | null }>}
 */
export async function runSteps({ steps, approve, proc }) {
  const screens = []
  let last = null
  let stop = null
  const guard = async () => {
    const who = await proc.who()
    if (who?.state !== 'ours') throw new Gone(who)
  }
  try {
    for (const step of steps) {
      await guard()
      const at = timed(step)
      if (step === 'read') {
        last = await proc.read(guard)
        screens.push(last.text)
      } else if (at) {
        if (!last) throw new Error(`${step} with no read before it`)
        screens.push((await (at.by ? proc.readBy(at.ms, guard) : proc.readAt(at.ms, guard))).text)
      } else if (step === 'enter') {
        if (!last) throw new Error('no screen read to press Enter on')
        const allowed = typeof approve === 'function' ? await approve(last.text) : { ok: false, why: 'the check pressed nothing: nothing said which screen this is' }
        if (!allowed?.ok) {
          stop = allowed?.why || 'the check pressed nothing'
          break
        }
        await guard()
        const sent = await proc.press(last)
        if (!sent?.sent) {
          stop = `no key was pressed: ${sent?.why ?? 'no answer'}`
          break
        }
        last = null
      } else {
        throw new Error(`a paint has no step "${step}"`)
      }
    }
  } catch (error) {
    if (!(error instanceof Gone)) throw error
    stop = error.message
  } finally {
    let who = null
    try {
      who = await proc.who()
    } catch {
      who = null
    }
    try {
      if (who?.state === 'ours') await proc.stop()
    } finally {
      await proc.close?.()
    }
  }
  return { screens, stop, started: proc.started ?? null }
}

/**
 * Paint claude with `args` in the throwaway `t` (see runSteps for the steps and the one key), on this
 * platform's route.
 * @param {{ platform: string, command: string, args: string[], t: any, env: Record<string, string>, steps: string[],
 *   approve?: (screen: string) => Promise<{ ok: boolean, why: string }>, pluginRoot: string }} p
 */
export async function paint(p) {
  const proc = p.platform === 'win32' ? await windowsProc(p) : posixProc(p)
  return runSteps({ steps: p.steps, approve: p.approve, proc })
}

/**
 * macOS and Linux: claude under `script`, this check's own child. `sys` is how processes are started and
 * signalled (the real ones unless a test passes its own).
 */
export function posixProc({ platform, command, args, t, env, sys = { spawn, spawnSync, kill: (pid, sig) => process.kill(pid, sig) }, quietMs = QUIET_MS }) {
  const argv = scriptArgv({ platform, claude: command, args })
  const child = sys.spawn(argv[0], argv.slice(1), { cwd: t.project, env, stdio: ['pipe', 'pipe', 'pipe'] })
  const started = Date.now()
  const chunks = []
  let buf = Buffer.alloc(0)
  let lastAt = Date.now()
  let exit = null
  child.stdout.on('data', (d) => {
    buf = Buffer.concat([buf, d])
    lastAt = Date.now()
    chunks.push({ t: lastAt - started, end: buf.length })
  })
  // A claude that is gone before its key has closed its input: an answer (EPIPE), never a crash.
  child.stdin.on('error', () => {})
  child.on('exit', (code) => (exit = { code: Number.isInteger(code) ? code : null }))
  child.on('error', () => (exit = exit ?? { code: null }))
  let from = 0
  let read = null
  /** All the stream held `atMs` after the start, since the read began, as the gate block's expect has it. */
  const heldAt = async (atMs, guard) => {
    while (Date.now() - started < atMs + 250) {
      await guard()
      await sleep(250)
    }
    return { text: buf.subarray(read.from, Math.max(read.from, streamEnd(chunks, atMs))).toString('utf8') }
  }
  return {
    started: { pid: child.pid, start: String(started) },
    async who() {
      return exit ? { state: 'exited', code: exit.code } : { state: 'ours' }
    },
    async read(guard) {
      const until = Date.now() + PAINT_MAX_MS
      while (Date.now() < until) {
        await sleep(Math.min(250, quietMs))
        await guard()
        if (hasWords(buf.subarray(from).toString('utf8')) && Date.now() - lastAt >= quietMs) break
      }
      const end = buf.length
      read = { from, end, at: chunks.length ? chunks[chunks.length - 1].t : Date.now() - started, text: buf.subarray(from, end).toString('utf8') }
      from = end
      return read
    },
    // From the chunk that brought the first words: whatever the block waits for after them came no earlier.
    async readBy(ms, guard) {
      const first = chunks.find((c) => c.end > read.from && hasWords(buf.subarray(read.from, c.end).toString('utf8')))
      return heldAt((first?.t ?? read.at) + ms, guard)
    },
    readAt: (ms, guard) => heldAt(read.at + ms, guard),
    // ONE Enter, only on the screen just read: nothing new may have come since.
    async press(screen) {
      if (exit) return { sent: false, why: 'claude had exited' }
      if (buf.length !== screen.end) return { sent: false, why: 'the screen changed after it was read' }
      return new Promise((resolvePromise) => {
        try {
          child.stdin.write('\r', (error) => resolvePromise(error ? { sent: false, why: `claude closed its input (${error.code ?? error.message})` } : { sent: true, why: 'sent' }))
        } catch (error) {
          resolvePromise({ sent: false, why: `claude closed its input (${error?.code ?? error?.message ?? error})` })
        }
      })
    },
    // claude runs under script, and both are this check's own: script's own children first, then script.
    async stop() {
      if (exit) return
      const kids = sys.spawnSync('pgrep', ['-P', String(child.pid)], { encoding: 'utf8' })
      for (const pid of String(kids?.stdout ?? '').split(/\s+/).map(Number).filter((n) => Number.isInteger(n) && n > 0)) {
        try {
          sys.kill(pid, 'SIGTERM')
        } catch {
          // already gone
        }
      }
      child.kill('SIGTERM')
    },
  }
}

/** Windows quoting for one argument of a command line. */
function winArg(a) {
  const s = String(a)
  if (s && !/[\s"]/.test(s)) return s
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`
}

/** PowerShell single quote. */
function psq(s) {
  return `'${String(s).replace(/'/g, "''")}'`
}

/**
 * The keeper's PowerShell: it starts ONE program in a hidden console of its own and holds its process
 * handle, so Windows gives that program's number to no other process while the keeper runs. Asked "check",
 * it says whether the program still runs under the name it was launched as and the start time it started
 * with. Asked "stop", or when the check stops talking to it, it ends the program by that handle, and only
 * while it still is that program.
 */
export function keeperScript({ command, args, cwd, expectName }) {
  const argList = args.length ? ` -ArgumentList ${psq(args.map(winArg).join(' '))}` : ''
  return [
    '# helper-check keeper: one program, held by its handle; see keeperScript in scripts/helper-check-claude.mjs.',
    "$ErrorActionPreference = 'Stop'",
    '$out = [Console]::Out',
    'function Say([string]$line) { $out.WriteLine($line); $out.Flush() }',
    `try { $p = Start-Process -FilePath ${psq(command)}${argList} -WorkingDirectory ${psq(cwd)} -WindowStyle Hidden -PassThru } catch { Say ('HOAI-NOSTART ' + $_.Exception.Message); exit 0 }`,
    'try { $null = $p.Handle } catch { }',
    `$expect = ${psq(expectName)}`,
    '$start = $null',
    'try { $start = $p.StartTime.ToFileTimeUtc() } catch { }',
    'function Code { try { if ($p.HasExited) { return [string]$p.ExitCode } } catch { }; return "-" }',
    'function State {',
    '  try {',
    '    if ($p.HasExited) { return "HOAI-EXITED " + (Code) }',
    '    $now = Get-Process -Id $p.Id -ErrorAction SilentlyContinue',
    '    if (-not $now) { return "HOAI-EXITED " + (Code) }',
    '    $nowStart = $null',
    '    try { $nowStart = $now.StartTime.ToFileTimeUtc() } catch { }',
    '    if ($now.ProcessName -ne $expect -or $null -eq $start -or $nowStart -ne $start) { return "HOAI-OTHER " + $now.ProcessName }',
    '    return "HOAI-OURS"',
    '  } catch { return "HOAI-EXITED -" }',
    '}',
    'Say ("HOAI-STARTED " + $p.Id + " " + $start)',
    'for (;;) {',
    '  $line = [Console]::In.ReadLine()',
    '  if ($null -eq $line -or $line -eq "stop") {',
    '    $state = State',
    '    if ($state -eq "HOAI-OURS") {',
    '      try { $p.Kill() } catch { }',
    '      try { $null = $p.WaitForExit(10000) } catch { }',
    '      Say ("HOAI-STOPPED " + (Code))',
    '    } else { Say ("HOAI-LEFT " + $state) }',
    '    exit 0',
    '  }',
    '  if ($line -eq "check") { Say (State) }',
    '}',
    '',
  ].join('\r\n')
}

/** Lines from a stream, one at a time; next() gives null when the stream ended or no line came in time. */
function lineQueue() {
  let pending = ''
  const lines = []
  const waiters = []
  let ended = false
  const flush = () => {
    while (waiters.length && (lines.length || ended)) waiters.shift()(lines.length ? lines.shift() : null)
  }
  return {
    push(text) {
      pending += text
      for (let i = pending.indexOf('\n'); i >= 0; i = pending.indexOf('\n')) {
        lines.push(pending.slice(0, i).replace(/\r$/, ''))
        pending = pending.slice(i + 1)
      }
      flush()
    },
    end() {
      ended = true
      flush()
    },
    next(ms) {
      return new Promise((resolvePromise) => {
        const waiter = (line) => {
          clearTimeout(timer)
          resolvePromise(line)
        }
        const timer = setTimeout(() => {
          const at = waiters.indexOf(waiter)
          if (at >= 0) waiters.splice(at, 1)
          resolvePromise(undefined)
        }, ms)
        waiters.push(waiter)
        flush()
      })
    },
  }
}

/** The keeper's answer to "check", as who the program is. */
function parseWho(line) {
  const s = String(line ?? '')
  if (s === 'HOAI-OURS') return { state: 'ours' }
  let m = /^HOAI-EXITED (-?\d+|-)$/.exec(s)
  if (m) return { state: 'exited', code: m[1] === '-' ? null : Number(m[1]) }
  m = /^HOAI-OTHER (.*)$/.exec(s)
  if (m) return { state: 'other', name: m[1] }
  return { state: 'unknown', why: line === undefined ? 'the keeper did not answer in time' : line === null ? 'the keeper ended' : s.slice(0, 80) }
}

/**
 * Start `command` hidden on Windows, held by a keeper (keeperScript) for as long as the check uses it.
 *   who()    { state: 'ours' } | { state: 'exited', code } | { state: 'other', name } | { state: 'unknown', why }
 *   stop()   end it by its handle, only while it is ours: { stopped, line }
 *   close()  let the keeper go; it ends the program on its way out, again only while it is ours
 * `expectName` is the name the program runs under, by default the launched file's own.
 */
export async function startKept({ command, args, cwd, env, dir, expectName = basename(command).replace(/\.[^.\\/]+$/, '') }) {
  const file = join(dir, `keeper-${process.pid}-${Date.now()}.ps1`)
  writeFileSync(file, `\uFEFF${keeperScript({ command, args, cwd, expectName })}`)
  const keeper = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  const lines = lineQueue()
  let err = ''
  let ended = false
  let lost = false
  keeper.stdout.on('data', (d) => lines.push(d.toString('utf8')))
  keeper.stderr.on('data', (d) => (err += d.toString('utf8')))
  keeper.stdin.on('error', () => {})
  keeper.on('error', (error) => {
    err += String(error?.message ?? error)
    ended = true
    lines.end()
  })
  keeper.on('exit', () => {
    ended = true
    lines.end()
  })
  const first = await lines.next(PAINT_MAX_MS)
  const m = /^HOAI-STARTED (\d+) (\d*)$/.exec(first ?? '')
  if (!m) {
    if (!ended) keeper.kill()
    throw new Error(`claude.exe did not start in a hidden console: ${String(first ?? err).trim().slice(0, 200)}`)
  }
  /** One question to the keeper. After one it did not answer in time, it is asked nothing more. */
  const ask = async (word) => {
    if (ended || lost) return null
    keeper.stdin.write(`${word}\n`)
    const line = await lines.next(KEEPER_ANSWER_MS)
    if (line === undefined) lost = true
    return line
  }
  return {
    pid: Number(m[1]),
    start: m[2],
    async who() {
      return parseWho(await ask('check'))
    },
    async stop() {
      const line = await ask('stop')
      return { stopped: /^HOAI-STOPPED\b/.test(line ?? ''), line }
    },
    async close() {
      if (!ended) keeper.stdin.end()
      const until = Date.now() + 15_000
      while (!ended && Date.now() < until) await sleep(100)
      // The keeper is this check's own child: stopped through node's handle on it.
      if (!ended) keeper.kill()
    },
  }
}

/**
 * Windows: claude.exe held by a keeper, read and pressed through the Helper's own reader. Every read is a
 * process of its own and takes a second or more, much more on a busy computer, so each one is kept with when
 * it began and ended, and 'by' and 'after' count only what those times make sure (see runSteps). `sys` is the
 * keeper, the reader and the clock (the real ones unless a test passes its own).
 */
export async function windowsProc({ command, args, t, env, pluginRoot, sys = { start: startKept, look: readAgentScreen, press: pressEnterOnce, now: Date.now, sleep } }) {
  // Before the program starts, so no screen can have shown earlier.
  let blankAt = sys.now()
  const kept = await sys.start({ command, args, cwd: t.project, env, dir: t.root })
  // The Helper's own key path to an agent's console, with this claude.exe as the console.
  const keyPath = { kind: 'console', consolePid: kept.pid, helper: join(pluginRoot, 'bin', WIN32_LIMIT_HELPER_FILE_NAME) }
  const exec = (file, a, o) => execCollect(file, a, { env, timeoutMs: o?.timeoutMs ?? 20_000 })
  const seen = []
  let settled = null
  /** One read, only while the program is still ours; null when the console could not be read. */
  const look = async (guard) => {
    await guard()
    const began = sys.now()
    const read = await sys.look(keyPath, { exec })
    if (!read.ok) return null
    const one = { ...read, began, ended: sys.now() }
    seen.push(one)
    // The last moment with nothing on screen yet: the first words came no earlier.
    if (!seen.some((s) => hasWords(s.text))) blankAt = began
    return one
  }
  return {
    started: { pid: kept.pid, start: kept.start },
    who: () => kept.who(),
    async read(guard) {
      const until = sys.now() + PAINT_MAX_MS
      settled = null
      let prev = null
      while (sys.now() < until) {
        await sys.sleep(1_500)
        const one = await look(guard)
        if (!one) continue
        settled = prev?.hash === one.hash ? prev : one
        if (settled === prev && hasWords(one.text)) break
        prev = settled
      }
      if (!settled) throw new Error('the Helper\'s reader could not read the console')
      return settled
    },
    async readBy(ms, guard) {
      const until = blankAt + ms
      while (sys.now() < until) {
        await sys.sleep(250)
        await look(guard)
      }
      return seen.findLast((s) => s.ended <= until) ?? { text: '' }
    },
    async readAt(ms, guard) {
      const wait = settled.ended + ms - sys.now()
      if (wait > 0) await sys.sleep(wait)
      for (let tries = 0; tries < 3; tries++) {
        const one = await look(guard)
        if (one) return one
      }
      throw new Error('the Helper\'s reader could not read the console')
    },
    // ONE Enter through the Helper's own press: it reads the console again and sends nothing when it changed.
    press: (screen) => sys.press(keyPath, screen, { exec }),
    stop: () => kept.stop(),
    close: () => kept.close(),
  }
}

/** Remove a throwaway folder; a file still held open (Windows) is left. */
export function removeThrowaway(dir) {
  try {
    if (existsSync(dir) && statSync(dir).isDirectory()) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
  } catch {
    // left for the next run's sweep
  }
}
