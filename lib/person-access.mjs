/**
 * A shared fill records the person and origin before typing. A smaller share
 * invalidates the whole person browser. Only its host can stop it and remove
 * the profile. The pairing and lane processes can only queue that work.
 */
import * as nodeFs from 'node:fs'
import { randomBytes } from 'node:crypto'
import { secretDigest } from './browser-secret-redactor.mjs'
import { dirname, join } from 'node:path'

import { isSafeAssistantId, isSafeLaneUserId, laneUserKey } from './lane-core.mjs'
import { personNamesPath } from './person-browser-profile.mjs'

export const PEOPLE_ACCESS_PATH = '/api/v1/vault/host/people-access'
const RECORD = 'vault-people-access.json'
const QUEUE = 'vault-people-access.queue.jsonl'
const ORIGINS_MAX = 200
const QUEUE_MAX_BYTES = 256 * 1024

// An HTTPS origin, or a loopback HTTP one (a local site the vault keeps logins for too, lib/agent-browser-vault.mjs validOrigin).
function httpsOrigin(value) {
  if (typeof value !== 'string' || value.length > 2048) return null
  try {
    const u = new URL(value)
    const loopback = u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)
    return (u.protocol === 'https:' || loopback) && u.origin === value ? value : null
  } catch {
    return null
  }
}

function agentDir(agentRoot, assistantId) {
  if (!isSafeAssistantId(assistantId)) throw new Error('person access: unsafe assistant id')
  return join(agentRoot, String(assistantId))
}

function writePrivate(fs, path, text) {
  const tmp = `${path}.${process.pid}.tmp`
  fs.writeFileSync(tmp, text, { mode: 0o600 })
  fs.renameSync(tmp, path)
  try { fs.chmodSync(path, 0o600) } catch {}
}

/** The record is unreadable: every fill of the owner's logins is refused until it is readable. */
export class AccessRecordError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

/**
 * The record: userId to its sorted origins. No file is an empty record. A file
 * that cannot be read or parsed, or names more origins for a person than the
 * record keeps, is NOT empty: it throws `access_record_unreadable`, so nothing
 * is filled and nothing is written over it (an
 * unreadable record read as empty was then written back empty, and its sites
 * were never cleared).
 */
export function readAccessRecord({ agentRoot, assistantId, fs = nodeFs }) {
  let text
  try {
    text = fs.readFileSync(join(agentDir(agentRoot, assistantId), RECORD), 'utf8')
  } catch (err) {
    if (err?.code === 'ENOENT') return {}
    throw new AccessRecordError('access_record_unreadable')
  }
  let raw
  try { raw = JSON.parse(text) } catch { throw new AccessRecordError('access_record_unreadable') }
  if (!raw || typeof raw !== 'object' || (raw.people !== undefined && (typeof raw.people !== 'object' || raw.people === null))) throw new AccessRecordError('access_record_unreadable')
  const out = Object.create(null)
  for (const [userId, origins] of Object.entries(raw.people ?? {})) {
    if (!isSafeLaneUserId(userId) || !Array.isArray(origins)) throw new AccessRecordError('access_record_unreadable')
    const kept = [...new Set(origins.map(httpsOrigin).filter(Boolean))].sort()
    if (kept.length > ORIGINS_MAX) throw new AccessRecordError('access_record_unreadable')
    if (kept.length) out[userId] = kept
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)))
}

/**
 * Change the record by `edit`, read and written in one synchronous step, so
 * no other change made while an effect was awaited is lost (a reconcile wrote back the record it read before its awaits, and
 * a fill recorded meanwhile vanished from it).
 */
function updateAccessRecord({ agentRoot, assistantId, fs }, edit) {
  const people = readAccessRecord({ agentRoot, assistantId, fs })
  edit(people)
  writeAccessRecord({ agentRoot, assistantId, people, fs })
}

function writeAccessRecord({ agentRoot, assistantId, people, fs = nodeFs }) {
  const dir = agentDir(agentRoot, assistantId)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  writePrivate(fs, join(dir, RECORD), `${JSON.stringify({ v: 1, people })}\n`)
}

/** A fill of the owner's login for `userId` was made for `origin`. */
export function recordFillOrigin({ agentRoot, assistantId, userId, origin, fs = nodeFs }) {
  if (!isSafeLaneUserId(userId)) throw new Error('person access: unsafe person id')
  const o = httpsOrigin(origin)
  if (!o) throw new Error('person access: not an https origin')
  updateAccessRecord({ agentRoot, assistantId, fs }, (people) => {
    const next = [...new Set([...(people[userId] ?? []), o])].sort()
    // A full record refuses a new site rather than forgetting one it holds, which could then never be cleared.
    if (next.length > ORIGINS_MAX) throw new AccessRecordError('access_record_full')
    people[userId] = next
  })
}

