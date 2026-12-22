// Local inputs have fixed filenames. Only the selected fields of a live CLI event are saved.
import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { lstat, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { limitSample, newestSample, savedEventSample, statusSample, switcherSample, usageId } from './subscription-usage.mjs'

// A damaged or locked file counts as no reading.
function readSmallJson(directories, name) {
  let fd
  try {
    if (!directories.every(path => lstatSync(path).isDirectory())) return null
    const path = join(directories.at(-1), name)
    if (!lstatSync(path).isFile()) return null
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0))
    const entry = fstatSync(fd)
    if (!entry.isFile() || entry.nlink !== 1 || entry.size < 1 || entry.size > 16384) return null
    const bytes = Buffer.alloc(entry.size)
    if (readSync(fd, bytes) !== bytes.length) return null
    return { value: JSON.parse(bytes.toString('utf8')), readAt: entry.mtime.toISOString() }
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function profileParents(profile) {
  const root = dirname(profile)
  return [dirname(root), root, profile]
}

export function readStatusTap(profile) {
  return readSmallJson([...profileParents(profile), join(profile, 'state'), join(profile, 'state', 'usage')], 'last-status.json')
}

export function profileSample(profile, account, now = Date.now(), since = 0) {
  const tap = readStatusTap(profile)
  const event = readSmallJson(profileParents(profile), 'usage-event.json')?.value
  return newestSample([
    savedEventSample(event),
    statusSample(tap?.value?.rate_limits, tap?.readAt),
    switcherSample(account),
  ].filter(sample => {
    if (!sample) return false
    const at = Date.parse(sample.readAt)
    const age = now - at
    return at >= since && age >= -60_000 && age < 10 * 60_000
  }))
}

// Called when stdout delivers the event. Chat frames and the CLI's other fields stay out of the file.
export function usageEventRecorder(home, configDir, log = (_line) => {}) {
  if (!home || !configDir || !usageId.test(basename(configDir))) return
  const profile = resolve(configDir)
  if (dirname(profile) !== resolve(home, '.bgos-agent', 'helper-accounts')) return
  let nextWrite = 0
  return (frame) => {
    if (frame.type !== 'rate_limit_event' || Date.now() < nextWrite) return
    const sample = limitSample(frame.rate_limit_info, new Date().toISOString())
    if (!sample) return
    nextWrite = Date.now() + 5 * 60_000
    return saveEvent(profile, sample).catch(() => log('Usage sample unavailable'))
  }
}

async function saveEvent(profile, value) {
  for (const dir of profileParents(profile)) if (!(await lstat(dir)).isDirectory()) return
  const temp = join(profile, randomUUID() + '.tmp')
  await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
  try {
    await rename(temp, join(profile, 'usage-event.json'))
  } finally {
    await unlink(temp).catch(() => {})
  }
}

export function accountSample(home, account, now, since = 0) {
  if (account.signedIn !== true || typeof account.id !== 'string' || !usageId.test(account.id)) return null
  return profileSample(join(home, '.bgos-agent', 'helper-accounts', account.id), account, now, since)
}
