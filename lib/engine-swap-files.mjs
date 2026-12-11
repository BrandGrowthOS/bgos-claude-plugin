import { randomUUID } from 'node:crypto'
import { chmodSync, closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { acquireLaneLock, defaultPidAlive, releaseLaneLock } from './lane-registry.mjs'

// The bundled watcher and the installed adapter can load separate module instances.
// A live lock, including one held by this PID, excludes both.
export function lockEngineSwap(ctx, dir) {
  const path = join(dir, 'engine-swap.lock')
  if (ctx.fs?.lockEngineSwap) return ctx.fs.lockEngineSwap(path)
  if (!acquireLaneLock(path, { isAlive: ctx.pidAlive ?? defaultPidAlive, reentrant: false }).acquired) return null
  return () => releaseLaneLock(path)
}

// A first discovery can hold the lock before it has a journal. Probe only
// existing locks so an ordinary switch-off sweep leaves no state behind.
export function swapLockHeld(ctx, dir) {
  if (!ctx.fs.exists(join(dir, 'engine-swap.lock'))) return false
  try {
    const release = lockEngineSwap(ctx, dir)
    if (!release) return true
    release()
    return false
  } catch { return true }
}

export function journalHoldsAgent(row) {
  try {
    const j = jsonFile(join(row.stateDir, 'engine-swap.json'), Infinity)
    return j?.engine === 'codex' || Boolean(j?.swap)
  } catch (error) { return error.code !== 'ENOENT' }
}

// Keep the lock through command acceptance. Some task and service adapters await
// a read-back between deciding to restart and dispatching the actual command.
export async function withClaudeStart(ctx, dir, dispatch) {
  const held = { ok: false, how: /** @type {const} */ ('none'), message: 'engine_swap_in_progress' }
  if (!dir) return held
  let release
  try {
    if (ctx.startLease?.dir !== dir) {
      try { release = lockEngineSwap(ctx, dir) } catch { return { ...held, message: 'engine_swap_lock_unavailable' } }
      if (!release) return held
    }
    const verify = () => {
      if (journalHoldsAgent({ stateDir: dir })) throw Error(held.message)
    }
    verify()
    return await dispatch(verify)
  } catch (error) {
    if (error.message === held.message) return held
    throw error
  } finally { release?.() }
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