/** GET people-access with the agent's own pairing; null on a 404, an error or a shape it cannot read. */
/**
 * @param {{ backendUrl: string, token: string, assistantId: number | string, fetchImpl?: (url: string, init: any) => Promise<Response>, timeoutMs?: number }} input
 */
export async function fetchPeopleAccess({ backendUrl, token, assistantId, fetchImpl = globalThis.fetch, timeoutMs = 15_000 }) {
  try {
    const base = String(backendUrl ?? '').trim().replace(/\/+$/, '').replace(/\/api\/v1$/, '')
    const res = await fetchImpl(`${base}${PEOPLE_ACCESS_PATH}?assistantId=${encodeURIComponent(String(assistantId))}`, {
      method: 'GET',
      headers: { Accept: 'application/json', 'X-BGOS-Pairing': token },
      // Never followed: a redirect would carry the pairing header to wherever it points.
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return null
    const body = await res.json()
    if (!validAccess(body, assistantId)) return null
    return body
  } catch {
    return null
  }
}

function validOrigins(origins) {
  return Array.isArray(origins) && new Set(origins).size === origins.length && origins.every(o => httpsOrigin(o) !== null)
}

function validAgent(value, expected) {
  return ['number', 'string'].includes(typeof value) && isSafeAssistantId(value) && String(value) === String(expected)
}

function validAccess(body, assistantId) {
  if (!validAgent(body?.assistantId, assistantId) || !Array.isArray(body.people)) return false
  const ids = new Set()
  for (const p of body.people) {
    if (!isSafeLaneUserId(p?.userId) || ids.has(p.userId) || !validOrigins(p.origins)) return false
    ids.add(p.userId)
  }
  return true
}

/** Only retire the observations whose removal actually completed. A different
 * fill recorded while the host was closing a browser must survive. */
async function discard(ctx, userId, observed, deleteProfile) {
  if (await deleteProfile(userId) !== true) return false
  updateAccessRecord(ctx, people => {
    if (!people[userId]) return
    const left = people[userId].filter(origin => !observed.includes(origin))
    if (left.length) people[userId] = left
    else delete people[userId]
  })
  return true
}

export async function reconcilePeopleAccess({ agentRoot, assistantId, answer, ownerUserId = /** @type {string | null} */ (null), deleteProfile, fs = nodeFs }) {
  let deleted = 0
  if (!validAccess(answer, assistantId)) return { deleted }
  const listed = new Map(answer.people.map(p => [p.userId, new Set(p.origins)]))
  const ctx = { agentRoot, assistantId, fs }
  for (const [userId, origins] of Object.entries(readAccessRecord(ctx))) {
    if (userId === ownerUserId || origins.every(origin => listed.get(userId)?.has(origin))) continue
    if (await discard(ctx, userId, origins, deleteProfile)) deleted++
  }
  return { deleted }
}

function readChange(f, assistantId, ownerUserId) {
  if (!validAgent(f?.assistantId, assistantId) || !isSafeLaneUserId(f.userId) || f.userId === ownerUserId ||
      typeof f.all !== 'boolean' || !validOrigins(f.origins) || (!f.all && !f.origins.length)) return null
  return { assistantId: Number(assistantId), userId: f.userId, all: f.all, origins: f.origins }
}

export async function applyAccessChange({ agentRoot, assistantId, frame, ownerUserId = /** @type {string | null} */ (null), deleteProfile, fs = nodeFs }) {
  const change = readChange(frame, assistantId, ownerUserId)
  if (!change) return false
  const ctx = { agentRoot, assistantId, fs }
  const observed = readAccessRecord(ctx)[change.userId] ?? []
  return discard(ctx, change.userId, observed, deleteProfile)
}

/** The owner's daemon: queue a frame for this agent's browser host. True when queued. */
export function queueAccessChange({ agentRoot, assistantId, frame, fs = nodeFs }) {
  const change = readChange(frame, assistantId, null)
  if (!change) return false
  const dir = agentDir(agentRoot, assistantId)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, QUEUE)
  try { if (fs.statSync(path).size > QUEUE_MAX_BYTES) return false } catch {}
  fs.appendFileSync(path, `${JSON.stringify(change)}\n`, { mode: 0o600 })
  return true
}

/** The owner's daemon (re)connected: ask the host to reconcile with the server, which it does on its next sweep. */
export function queueAccessReconcile({ agentRoot, assistantId, fs = nodeFs }) {
  const dir = agentDir(agentRoot, assistantId)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, QUEUE)
  try { if (fs.statSync(path).size > QUEUE_MAX_BYTES) return false } catch {}
  fs.appendFileSync(path, `${JSON.stringify({ reconcile: true })}\n`, { mode: 0o600 })
  return true
}

