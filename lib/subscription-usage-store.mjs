// Local inputs have fixed filenames. Only the selected fields of a live CLI event are saved.
import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { lstat, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { limitSample, newestSample, savedEventSample, statusSample, switcherSample, usageId } from './subscription-usage.mjs'

function readSmallJson(directories, name, unreadable) {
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
  } catch (error) {
    if (error?.code !== 'ENOENT') unreadable?.()
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function profileParents(profile) {
  const root = dirname(profile)
  return [dirname(root), root, profile]
}

export function readStatusTap(profile, unreadable = undefined) {
  return readSmallJson([...profileParents(profile), join(profile, 'state'), join(profile, 'state', 'usage')], 'last-status.json', unreadable)
}

export function profileSample(profile, account) {
  let failed = false
  const unreadable = () => { failed = true }
  const tap = readStatusTap(profile, unreadable)
  const event = readSmallJson(profileParents(profile), 'usage-event.json', unreadable)?.value
  const reading = newestSample([
    savedEventSample(event),
    statusSample(tap?.value?.rate_limits, tap?.readAt),
    switcherSample(account),
  ].filter(sample => sample && Date.parse(sample.readAt) <= Date.now() + 60_000))
  if (!reading && failed) throw new Error('Usage sample unavailable')
  return reading
}

export function readUsageLinks(home, { backendUrl, machineId, pairingId }) {
  const base = join(home, '.bgos-agent')
  const config = readSmallJson([base, join(base, 'helper-accounts')], 'subscription-links.json')?.value
  const links = new Map()
  const expectedPairing = Number(pairingId)
  if (!config || config.backendUrl !== backendUrl || config.machineId !== machineId ||
      (!Number.isSafeInteger(expectedPairing) || expectedPairing < 1 || config.pairingId !== expectedPairing) || !Array.isArray(config.links) || config.links.length > 32) return links
  const subs = new Set()
  for (const link of config.links) {
    if (typeof link?.accountId !== 'string' || !usageId.test(link.accountId) ||
        typeof link.subscriptionId !== 'string' || !usageId.test(link.subscriptionId) ||
        links.has(link.accountId) || subs.has(link.subscriptionId)) return new Map()
    links.set(link.accountId, link.subscriptionId)
    subs.add(link.subscriptionId)
  }
  return links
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

export function publishSnapshotUsage(home, identity, snapshot, publish) {
  if (!snapshot?.accounts?.length) return
  const links = readUsageLinks(home, identity)
  for (const account of snapshot.accounts) {
    const subscriptionId = links.get(account.id)
    if (!subscriptionId || account.signedIn !== true) continue
    const profile = join(home, '.bgos-agent', 'helper-accounts', account.id)
    publish(subscriptionId, () => profileSample(profile, account))
  }
}
