/**
 * helper-check-claude: running the installed Claude Code for scripts/helper-check.mjs, and nothing else.
 *
 * Every run is a THROWAWAY one: a new folder with its own home, Claude config folder, project and temp
 * folder, and an environment made up from nothing (cleanEnv), so no key, token, login or setting of the
 * person running the check can reach it. Nothing here signs in, answers an account screen or reads a
 * credential: the only key ever sent is one Enter on the first run theme picker of the throwaway folder,
 * to see the login method screen behind it. Every process started here is stopped by its own pid.
 *
 * Screens are painted the way the Helper reads them on each platform:
 *   macOS, Linux  claude under `script`, so it has a terminal, and the raw bytes it writes are what the
 *                 start up gate block (lib/gate-block.tcl, run under expect) reads.
 *   Windows       claude.exe in a hidden console of its own, read and pressed through the Helper's own
 *                 Windows reader (bin/win32-limit-screen.ps1, via lib/limit-keys.mjs), as the limit watch
 *                 reads an agent's console.
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { pressEnterOnce, readAgentScreen, WIN32_LIMIT_HELPER_FILE_NAME } from '../lib/limit-keys.mjs'

/** A screen counts as painted once nothing new came for this long. */
const QUIET_MS = 2_500
/** The longest a screen may take to paint (a cold start after an update is slow). */
const PAINT_MAX_MS = 60_000
/** A print turn on a signed out folder ends in seconds; this only bounds a hang. */
const PRINT_TIMEOUT_MS = 120_000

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

/** Run a Tcl script (written into `dir`) and return what it printed. */
export function runTcl(tcl, script, dir) {
  const file = join(dir, `helper-check-${process.pid}-${Date.now()}.tcl`)
  writeFileSync(file, script)
  return new Promise((resolvePromise, reject) => {
    const child = spawn(tcl.file, [...tcl.args, file], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => (out += d.toString('utf8')))
    child.stderr.on('data', (d) => (err += d.toString('utf8')))
    child.on('error', reject)
    child.on('exit', (code) => (code === 0 ? resolvePromise(out) : reject(new Error(`tcl exited ${code}: ${err.trim().slice(0, 300)}`))))
  })
}

// -- a throwaway run --------------------------------------------------------------------------------

