import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { createServer } from 'node:net'
import { parseWatcherArgs } from '../bin/hoai-watcher.mjs'
import { listProcesses, PROCESS_LIST_TIMEOUT_MS } from './process-tree.mjs'
import { isDeepStrictEqual } from 'node:util'
import { joinDir } from './service-supervision.mjs'

// A filesystem that cannot identify a file cannot grant ownership of it.
// Bigint stats preserve file numbers above the precision of a JS number.
export function fileIdentity({ dev, ino }) {
  if (![dev, ino].every(n => typeof n === 'bigint' && n > 0n)) throw Error('The file identity could not be confirmed.')
  return { dev: String(dev), ino: String(ino) }
}

// A crash releases the kernel lock. A leftover file on Darwin is reusable.
function lockDarwin(path) {
  const O_EXLOCK = 0x20
  let fd
  try {
    fd = openSync(path, constants.O_CREAT | constants.O_RDONLY | constants.O_NOFOLLOW | O_EXLOCK | constants.O_NONBLOCK, 0o600)
    const file = fstatSync(fd, { bigint: true })
    const identity = fileIdentity(file)
    const named = () => {
      const stat = entry(path, { bigint: true })
      return stat && isDeepStrictEqual(fileIdentity(stat), identity)
    }
    if (!file.isFile()) throw Error('Invalid agent lock file.')
    // An opener can reach the old vnode just before its holder unlinks it.
    // It may enter the critical section only if it locked the named file.
    if (!named()) { closeSync(fd); return null }
    return () => {
      try { if (named()) unlinkSync(path) } finally { closeSync(fd) }
    }
  } catch (error) {
    if (fd !== undefined) closeSync(fd)
    if (error.code === 'EAGAIN') return null
    throw error
  }
}

// realpath needs an existing leaf. During replacement even a valid alias can
// temporarily dangle. Resolve its target before locking the missing name.
function canonicalStatePath(path, links = 0) {
  try { return realpathSync.native(path) } catch (error) { if (error.code !== 'ENOENT') throw error }
  const parent = dirname(path)
  if (parent === path || links >= 40) throw Error('Cannot resolve the agent state path.')
  if (entry(path)?.isSymbolicLink()) return canonicalStatePath(resolve(parent, readlinkSync(path)), links + 1)
  return join(canonicalStatePath(parent, links), basename(path))
}

export async function lockEngineSwap(ctx, dir, create = true) {
  if (ctx.fs?.lockEngineSwap) return ctx.fs.lockEngineSwap(dir)
  // Only the native adapter can map an agent directory to a kernel object.
  if (ctx.fs && !ctx.fs.nativePaths) throw Error('The filesystem must supply its agent lock.')
  const name = canonicalStatePath(resolve(dir))
  mkdirSync(dirname(name), { recursive: true, mode: 0o700 })
  const windows = process.platform === 'win32'
  const key = createHash('sha256').update(windows ? name.toLowerCase() : name).digest('hex')
  const release = process.platform === 'darwin'
    ? lockDarwin(join(dirname(name), '.hoai-engine-' + key + '.lock'))
    : await lockEndpoint(key, windows)
  if (!release) return null
  try {
    if (create && !existsSync(name)) mkdirSync(name, { recursive: true, mode: 0o700 })
    let generation = statSync(dir, { bigint: true, throwIfNoEntry: false })
    release.verify = () => {
      const current = statSync(dir, { bigint: true, throwIfNoEntry: false })
      if (!current && !generation && canonicalStatePath(resolve(dir)) === name) return
      generation ??= current
      if (!current || !isDeepStrictEqual(fileIdentity(current), fileIdentity(generation)) || realpathSync.native(dir) !== name)
        throw Error('The agent state directory changed.')
    }
    release.verify()
    return release
  } catch (error) { await release(); throw error }
}

async function lockEndpoint(key, windows) {
  if (!windows && process.platform !== 'linux') throw Error('Unsupported agent lock platform.')
  const endpoint = (windows ? '\\\\.\\pipe\\' : '\0') + 'hoai-engine-' + key
  const server = createServer(socket => socket.destroy())
  return new Promise((resolve, reject) => {
    server.once('error', error => {
      if (error.code === 'EADDRINUSE' || (windows && error.code === 'EACCES')) resolve(null)
      else reject(error)
    })
    server.listen({ path: endpoint, exclusive: true }, () => resolve(() => new Promise(done => server.close(done))))
  })
}

