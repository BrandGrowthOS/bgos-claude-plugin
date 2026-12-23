/**
 * helper-check-claude: running the installed Claude Code for scripts/helper-check.mjs, and nothing else.
 *
 * Every run is a THROWAWAY one: a new folder with its own home, Claude config folder, project and temp
 * folder, and an environment made up from nothing (cleanEnv), so no key, token, login or setting of the
 * person running the check can reach it. Nothing here signs in or reads a credential. A start with no login gets ONE
 * Enter at most, and only on a screen the start up gate block itself names the first run theme picker (the caller's
 * screen check, see runSteps), to see the login method screen behind it. A start with a login the check made up
 * (scripts/helper-check-questions.mjs) gets the keys the Helper's own rules name for it, one at a time (runWalk).
 *
 * Only a program this check started is ever read, pressed or stopped, and only while it still is that
 * program: before every read, key and stop it is asked for again (runSteps). One that is gone is reported as
 * "claude exited at start" with its exit code and is not touched again. After the stop it must be gone, with all it
 * started: a stop that leaves it running, or that nobody can confirm, is said (runSteps `left`), never silent. A
 * program run to its end (execCollect) is waited for, or ended, with all it started too.
 *
 * Screens are painted the way the Helper reads them on each platform:
 *   macOS, Linux  claude under `script` (posixProc), so it has a terminal, and the raw bytes it writes are what
 *                 the start up gate block (lib/gate-block.tcl, run under expect) reads.
 *   Windows       claude.exe in a hidden console of its own, started and held by the keeper (startKept, the
 *                 fixed file scripts/helper-check-keeper.ps1, never written at run time) that keeps its process
 *                 handle, so Windows gives its number to no other program while the check uses it. It is read
 *                 and pressed through the Helper's own Windows reader (bin/win32-limit-screen.ps1, via
 *                 lib/limit-keys.mjs), as the limit watch reads an agent's console, but run inside the keeper:
 *                 one PowerShell for the whole paint. The weekly run on Windows paints nothing (antivirus
 *                 software stops a hidden PowerShell that types into a hidden console); the tests prove this
 *                 path in CI, and on Windows run only with HELPER_CHECK_WINDOWS_TESTS=1.
 */

import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join, resolve, win32 } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'
import { defaultLimitHelperDir, pressEnterOnce, readAgentScreen, SCREEN_EXEC_TIMEOUT_MS, WIN32_LIMIT_HELPER_FILE_NAME, win32LimitHelperArgs } from '../lib/limit-keys.mjs'

/** A screen counts as painted once nothing new came for this long. */
const QUIET_MS = 2_500
/** The longest a screen may take to paint (a cold start after an update is slow). */
const PAINT_MAX_MS = 60_000
/** A print turn on a signed out folder ends in seconds; this only bounds a hang. */
const PRINT_TIMEOUT_MS = 120_000
/** How long a key may draw nothing before the start is looked at as it stands. */
const KEY_MAX_MS = 15_000
/** More keys than any start asks for: the channels warning, the account question and its copy take six. */
const MAX_KEYS = 16
/** How often in a row the screen may change between a read and its key. */
const MAX_CHANGES = 20
/** The terminal a start is painted in unless it asks for another: columns, rows. */
export const TERMINAL = Object.freeze([120, 45])
/** The keys a start up question is answered with, as a terminal sends them; the numbers 1 to 9 are sent as they are. */
const KEYS = new Map([['enter', '\r'], ['up', '\x1b[A'], ['down', '\x1b[B']])
const keyBytes = (key) => KEYS.get(key) ?? (/^[1-9]$/.test(key) ? key : null)
/** The gate block's Tcl on a few screens ends in a second; this only bounds a hang. */
const TCL_TIMEOUT_MS = 60_000
/** The keeper answers "check" in well under a second; past this it counts as gone. */
const KEEPER_ANSWER_MS = 20_000
/** How long a stopped program gets to end, before the stop is made sure of (SIGKILL) and then said to have failed. */
const STOP_WAIT_MS = 5_000
/** The longest one start is walked, keys and waits and all. A start and its keys take well under a minute. Even if
 *  every walk of a run (six at most) never came to rest, they would end here in nine minutes, leaving the rest of the
 *  run its time inside the 900 s the weekly run is given: its line says so, instead of the run being ended from
 *  outside with none. */
