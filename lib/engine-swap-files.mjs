import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createServer } from 'node:net'
import { joinDir } from './service-supervision.mjs'

// Darwin's O_EXLOCK is acquired by open(2) on the directory itself. Linux
// abstract sockets and Windows named pipes have no filesystem entry to reclaim.
export async function lockEngineSwap(ctx, dir) {
  if (ctx.fs?.lockEngineSwap) return ctx.fs.lockEngineSwap(dir)
  // Only the native adapter can map an agent directory to a kernel object.
  if (ctx.fs && !ctx.fs.nativePaths) throw Error('The filesystem must supply its agent lock.')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (process.platform === 'darwin') {
    const O_EXLOCK = 0x20
    try {
      const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | O_EXLOCK | constants.O_NONBLOCK)
      return () => closeSync(fd)
    } catch (error) {
      if (error.code === 'EAGAIN') return null
      throw error
    }
  }
  const name = realpathSync.native(dir)
  const windows = process.platform === 'win32'
  if (!windows && process.platform !== 'linux') throw Error('Unsupported agent lock platform.')
  const key = createHash('sha256').update(windows ? name.toLowerCase() : name).digest('hex')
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