// Keep the claimed file through a crash. A new browser must wait for any
// outstanding removal for this person, including one already being handled.
export function queuedRemoval({ agentRoot, assistantId, userId, ownerUserId }) {
  const path = join(agentDir(agentRoot, assistantId), QUEUE)
  for (const file of [path, path + '.draining']) {
    let text
    try { text = nodeFs.readFileSync(file, 'utf8') } catch (err) {
      if (err?.code === 'ENOENT') continue
      throw err
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      if (readChange(JSON.parse(line), assistantId, ownerUserId)?.userId === userId) return true
    }
  }
  return false
}

const draining = new Set()
/** The host: apply every queued change once, and one reconcile however many were asked. Returns how many applied. */
export async function drainAccessChanges({ agentRoot, assistantId, ownerUserId = /** @type {string | null} */ (null), deleteProfile, reconcile = /** @type {null | (() => Promise<unknown>)} */ (null), fs = nodeFs }) {
  const path = join(agentDir(agentRoot, assistantId), QUEUE)
  const taken = path + '.draining'
  if (draining.has(path)) return 0
  draining.add(path)
  try {
    if (!fs.existsSync(taken)) {
      try { fs.renameSync(path, taken) } catch (err) {
        if (err?.code === 'ENOENT') return 0
        throw err
      }
    }
    const text = fs.readFileSync(taken, 'utf8')
    const applied = await applyQueued(text, { path, agentRoot, assistantId, ownerUserId, deleteProfile, reconcile, fs })
    fs.unlinkSync(taken)
    return applied
  } finally { draining.delete(path) }
}

async function applyQueued(text, { path, agentRoot, assistantId, ownerUserId, deleteProfile, reconcile, fs }) {
  let applied = 0
  let reconcileAsked = false
  // A change whose effect failed (or that met an unreadable record) goes back
  // in the queue, so no removal is ever dropped.
  const retry = []
  let failed = false
  const watched = (fn) => async (...args) => {
    try {
      const result = await fn(...args)
      if (result === false) failed = true
      return result
    } catch (err) {
      failed = true
      throw err
    }
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let frame
    try { frame = JSON.parse(line) } catch { continue }
    if (frame?.reconcile === true) { reconcileAsked = true; continue }
    failed = false
    try {
      if (await applyAccessChange({ agentRoot, assistantId, frame, ownerUserId, deleteProfile: watched(deleteProfile), fs })) applied += 1
    } catch {
      failed = true
    }
    if (failed) retry.push(line)
  }
  if (retry.length) fs.appendFileSync(path, `${retry.join('\n')}\n`, { mode: 0o600 })
  if (reconcileAsked && reconcile) {
    await reconcile()
    applied += 1
  }
  return applied
}

// ── The host's effects on a person's browser ────────────────────────────────

export function hasAccessRecord({ agentRoot, assistantId }) {
  return nodeFs.existsSync(join(agentDir(agentRoot, assistantId), RECORD))
}

// The host has no chat authority. Leave one fixed notice for this person's
// authenticated daemon to send in their own chat.
export function browserNoticePath({ agentRoot, assistantId, userId }) {
  return join(agentDir(agentRoot, assistantId), 'browser-notices', laneUserKey(userId))
}
export function noteBrowserDiscarded(ctx) {
  const file = browserNoticePath(ctx)
  nodeFs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writePrivate(nodeFs, file, '1\n')
}