const WALK_MAX_MS = 90_000

/** How processes are started and signalled: the real ones unless a test passes its own. */
const REAL_SYS = { spawn, spawnSync, kill: (pid, sig) => process.kill(pid, sig) }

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
  // Claude Code fetches its own plugin shop at a start past its first run, with git over ssh as well: no proxy sees
  // that one, and the switch above does not stop it.
  env.CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL = '1'
  return env
}

/**
 * Run a program to its end and return its output and exit code, waiting for all it started: the answer comes once
 * every program holding its output has let go. Past `timeoutMs`, and once it is done, what is left of it is ended
 * with it, so nothing it started outlives the check:
 *   Mac, Linux  it runs as a process group of its own, which is ended as one, and only while a member is left (no
 *               other program is given a group's number while one is).
 *   Windows     past its time, taskkill ends it with its tree, by its own process number, only while node still holds
 *               it (so the number is still its own); never by name.
 */
export function execCollect(file, args, { env, cwd, timeoutMs = 30_000, platform = process.platform, sys = REAL_SYS } = {}) {
  const win = platform === 'win32'
  return new Promise((resolvePromise) => {
    let out = ''
    let err = ''
    let timedOut = false
    let exited = false
    let done = false
    let letGo = null
    let child
    try {
      // Not detached on Windows: there that gives it a console window of its own.
      child = sys.spawn(file, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: !win })
    } catch (error) {
      resolvePromise({ code: -1, stdout: '', stderr: String(error?.message ?? error), timedOut: false })
      return
    }
    const finish = (result) => {
      if (done) return
      done = true
      clearTimeout(timer)
      clearTimeout(letGo)
      resolvePromise(result)
    }
    /** Is a member of its group left? Not when the number answers for another user's group. */
    const groupLeft = () => {
      if (win || !child.pid) return false
      try {
        sys.kill(-child.pid, 0)
        return true
      } catch {
        return false
      }
    }
    const endGroup = async () => {
      if (!groupLeft()) return
      try {
        sys.kill(-child.pid, 'SIGTERM')
      } catch {
        // gone meanwhile
      }
      for (let waited = 0; waited < 2_000 && groupLeft(); waited += 100) await sleep(100)
      if (!groupLeft()) return
      try {
        sys.kill(-child.pid, 'SIGKILL')
      } catch {
        // gone meanwhile
      }
    }
    const timer = setTimeout(async () => {
      timedOut = true
      if (!win) await endGroup()
      else if (!exited) {
        try {
          sys.spawnSync(join(env?.SystemRoot ?? process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
        } catch {
          // nothing more to do
        }
      }
      // Whatever still holds its output after that is let go of: the answer does not wait on it.
      letGo = setTimeout(() => {
        child.stdout?.destroy?.()
        child.stderr?.destroy?.()
        finish({ code: -1, stdout: out, stderr: err, timedOut })
      }, 5_000)
    }, timeoutMs)
    child.stdout.on('data', (d) => (out += d.toString('utf8')))
    child.stderr.on('data', (d) => (err += d.toString('utf8')))
    child.on('exit', () => (exited = true))
    child.on('error', (error) => finish({ code: -1, stdout: out, stderr: `${err}${String(error?.message ?? error)}`, timedOut }))
    child.on('close', async (code) => {
      // What it left running with no output to hold, it started: ended with it.
      if (!win) await endGroup()
      finish({ code: code ?? -1, stdout: out, stderr: err, timedOut })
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

// -- the stand in for Claude's API ------------------------------------------------------------------

/** What Claude's API answers, measured: an expired login, and a used up five hour limit (with its reset time). */
function standInAnswer(kind, nowMs) {
  if (kind === 'answer') return { status: 200, headers: {}, body: null, resetsAtMs: null }
  if (kind === 'expired') {
    return { status: 401, headers: {}, body: { type: 'error', error: { type: 'authentication_error', message: 'OAuth token has expired. Please obtain a new token or refresh your existing token.' } }, resetsAtMs: null }
  }
  const reset = Math.floor(nowMs / 1000) + 3600
  return {
    status: 429,
    headers: {
      'anthropic-ratelimit-unified-status': 'rejected',
      'anthropic-ratelimit-unified-reset': String(reset),
      'anthropic-ratelimit-unified-representative-claim': 'five_hour',
      'anthropic-ratelimit-unified-5h-reset': String(reset),
      'anthropic-ratelimit-unified-5h-utilization': '1.0',
      'anthropic-ratelimit-unified-overage-status': 'rejected',
      'anthropic-ratelimit-unified-overage-disabled-reason': 'org_level_disabled',
    },
    body: { type: 'error', error: { type: 'rate_limit_error', message: "This request would exceed your account's rate limit. Please try again later." } },
    resetsAtMs: reset * 1000,
  }
}

/** An answer as Claude's API gives one, whole or as the events of a stream: `text`, in a chat `tokens` long. */
function messageAnswer({ id, model, stream, text, tokens }) {
  const usage = { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: tokens, output_tokens: 1 }
  const message = { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage }
  if (!stream) return { type: 'application/json', body: JSON.stringify({ ...message, content: [{ type: 'text', text }], stop_reason: 'end_turn' }) }
  const events = [
    { type: 'message_start', message },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage },
    { type: 'message_stop' },
  ]
  return { type: 'text/event-stream', body: events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('') }
}

/** Listen on this computer only, on a port the system picks; the address it really listens on, as a URL. */
function listenLocal(server) {
  return new Promise((resolvePromise, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { address, port } = server.address()
      resolvePromise(`http://${address}:${port}`)
    })
  })
}

/**
 * A stand in for Claude's API, on this computer only, for turns with a login the check made up: every request for a
 * model's answer gets what Claude's API answers an expired login (`kind` 'expired') or a used up five hour limit
 * ('limit'), or a plain answer ('answer': the words and the length of the chat that `answer` gives for the request);
 * anything else gets 404. And a proxy that refuses every connection it is asked for, so whatever Claude Code would
 * send elsewhere with that login does not leave this computer through it. Both keep what they were asked (method and
 * path; host and port) and which models were asked for a plain answer, never what was sent.
 * @param {'expired' | 'limit' | 'answer'} kind
 * @param {{ now?: () => number, answer?: (request: any) => { text: string, tokens: number } }} [how]
 * @returns {Promise<{ url: string, proxy: string, asked: string[], models: string[], refused: string[], resetsAtMs: number | null, close: () => Promise<void> }>}
 */
export async function standIn(kind, { now = Date.now, answer: say = () => ({ text: 'ok', tokens: 1 }) } = {}) {
  const answer = standInAnswer(kind, now())
  const asked = []
  const models = []
  const refused = []
  const api = createServer((req, res) => {
    const path = String(req.url ?? '').split('?')[0]
    asked.push(`${req.method} ${path}`)
    const reply = (status, headers, type, body) => {
      res.writeHead(status, { ...headers, 'content-type': type, 'content-length': Buffer.byteLength(body) })
      res.end(body)
    }
    const error = (type, message) => JSON.stringify({ type: 'error', error: { type, message } })
    const hit = req.method === 'POST' && path === '/v1/messages'
    if (!hit || kind !== 'answer') {
      req.resume()
      if (hit) reply(answer.status, answer.headers, 'application/json', JSON.stringify(answer.body))
      else reply(404, {}, 'application/json', error('not_found_error', 'not here'))
      return
    }
    const sent = []
    req.on('data', (d) => sent.push(d))
    req.on('end', () => {
      try {
        const request = JSON.parse(Buffer.concat(sent).toString('utf8'))
        const model = String(request.model)
        const { type, body } = messageAnswer({ id: `msg_made_up_${asked.length}`, model, stream: request.stream === true, ...say(request) })
        models.push(model)
        reply(200, {}, type, body)
      } catch {
        reply(400, {}, 'application/json', error('invalid_request_error', 'not a request the stand in knows'))
      }
    })
  })
  const proxy = createServer((req, res) => {
    refused.push(String(req.headers.host ?? req.url ?? ''))
    req.resume()
    res.writeHead(403, { 'content-length': 0 })
    res.end()
  })
  proxy.on('connect', (req, socket) => {
    refused.push(String(req.url ?? ''))
    socket.on('error', () => {})
    socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n')
  })
  const sockets = new Set()
  for (const server of [api, proxy]) server.on('connection', (socket) => (sockets.add(socket), socket.on('close', () => sockets.delete(socket))))
  const url = await listenLocal(api)
  let proxyUrl
  try {
    proxyUrl = await listenLocal(proxy)
  } catch (error) {
    api.close()
    throw error
  }
  return {
    url,
    proxy: proxyUrl,
    asked,
    models,
    refused,
    resetsAtMs: answer.resetsAtMs,
    close() {
      for (const socket of sockets) socket.destroy()
      return Promise.all([api, proxy].map((server) => new Promise((resolvePromise) => server.close(() => resolvePromise())))).then(() => {})
    },
  }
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

/** The `script` argv that runs claude in a terminal of `size`, columns and rows (util-linux on Linux, BSD on macOS). */
export function scriptArgv({ platform, claude, args, size = TERMINAL }) {
  const stty = `stty cols ${size[0]} rows ${size[1]} 2>/dev/null`
  if (platform === 'darwin') return ['script', '-q', '/dev/null', 'sh', '-c', `${stty}; exec "$0" "$@"`, claude, ...args]
  return ['script', '-qfec', `${stty}; exec ${[claude, ...args].map(shq).join(' ')}`, '/dev/null']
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

/** Asked before every read, key and stop: throws once `proc` is no longer the program this check started. */
const stillOurs = (proc) => async () => {
  const who = await proc.who()
  if (who?.state !== 'ours') throw new Gone(who)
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
 * while it is still ours, and then it must be gone: `left` says, in words, when it still runs or nobody can say
 * (a stop that does nothing is never silent). `timeline` is all the program wrote, as it came, where the platform
 * keeps that (proc.timeline), taken before the stop.
 * @param {{ steps: string[], approve?: (screen: string) => Promise<{ ok: boolean, why: string }>, proc: any, stopWaitMs?: number }} p
 * @returns {Promise<{ screens: string[], stop: string | null, started: { pid: number, start: string } | null,
 *   timeline: { pieces: { t: number, text: string }[], spanMs: number, lagMs: number } | null, left: string | null }>}
 */
export async function runSteps({ steps, approve, proc, stopWaitMs = STOP_WAIT_MS }) {
  const screens = []
  let last = null
  let stop = null
  let timeline = null
  let left = null
  const guard = stillOurs(proc)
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
    try {
      timeline = typeof proc.timeline === 'function' ? proc.timeline() : null
      left = await endIt(proc, stopWaitMs)
    } finally {
      await proc.close?.()
    }
  }
  return { screens, stop, started: proc.started ?? null, timeline, left }
}

/**
 * Let a caller answer ONE started program, key by key: read the screen, give `next` all the program wrote so far (one
 * part before the first key and one after each, proc.parts) and the keys sent, send the key it names, and again until
 * it names none. It may ask to wait for more first (`waitMs`, counted from the last key, or from the start). A key
 * goes only to the program this check started, only while it is still that program, and only on the screen just read:
 * one that changed meanwhile is read again. The walk ends by itself after `maxMs` (WALK_MAX_MS) and says so. At the
 * end the program is stopped, as in runSteps.
 * @param {{ proc: any, maxKeys?: number, stopWaitMs?: number, maxMs?: number, now?: () => number,
 *   next: (parts: { t: number, text: string }[][], keys: string[]) => Promise<{ next: string | null, waitMs?: number }> }} p
 * @returns {Promise<{ keys: string[], parts: { t: number, text: string }[][], said: any, stop: string | null,
 *   started: { pid: number, start: string } | null, left: string | null }>} `said`: what `next` said last; `stop`: why
 *   the walk ended early, or null
 */
export async function runWalk({ proc, next, maxKeys = MAX_KEYS, stopWaitMs = STOP_WAIT_MS, maxMs = WALK_MAX_MS, now = Date.now }) {
  const until = now() + maxMs
  const keys = []
  let parts = []
  let said = null
  let stop = null
  let left = null
  let changes = 0
  // The first screen must have words. Later the marker alone may move, or a key may draw nothing at all.
  let how = {}
  const guard = stillOurs(proc)
  try {
    while (stop === null) {
      // A start that keeps painting, with no key to send, would be read on for ever: the walk has an end of its own.
      if (now() >= until) {
        stop = `the start had not come to rest after ${Math.round(maxMs / 1000)} s`
        break
      }
      await guard()
      const read = await proc.read(guard, how)
      how = { words: false, maxMs: KEY_MAX_MS }
      parts = proc.parts()
      said = await next(parts, keys)
      if (!said.next) {
        if (await proc.more(said.waitMs ?? 0, guard)) continue
        break
      }
      if (keys.length >= maxKeys) {
        stop = `there was still a key to send after ${maxKeys} of them`
        break
      }
      await guard()
      const sent = await proc.press(read, said.next)
      if (sent?.sent) {
        keys.push(said.next)
        changes = 0
      } else if (!sent?.changed || ++changes >= MAX_CHANGES) {
        stop = `no key was sent: ${sent?.why ?? 'no answer'}`
      }
    }
  } catch (error) {
    // The program went, or the caller or a key could not go on: either ends the walk, and the caller still learns
    // what was painted and whether the program was left running.
    stop = error instanceof Gone ? error.message : `the check could not go on: ${String(error?.message ?? error)}`
  } finally {
    try {
      // All that was painted, also after the last read, before the stop paints anything more.
      parts = proc.parts()
      left = await endIt(proc, stopWaitMs)
    } finally {
      await proc.close?.()
    }
  }
  return { keys, parts, said, stop, started: proc.started ?? null, left }
}

/**
 * Stop the program, only while it is ours, and make sure it is gone. What is left, in words, or null: it still runs,
 * or nobody can say whether it does.
 */
async function endIt(proc, waitMs) {
  const ask = async () => {
    try {
      return await proc.who()
    } catch (error) {
      return { state: 'unknown', why: String(error?.message ?? error) }
    }
  }
  let who = await ask()
  if (who?.state === 'ours') {
    let answer = null
    try {
      answer = await proc.stop()
    } catch (error) {
      answer = { stopped: false, why: String(error?.message ?? error) }
    }
    who = await ask()
    for (let waited = 0; who?.state === 'ours' && waited < waitMs; waited += 250) {
      await sleep(250)
      who = await ask()
    }
    // A keeper ends once it has stopped its program, so it can say no more: its own answer has the last word.
    if (who?.state === 'unknown' && answer?.stopped === true) return null
  }
  if (who?.state === 'ours') return 'it still runs after the check stopped it'
  if (who?.state === 'unknown') return `the check could not make sure the program it started has ended (${who.why ?? 'no answer'})`
  return null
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
 * Start claude with `args` in the throwaway `t` and let `next` answer it (runWalk). macOS and Linux only: on Windows
 * the check paints nothing.
 * @param {{ platform: string, command: string, args: string[], t: any, env: Record<string, string>, size?: readonly number[],
 *   next: (parts: { t: number, text: string }[][], keys: string[]) => Promise<{ next: string | null, waitMs?: number }> }} p
 */
export async function walk(p) {
  return runWalk({ next: p.next, proc: posixProc(p) })
}

/**
 * macOS and Linux: claude under `script`, this check's own child, in a terminal of `size`. `sys` is how processes are
 * started and signalled (the real ones unless a test passes its own).
 */
export function posixProc({ platform, command, args, t, env, size = TERMINAL, sys = REAL_SYS, quietMs = QUIET_MS, stopWaitMs = STOP_WAIT_MS }) {
  const argv = scriptArgv({ platform, claude: command, args, size })
  // BSD script rejects Node's socket for stdin. Give it an anonymous pipe and exec
  // it in place so the tracked pid and exit code still belong to script.
  const launch = platform === 'darwin' ? ['/bin/bash', '-c', 'exec "$@" < <(/bin/cat)', 'sh', ...argv] : argv
  const child = sys.spawn(launch[0], launch.slice(1), { cwd: t.project, env, stdio: ['pipe', 'pipe', 'pipe'] })
  const started = Date.now()
  const chunks = []
  // What claude wrote as it came, in whole characters, each piece with when it came (ms after the start).
  const decoder = new StringDecoder('utf8')
  const pieces = []
  // Where each key went out: how many pieces had come by then, and when it was (ms after the start).
  const cuts = []
  // The latest a timer of this check came: on a computer that busy, every time it keeps is that much less sure.
  let lagMs = 0
  let buf = Buffer.alloc(0)
  let lastAt = Date.now()
  let exit = null
  // The claude under script, once the stop has asked script for it.
  let kids = []
  child.stdout.on('data', (d) => {
    buf = Buffer.concat([buf, d])
    lastAt = Date.now()
    chunks.push({ t: lastAt - started, end: buf.length })
    const text = decoder.write(d)
    if (text) pieces.push({ t: lastAt - started, text })
  })
  // A claude that is gone before its key has closed its input: an answer (EPIPE), never a crash.
  child.stdin.on('error', () => {})
  child.on('exit', (code) => (exit = { code: Number.isInteger(code) ? code : null }))
  child.on('error', () => (exit = exit ?? { code: null }))
  let from = 0
  let read = null
  const nap = async (ms) => {
    const before = Date.now()
    await sleep(ms)
    lagMs = Math.max(lagMs, Date.now() - before - ms)
  }
  /** Is this process still there? Not when its number answers for another user's program. */
  const alive = (pid) => {
    try {
      sys.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  // Gone once script has gone and nothing is left of claude's group (all it started stays in it), nor claude itself
  // if it leads none: script may end claude by its number alone and leave the rest of its group running.
  const gone = () => exit !== null && !kids.some((pid) => alive(-pid) || alive(pid))
  /** All the stream held `atMs` after the start, since the read began, as the gate block's expect has it. */
  const heldAt = async (atMs, guard) => {
    while (Date.now() - started < atMs + 250) {
      await guard()
      await nap(250)
    }
    return { text: buf.subarray(read.from, Math.max(read.from, streamEnd(chunks, atMs))).toString('utf8') }
  }
  return {
    started: { pid: child.pid, start: String(started) },
    // Ours while script runs, or the claude it ran does.
    async who() {
      return gone() ? { state: 'exited', code: exit.code } : { state: 'ours' }
    },
    timeline() {
      return { pieces: pieces.map((p) => ({ ...p })), spanMs: Date.now() - started, lagMs }
    },
    // What was painted before the first key, then after each key, each piece with when it came since that key.
    parts() {
      const from = [{ at: 0, t: 0 }, ...cuts]
      return from.map((cut, i) => pieces.slice(cut.at, from[i + 1]?.at).map((p) => ({ t: p.t - cut.t, text: p.text })))
    },
    // Anything new after the last read, by `ms` after the last key (or the start)? The answer comes with it.
    async more(ms, guard) {
      const since = cuts.at(-1)?.t ?? 0
      for (;;) {
        // What came already counts, also once the time is over: it came while the caller was busy.
        if (buf.length > from) return true
        if (Date.now() - started - since >= ms) return false
        await guard()
        await nap(Math.min(250, quietMs))
      }
    },
    async read(guard, { words = true, maxMs = PAINT_MAX_MS } = {}) {
      const until = Date.now() + maxMs
      while (Date.now() < until) {
        await nap(Math.min(250, quietMs))
        await guard()
        const painted = words ? hasWords(buf.subarray(from).toString('utf8')) : buf.length > from
        if (painted && Date.now() - lastAt >= quietMs) break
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
    // ONE key, an Enter unless another is named, only on the screen just read: nothing new may have come since.
    async press(screen, key = 'enter') {
      const bytes = keyBytes(key)
      if (bytes === null) return { sent: false, why: `there is no such key here: ${JSON.stringify(key)}` }
      if (exit) return { sent: false, why: 'claude had exited' }
      if (buf.length !== screen.end) return { sent: false, changed: true, why: 'the screen changed after it was read' }
      cuts.push({ at: pieces.length, t: Date.now() - started })
      return new Promise((resolvePromise) => {
        try {
          child.stdin.write(bytes, (error) => resolvePromise(error ? { sent: false, why: `claude closed its input (${error.code ?? error.message})` } : { sent: true, why: 'sent' }))
        } catch (error) {
          resolvePromise({ sent: false, why: `claude closed its input (${error?.code ?? error?.message ?? error})` })
        }
      })
    },
    // claude runs under script, and both are this check's own. script runs claude as the leader of a session of its
    // own, so claude's group is claude and all it started: that group first, then script. One that ignores the stop
    // is ended with SIGKILL; { stopped } says whether all of it is gone.
    async stop() {
      if (!exit) {
        const listed = sys.spawnSync('pgrep', ['-P', String(child.pid)], { encoding: 'utf8' })
        kids = String(listed?.stdout ?? '').split(/\s+/).map(Number).filter((n) => Number.isInteger(n) && n > 0)
      }
      const signal = (sig) => {
        for (const pid of kids) {
          try {
            sys.kill(-pid, sig)
          } catch {
            try {
              sys.kill(pid, sig)
            } catch {
              // already gone
            }
          }
        }
        if (!exit) child.kill(sig)
      }
      for (const sig of ['SIGTERM', 'SIGKILL']) {
        if (gone()) break
        signal(sig)
        for (let waited = 0; waited < stopWaitMs && !gone(); waited += 50) await sleep(50)
      }
      return { stopped: gone() }
    },
  }
}

/** Windows quoting for one argument of a command line. */
function winArg(a) {
  const s = String(a)
  if (s && !/[\s"]/.test(s)) return s
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`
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

/** The keeper: a fixed file of this check in scripts/, which ships to no user, never written at run time (see its own header). */
const KEEPER_FILE = fileURLToPath(new URL('./helper-check-keeper.ps1', import.meta.url))
const KEEPER_SYS = { spawn, spawnSync }

/**
 * Start `command` hidden on Windows, held by the keeper (scripts/helper-check-keeper.ps1) for as long as the check
 * uses it. The keeper is the one PowerShell this starts: it gets its settings on its input, and reads and presses
 * through the Helper's own reader (`reader`, bin/win32-limit-screen.ps1) inside itself.
 *   who()    { state: 'ours' } | { state: 'exited', code } | { state: 'other', name } | { state: 'unknown', why }
 *   run()    the `exec` the Helper's readAgentScreen and pressEnterOnce are given: their own read or press of
 *            this program, answered by the keeper; anything else is refused (code -1) and never reaches it
 *   stop()   end it by its handle, only while it is ours: { stopped, line }
 *   close()  let the keeper go; it ends the program on its way out, again only while it is ours. A keeper that
 *            has not ended `closeWaitMs` later is ended with all it started, by its own number
 * `expectName` is the name the program runs under, by default the launched file's own.
 */
export async function startKept({ command, args, cwd, env, dir, expectName = win32.basename(command).replace(/\.[^.\\/]+$/, ''), reader = join(defaultLimitHelperDir(), WIN32_LIMIT_HELPER_FILE_NAME), closeWaitMs = 15_000, sys = KEEPER_SYS }) {
  const keeper = sys.spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', KEEPER_FILE], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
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
  keeper.stdin.write(`${JSON.stringify({ program: command, argLine: args.map(winArg).join(' '), workDir: cwd, expectName, reader })}\n`)
  const first = await lines.next(PAINT_MAX_MS)
  const m = /^HOAI-STARTED (\d+) (\d*)$/.exec(first ?? '')
  if (!m) {
    if (!ended) keeper.kill()
    throw new Error(`claude.exe did not start in a hidden console: ${String(first ?? err).trim().slice(0, 200)}`)
  }
  const pid = Number(m[1])
  /** One question to the keeper. After one it did not answer in time, it is asked nothing more. */
  const ask = async (word) => {
    if (ended || lost) return null
    keeper.stdin.write(`${word}\n`)
    const line = await lines.next(KEEPER_ANSWER_MS)
    if (line === undefined) lost = true
    return line
  }
  const same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i])
  return {
    pid,
    start: m[2],
    async who() {
      return parseWho(await ask('check'))
    },
    async run(file, argv) {
      const hash = argv?.[argv.length - 1]
      const press = win32LimitHelperArgs({ helper: reader, consolePid: pid, mode: 'press', expectHash: hash })
      const word =
        file !== 'powershell.exe' ? null :
        same(argv, win32LimitHelperArgs({ helper: reader, consolePid: pid, mode: 'read' })) ? 'read' :
        press && same(argv, press) ? `press ${hash}` : null
      if (!word) return { code: -1, stdout: '', stderr: 'not the Helper\'s own read or press of the program the keeper holds', timedOut: false }
      if (ended || lost) return { code: null, stdout: '', stderr: 'the keeper is gone', timedOut: false }
      keeper.stdin.write(`${word}\n`)
      const done = word === 'read' ? 'HOAI-READ' : 'HOAI-PRESS'
      let stdout = ''
      for (;;) {
        const line = await lines.next(SCREEN_EXEC_TIMEOUT_MS)
        if (line === undefined) lost = true
        if (line === undefined || line === null) return { code: null, stdout, stderr: '', timedOut: line === undefined }
        const end = new RegExp(`^${done} (-?\\d+|-)$`).exec(line)
        if (end) return { code: end[1] === '-' ? null : Number(end[1]), stdout, stderr: '', timedOut: false }
        stdout += `${line}\n`
      }
    },
    async stop() {
      const line = await ask('stop')
      return { stopped: /^HOAI-STOPPED\b/.test(line ?? ''), line }
    },
    async close() {
      if (!ended) keeper.stdin.end()
      const until = Date.now() + closeWaitMs
      while (!ended && Date.now() < until) await sleep(100)
      if (ended) return
      // Still there: the keeper and what it started (the program, a reader stuck in its console), by the keeper's
      // own number, which cannot pass on while node holds it. Then node's own handle on it.
      sys.spawnSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(keeper.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      if (!ended) keeper.kill()
    },
  }
}

/**
 * Windows: claude.exe held by a keeper, read and pressed through the Helper's own reader inside it. Every read
 * attaches to a console and takes a moment, much more on a busy computer, so each one is kept with when it
 * began and ended, and 'by' and 'after' count only what those times make sure (see runSteps). `sys` is the
 * keeper, the reader and the clock (the real ones unless a test passes its own).
 */
export async function windowsProc({ command, args, t, env, pluginRoot, sys = { start: startKept, look: readAgentScreen, press: pressEnterOnce, now: Date.now, sleep } }) {
  // Before the program starts, so no screen can have shown earlier.
  let blankAt = sys.now()
  const helper = join(pluginRoot, 'bin', WIN32_LIMIT_HELPER_FILE_NAME)
  const kept = await sys.start({ command, args, cwd: t.project, env, dir: t.root, reader: helper })
  // The Helper's own key path to an agent's console, with this claude.exe as the console. Its read and press run
  // inside the keeper (kept.run): one PowerShell for the whole paint, not one per read.
  const keyPath = { kind: 'console', consolePid: kept.pid, helper }
  const exec = (file, a, o) => kept.run(file, a, o)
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
