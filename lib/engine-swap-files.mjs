import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { createServer } from 'node:net'
import { isDeepStrictEqual } from 'node:util'
import { joinDir } from './service-supervision.mjs'
import { renamePrivateFile } from './watcher-bundle.mjs'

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

/**
 * Before 20.8.0 Node cut a Linux socket name at its first zero byte, so every agent's lock got the same empty
 * name and each waited for all the others. There the lock is `shared`: it excludes nobody, keep-alive runs as it
 * did before this lock existed, and no agent is moved.
 */
export function namedLocksWork(platform, version) {
  const [major, minor] = String(version).split('.').map(Number)
  return platform !== 'linux' || major > 20 || (major === 20 && minor >= 8)
}

export async function lockEngineSwap(ctx, dir, create = true) {
  if (ctx.fs?.lockEngineSwap) return ctx.fs.lockEngineSwap(dir)
  // Only the native adapter can map an agent directory to a kernel object.
  if (ctx.fs && !ctx.fs.nativePaths) throw Error('The filesystem must supply its agent lock.')
  const name = canonicalStatePath(resolve(dir))
  mkdirSync(dirname(name), { recursive: true, mode: 0o700 })
  const windows = process.platform === 'win32'
  const key = createHash('sha256').update(windows ? name.toLowerCase() : name).digest('hex')
  const release = !namedLocksWork(process.platform, process.versions.node)
    ? Object.assign(() => {}, { shared: true })
    : process.platform === 'darwin'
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

export const lockWait = 'Waiting for the Helper that holds the engine swap lock.'
export const nodeTooOld = 'Moving this agent needs Node 20.8 or newer on this computer.'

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

const onCodex = 'agent_runs_on_codex'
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
      if (journalReason(journal)) throw Error(held.message)
      if (journal?.engine === 'codex') throw Error(onCodex)
    }
    verify()
    return await dispatch(verify)
  } catch (error) {
    if (error.message === held.message) return held
    if (error.message === onCodex) return { ...held, message: onCodex }
    throw error
  } finally { await release?.() }
}

// On unless set to false. It only says that this computer can move an agent. The
// server has its own switch and decides whether any move happens.
export const engineSwapEnabled = env => String(env.AGENT_ENGINE_SWAP ?? '').trim().toLowerCase() !== 'false'
export const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)

export function privateWrite(path, bytes, mode = 0o600, verify = () => {}, exclusive = false, durable = false) {
  const temp = join(dirname(path), '.swap-' + randomUUID())
  try {
    writeFileSync(temp, bytes, { flag: 'wx', mode, flush: durable })
    chmodSync(temp, mode & 0o777)
    verify()
    if (exclusive) linkSync(temp, path)
    else renamePrivateFile(temp, path)
    if (durable &&process.platform !== 'win32') {
      const directory = openSync(dirname(path), 'r')
      try { fsyncSync(directory) } finally { closeSync(directory) }
    }
  } finally {
    if (existsSync(temp)) unlinkSync(temp)
  }
}

const halfDone = /^\.swap-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

// A Helper that dies between writing its private copy and moving it into place leaves the copy behind, and it can
// hold the handover note. A connector may be writing one right now, so only older ones go.
export function removeHalfDone(dir, olderThanMs = 60_000) {
  let names
  try { names = readdirSync(dir) } catch { return }
  for (const name of names) {
    if (!halfDone.test(name)) continue
    const path = join(dir, name)
    try {
      const stat = entry(path)
      if (stat?.isFile() && Date.now() - stat.mtimeMs >= olderThanMs) unlinkSync(path)
    } catch { /* The next look tries again. */ }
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