// A private key per browser. Migrate old name files before the first read.
function browserDigests(path, fs, values) {
  const keyPath = path + '.key'
  const invalid = () => { throw new AccessRecordError('browser_names_unreadable') }
  const exists = fs.existsSync(path)
  const raw = exists ? JSON.parse(fs.readFileSync(path, 'utf8')) : null
  if (!raw && (exists || fs.existsSync(keyPath))) invalid()
  if (!raw && !values) return null
  fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  if (!fs.existsSync(keyPath)) {
    if (raw && raw.v !== 1) invalid()
    fs.writeFileSync(keyPath, randomBytes(32), { mode: 0o600, flag: 'wx' })
  }
  const key = fs.readFileSync(keyPath)
  if (key.length !== 32) invalid()
  let entries = []
  if (raw?.v === 1 && Array.isArray(raw.names) && raw.names.length && raw.names.every(n => typeof n === 'string' && n && n.length <= 4096)) {
    values = [...raw.names, ...(values ?? [])]
  } else if (raw) {
    if (raw.v !== 2 || !Array.isArray(raw.entries) || !raw.entries.length || raw.entries.length > 400 ||
      !raw.entries.every(e => Array.isArray(e) && e.length === 2 &&
      Number.isSafeInteger(e[0]) && e[0] && Math.abs(e[0]) <= 8192 && /^[a-f0-9]{64}$/.test(e[1]))) invalid()
    entries = raw.entries
  }
  if (values) {
    for (const value of values) {
      if (!value) continue
      const pair = secretDigest(key, value)
      if (!entries.some(e => e[1] === pair[1] && e[0] === pair[0])) entries.push(pair)
    }
    if (entries.length > 400) throw new AccessRecordError('browser_names_full')
    writePrivate(fs, path, JSON.stringify({ v: 2, entries }))
  }
  return { key, entries }
}

export function rememberPersonLogin({ agentRoot, assistantId, userId, name, password, fs = nodeFs }) {
  browserDigests(personNamesPath({ agentRoot, assistantId, userId }), fs, [name, password])
}

export function restorePersonNames({ agentRoot, assistantId, principal, engine, fs = nodeFs }) {
  const m = /^user-(user_[A-Za-z0-9_-]{1,240})$/.exec(String(principal ?? ''))
  if (!m) return 0
  const saved = browserDigests(personNamesPath({ agentRoot, assistantId, userId: m[1] }), fs, null)
  if (!saved) return 0
  engine.sharedLogin = true
  engine.restoreSecrets(saved.key, saved.entries)
  return saved.entries.length
}

// ── A profile deletion that failed is kept, and tried again before reuse ────

const PENDING_DELETE = 'vault-people-pending-delete.json'

function readPendingDeletes(fs, path) {
  let text
  try {
    text = fs.readFileSync(path, 'utf8')
  } catch (err) {
    if (err?.code === 'ENOENT') return []
    throw new AccessRecordError('pending_delete_unreadable')
  }
  let raw
  try { raw = JSON.parse(text) } catch { throw new AccessRecordError('pending_delete_unreadable') }
  if (!raw || !Array.isArray(raw.userIds) || !raw.userIds.every(isSafeLaneUserId)) throw new AccessRecordError('pending_delete_unreadable')
  return raw.userIds
}

/**
 * Owed deletions this process knows of, beside the file: a mark whose write
 * failed (a full or read only disk) still keeps that browser closed while this
 * host runs, and the record, which still lists the person, asks again later.
 */
const owedInProcess = new Set()
const owedKey = (agentRoot, assistantId, userId) => `${agentDir(agentRoot, assistantId)}\n${userId}`

/** A person's browser profile could not be deleted: kept, so it is deleted before that browser opens again. Throws when the file could not be written; it is owed in this process all the same. */
export function markProfileDeletePending({ agentRoot, assistantId, userId, fs = nodeFs }) {
  if (!isSafeLaneUserId(userId)) throw new Error('person access: unsafe person id')
  owedInProcess.add(owedKey(agentRoot, assistantId, userId))
  const dir = agentDir(agentRoot, assistantId)
  const path = join(dir, PENDING_DELETE)
  const userIds = [...new Set([...readPendingDeletes(fs, path), userId])].sort()
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  writePrivate(fs, path, `${JSON.stringify({ v: 1, userIds })}\n`)
}

/** Is a deletion of this person's profile still owed? An unreadable record answers yes. */
export function profileDeletePending({ agentRoot, assistantId, userId, fs = nodeFs }) {
  if (owedInProcess.has(owedKey(agentRoot, assistantId, userId))) return true
  try {
    return readPendingDeletes(fs, join(agentDir(agentRoot, assistantId), PENDING_DELETE)).includes(userId)
  } catch {
    return true
  }
}

/** The owed deletion of this person's profile was done. */
export function settleProfileDelete({ agentRoot, assistantId, userId, fs = nodeFs }) {
  const dir = agentDir(agentRoot, assistantId)
  const path = join(dir, PENDING_DELETE)
  const userIds = readPendingDeletes(fs, path)
  if (userIds.includes(userId)) writePrivate(fs, path, `${JSON.stringify({ v: 1, userIds: userIds.filter((u) => u !== userId) })}\n`)
  // After the file: a write that fails leaves it owed in both.
  owedInProcess.delete(owedKey(agentRoot, assistantId, userId))
}
