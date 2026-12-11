import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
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

// Ask the running PID. Replacing a bundle on disk cannot upgrade an old peer.
function helperEndpoint(pid) {
  const name = 'hoai-helper-lease-v1-' + pid
  if (process.platform === 'win32') return '\\\\.\\pipe\\' + name
  return process.platform === 'linux' ? '\0' + name : join(tmpdir(), name + '.sock')
}

export async function advertiseHelperProtocol() {
  const server = createServer(socket => {
    socket.on('error', () => {})
    socket.end(String(process.pid))
  })
  return new Promise(resolve => {
    server.once('error', () => resolve(null))
    server.listen(helperEndpoint(process.pid), () => {
      server.unref()
      resolve(() => new Promise(done => server.close(done)))
    })
  })
}

async function speaksLeaseProtocol(pid) {
  return new Promise(resolve => {
    let reply = ''
    const socket = connect(helperEndpoint(pid))
    const finish = ok => { clearTimeout(timer); socket.destroy(); resolve(ok) }
    const timer = setTimeout(() => finish(false), 500)
    socket.on('data', data => { reply += data; if (reply.length > 20) finish(false) })
    socket.once('error', () => finish(false))
    socket.once('end', () => finish(reply === String(pid)))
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

export const mixedHelperReason = 'Engine switching is paused because another Helper lacks the lease protocol.'
export async function helperSwapStatus(ctx) {
  const table = await (ctx.listHelperProcesses ?? listHelperProcesses)(ctx)
  if (!table.ok) return 'The Helper process list could not be verified.'
  for (const { pid, command } of table.processes) {
    if (pid === process.pid || !/^"?(?:[^"\n]*[\\/])?(?:node|bun)(?:\.exe)?"?\s/i.test(command)) continue
    if (/(?:^|[\\/\s"'])hoai-watcher\.mjs["']?\s+(?:["']?run["']?)(?:\s|$)/i.test(command) &&
        !await speaksLeaseProtocol(pid)) return mixedHelperReason
  }
  return null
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
      if (ctx.startLease?.ordinaryOnly) return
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