// Peer discovery needs just PID and command. System accounts can have signed
// UIDs on Darwin and a localized start date says nothing about this protocol.
async function listHelperProcesses(ctx) {
  if (ctx.platform === 'win32') return listProcesses(ctx)
  const args = ctx.platform === 'darwin' ? ['-axww', '-o', 'pid=,command='] : ['-eww', '-o', 'pid=,args=']
  try {
    const result = await ctx.exec('ps', args, { env: ctx.env, timeoutMs: PROCESS_LIST_TIMEOUT_MS })
    if (result.code !== 0 || result.timedOut) return { ok: false }
    const processes = []
    for (const line of result.stdout.trim().split(/\r?\n/)) {
      const match = /^\s*(\d+)(?:\s+(.*))?$/.exec(line)
      if (!match) return { ok: false }
      processes.push({ pid: Number(match[1]), command: match[2] ?? '' })
    }
    return { ok: true, processes }
  } catch { return { ok: false } }
}

export const peerWait = 'Another Helper is running. This Helper will wait until it is alone.'
const inventoryWait = 'The Helper process list could not be verified.'

// ps flattens argv on POSIX. Request the kernel's argument vector only for a
// candidate. On Darwin KERN_PROCARGS2 begins with argc and the executable
// path. Return exactly argc arguments, never the environment that follows.
const darwinArgv = String.raw`my $pid = int($ARGV[0]);
my $mib = pack("i*", 1, 49, $pid);
my $buf = "\0" x 1048576;
my $size = pack("J", length($buf));
syscall(202, $mib, 3, $buf, $size, 0, 0) == 0 or exit 1;
my $argc = unpack("i", substr($buf, 0, 4, ""));
$buf =~ s/^[^\0]*\0+//;
my @args = split(/\0/, $buf, $argc + 1);
exit 1 unless $argc > 0 && @args >= $argc;
print join("\0", @args[0 .. $argc - 1]);`

// Windows exposes the original CreateProcess command line. Quotes delimit
// fields and a run of backslashes before a quote escapes pairs of slashes.
function commandWords(line) {
  const args = []
  let word = '', quoted = false, started = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (!quoted && /\s/.test(c)) {
      if (started) args.push(word)
      started = false
      word = ''
      continue
    }
    started = true
    if (c === '"') quoted = !quoted
    else if (c === '\\') {
      let end = i + 1
      while (line[end] === '\\') end++
      const count = end - i
      if (line[end] === '"') {
        word += '\\'.repeat(Math.floor(count / 2))
        if (count % 2) word += '"'
        else quoted = !quoted
        i = end
      } else { word += '\\'.repeat(count); i = end - 1 }
    } else word += c
  }
  if (started) args.push(word)
  return args
}

function daemonArgs(argv) {
  if (!/^(node|bun)(\.exe)?$/i.test(argv[0]?.split(/[\\/]/).pop())) return false
  let i = 1
  if (/^bun(?:\.exe)?$/i.test(argv[0].split(/[\\/]/).pop()) && argv[i] === 'run') i++
  while (i < argv.length && argv[i].startsWith('-')) {
    const flag = argv[i++]
    if (['-e', '--eval', '-p', '--print', '--check', '-c', '--test'].includes(flag)) return false
    if (flag === '--') break
    if (['-r', '--require', '--import', '--loader', '--experimental-loader', '--conditions', '-C', '--env-file'].includes(flag)) i++
  }
  if (argv[i]?.split(/[\\/]/).pop()?.toLowerCase() !== 'hoai-watcher.mjs') return false
  const { command, errors, flags } = parseWatcherArgs(argv.slice(i + 1))
  return command === 'run' && !flags.help && errors.length === 0
}

