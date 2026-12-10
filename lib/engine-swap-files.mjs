import { randomUUID } from 'node:crypto'
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const engineSwapEnabled = env => String(env.AGENT_ENGINE_SWAP ?? '').trim().toLowerCase() === 'true'
export const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)

export function privateWrite(path, bytes, mode = 0o600) {
  const temp = join(dirname(path), '.swap-' + randomUUID())
  try {
    writeFileSync(temp, bytes, { flag: 'wx', mode })
    chmodSync(temp, mode & 0o777)
    renameSync(temp, path)
  } finally {
    if (existsSync(temp)) unlinkSync(temp)
  }
}

export function entry(path) {
  try { return lstatSync(path) } catch (error) { if (error.code !== 'ENOENT') throw error }
}
export function plain(path, max = 1024 * 1024) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > max) throw Error('A swap file is unavailable or too large.')
    return readFileSync(fd)
  } finally { closeSync(fd) }
}
export function jsonFile(path) {
  return entry(path) ? JSON.parse(plain(path).toString()) : null
}