/** A new throwaway folder under `base`: home, config, project and tmp. */
export function throwaway(base, name) {
  mkdirSync(base, { recursive: true })
  const root = mkdtempSync(join(base, `${name}-`))
  const t = { root, home: join(root, 'home'), config: join(root, 'config'), project: join(root, 'project'), tmp: join(root, 'tmp') }
  for (const dir of [t.home, t.config, t.project, t.tmp]) mkdirSync(dir, { recursive: true })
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

/** Run a program to its end (or `timeoutMs`, then stop that one process): its output and exit code. */
export function execCollect(file, args, { env, cwd, timeoutMs = 30_000 } = {}) {
  return new Promise((resolvePromise) => {
    let out = ''
    let err = ''
    let timedOut = false
    let child
    try {
      child = spawn(file, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    } catch (error) {
      resolvePromise({ code: -1, stdout: '', stderr: String(error?.message ?? error), timedOut: false })
      return
    }
    const timer = setTimeout(() => {
      timedOut = true
      stopPid(child.pid)
    }, timeoutMs)
    child.stdout.on('data', (d) => (out += d.toString('utf8')))
    child.stderr.on('data', (d) => (err += d.toString('utf8')))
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

/** Stop ONE process this check started, by its pid. */
function stopPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return
  if (process.platform === 'win32') {
    spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue`], { windowsHide: true, timeout: 20_000 })
    return
  }
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    // already gone
  }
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

/** The wait of a step 'after:N', or null. */
function afterMs(step) {
  const m = /^after:(\d+)$/.exec(String(step))
  return m ? Number(m[1]) : null
}

/**
 * Paint claude with `args` in the throwaway `t`, and return one screen per 'read' or 'after:N' step. A step
 * 'enter' sends one Enter (only ever on the throwaway theme picker). 'after:N' is the screen N ms after the
 * read before it first showed: on macOS and Linux all the stream held by then since that read began (as the
 * gate block's expect has it), on Windows the console then. The process is stopped by its pid at the end.
 * @param {{ platform: string, command: string, args: string[], t: any, env: Record<string, string>, steps: string[], pluginRoot: string }} p
 * @returns {Promise<string[]>}
 */
export async function paint(p) {
  return p.platform === 'win32' ? paintWindows(p) : paintPosix(p)
}

async function paintPosix({ platform, command, args, t, env, steps }) {
  const argv = scriptArgv({ platform, claude: command, args })
  const child = spawn(argv[0], argv.slice(1), { cwd: t.project, env, stdio: ['pipe', 'pipe', 'pipe'] })
  const started = Date.now()
  const chunks = []
  let buf = Buffer.alloc(0)
  let lastAt = Date.now()
  let exited = false
  child.stdout.on('data', (d) => {
    buf = Buffer.concat([buf, d])
    lastAt = Date.now()
    chunks.push({ t: lastAt - started, end: buf.length })
  })
  child.on('exit', () => (exited = true))
  child.on('error', () => (exited = true))
  const screens = []
  let from = 0
  let read = null
  try {
    for (const step of steps) {
      if (step === 'enter') {
        child.stdin.write('\r')
        lastAt = Date.now()
        continue
      }
      const after = afterMs(step)
      if (after !== null) {
        if (!read) throw new Error(`${step} with no read before it`)
        const at = read.at + after
        while (Date.now() - started < at + 250 && !exited) await sleep(250)
        screens.push(buf.subarray(read.from, Math.max(read.from, streamEnd(chunks, at))).toString('utf8'))
        continue
      }
      const until = Date.now() + PAINT_MAX_MS
      while (Date.now() < until && !exited) {
        await sleep(250)
        if (hasWords(buf.subarray(from).toString('utf8')) && Date.now() - lastAt >= QUIET_MS) break
      }
      screens.push(buf.subarray(from).toString('utf8'))
      read = { from, at: chunks.length ? chunks[chunks.length - 1].t : Date.now() - started }
      from = buf.length
    }
  } finally {
    // claude runs under script; both are this check's own. Children of script first, by parent pid.
    const kids = spawnSync('pgrep', ['-P', String(child.pid)], { encoding: 'utf8' })
    const pids = String(kids.stdout ?? '').split(/\s+/).map(Number).filter((n) => Number.isInteger(n) && n > 0)
    for (const pid of pids) stopPid(pid)
    stopPid(child.pid)
  }
  return screens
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

async function paintWindows({ command, args, t, env, steps, pluginRoot }) {
  const start = join(t.root, 'start.ps1')
  writeFileSync(start, `$p = Start-Process -FilePath ${psq(command)} -ArgumentList ${psq(args.map(winArg).join(' '))} -WorkingDirectory ${psq(t.project)} -WindowStyle Hidden -PassThru\n$p.Id\n`)
  const started = await execCollect('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', start], { env, timeoutMs: 60_000 })
  const pid = Number(String(started.stdout).trim().split(/\s+/).pop())
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`claude.exe did not start in a hidden console: ${`${started.stdout}${started.stderr}`.trim().slice(0, 200)}`)
  // The Helper's own key path to an agent's console, with this claude.exe as the console.
  const keyPath = { kind: 'console', consolePid: pid, helper: join(pluginRoot, 'bin', WIN32_LIMIT_HELPER_FILE_NAME) }
  const exec = (file, a, o) => execCollect(file, a, { env, timeoutMs: o?.timeoutMs ?? 20_000 })
  const screens = []
  let last = null
  let firstAt = null
  try {
    for (const step of steps) {
      if (step === 'enter') {
        if (!last) throw new Error('no screen read to press Enter on')
        const pressed = await pressEnterOnce(keyPath, last, { exec })
        if (!pressed.sent) throw new Error(`the Helper's reader did not press Enter: ${pressed.why}`)
        last = null
        continue
      }
      const after = afterMs(step)
      if (after !== null) {
        if (firstAt === null) throw new Error(`${step} with no read before it`)
        const wait = firstAt + after - Date.now()
        if (wait > 0) await sleep(wait)
        let read = null
        for (let tries = 0; tries < 3 && !read?.ok; tries++) read = await readAgentScreen(keyPath, { exec })
        if (!read?.ok) throw new Error('the Helper\'s reader could not read the console')
        screens.push(read.text)
        continue
      }
      const until = Date.now() + PAINT_MAX_MS
      let prev = null
      let seen = null
      while (Date.now() < until) {
        await sleep(1_500)
        const at = Date.now()
        const read = await readAgentScreen(keyPath, { exec })
        if (!read.ok) continue
        seen = read
        if (prev && prev.hash === read.hash && hasWords(read.text)) break
        prev = { ...read, at }
      }
      if (!seen) throw new Error('the Helper\'s reader could not read the console')
      screens.push(seen.text)
      // When this screen first showed: the first of the two equal reads.
      firstAt = prev?.hash === seen.hash ? prev.at : Date.now()
      last = seen
    }
  } finally {
    stopPid(pid)
  }
  return screens
}

/** Remove a throwaway folder; a file still held open (Windows) is left. */
export function removeThrowaway(dir) {
  try {
    if (existsSync(dir) && statSync(dir).isDirectory()) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
  } catch {
    // left for the next run's sweep
  }
}