export async function helperSwapStatus(ctx) {
  const table = await (ctx.listHelperProcesses ?? listHelperProcesses)(ctx)
  if (!table.ok) return inventoryWait
  for (const { pid, command, argv } of table.processes) {
    if (pid === process.pid) continue
    if (argv) { if (daemonArgs(argv)) return peerWait; continue }
    if (!/hoai-watcher\.mjs/i.test(command) || !/^"?(?:[^"\n]*?[\\/])?(?:node|bun)(?:\.exe)?"?\s/i.test(command)) continue
    let args
    if (ctx.platform === 'win32' || ctx.listHelperProcesses) args = commandWords(command)
    else if (ctx.platform === 'linux') {
      try { args = readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0').slice(0, -1) }
      catch (error) { if (error.code === 'ENOENT') continue; return inventoryWait }
    } else {
      const r = await ctx.exec('/usr/bin/perl', ['-e', darwinArgv, String(pid)], { timeoutMs: PROCESS_LIST_TIMEOUT_MS })
      if (r.code !== 0 || r.timedOut) return inventoryWait
      args = r.stdout.split('\0')
    }
    if (daemonArgs(args)) return peerWait
  }
  return null
}

export function helperAdmission(ctx) {
  let reason = null
  return async () => {
    reason ??= await (ctx.peerStatus ? ctx.peerStatus() : helperSwapStatus(ctx))
    if (reason) throw Object.assign(Error(reason), { peerReason: reason })
  }
}
export const lockWait = 'Waiting for the Helper that holds the engine swap lock.'

export function readEngineJournal(ctx, dir) {
  const path = joinDir(dir, 'engine-swap.json')
  // An injected lock and its journal belong to the same filesystem.
  const fs = ctx.fs?.nativePaths ? null : ctx.fs
  if (!(fs ? fs.exists(path) : entry(path))) return null
  const raw = fs ? fs.readFile(path) : plain(path, Infinity)
  const journal = JSON.parse(String(raw))
  if (!journal || typeof journal !== 'object' || Array.isArray(journal)) throw Error('Invalid engine swap journal.')
  return journal
}

export function journalReason(journal) {
  if (!journal) return null
  if (journal.schemaVersion !== undefined && journal.schemaVersion !== 1) return 'Waiting for a compatible engine swap journal.'
  if (journal.discovering) return 'Waiting for the engine binding after interrupted discovery.'
  const reason = [journal.swap?.failure, journal.recovery].filter(Boolean).join(' ')
  if (reason) return reason
  if (journal.swap) return 'Waiting for engine swap ' + journal.swap.phase + '.'
  if (!['claude-code', 'codex'].includes(journal.engine)) return 'Waiting for a confirmed engine binding.'
  return null
}

// Keep the lock through command acceptance. Some task and service adapters await
// a read-back between deciding to restart and dispatching the actual command.
export async function withClaudeStart(ctx, dir, dispatch) {
  const held = { ok: false, how: /** @type {const} */ ('none'), message: 'engine_swap_in_progress' }
  if (!dir) return held
  let release
  try {
    if (ctx.startLease?.dir !== dir) {
      try { release = await lockEngineSwap(ctx, dir) } catch { return { ...held, message: 'engine_swap_lock_unavailable' } }
      if (!release) return held
    }
    const verify = () => {
      release?.verify?.()
      ctx.startLease?.verify?.()
      let journal
      try { journal = readEngineJournal(ctx, dir) } catch { throw Error(held.message) }
      if (journalReason(journal) || journal?.engine === 'codex') throw Error(held.message)
    }
    verify()
    return await dispatch(verify)
  } catch (error) {
    if (error.message === held.message) return held
    throw error
  } finally { await release?.() }
}

export const engineSwapEnabled = env => String(env.AGENT_ENGINE_SWAP ?? '').trim().toLowerCase() === 'true'
export const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)

export function privateWrite(path, bytes, mode = 0o600, verify = () => {}, exclusive = false) {
  const temp = join(dirname(path), '.swap-' + randomUUID())
  try {
    writeFileSync(temp, bytes, { flag: 'wx', mode })
    chmodSync(temp, mode & 0o777)
    verify()
    if (exclusive) linkSync(temp, path)
    else renameSync(temp, path)
  } finally {
    if (existsSync(temp)) unlinkSync(temp)
  }
}

export function entry(path, options = {}) {
  try { return lstatSync(path, options) } catch (error) { if (error.code !== 'ENOENT') throw error }
}
export function plain(path, max = 1024 * 1024) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > max) throw Error('A swap file is unavailable or too large.')
    return readFileSync(fd)
  } finally { closeSync(fd) }
}
export const validGeneration = g => Number.isSafeInteger(g?.pid) && g.pid > 1 && uuid(g.bootId)

export function jsonFile(path, max = undefined) {
  return entry(path) ? JSON.parse(plain(path, max).toString()) : null
}
