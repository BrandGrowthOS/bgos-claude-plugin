// The synchronous prompt hook and the Helper contend for the same admission
// lock. Only the Helper keeps it through the service manager's stop.
import { randomUUID } from 'node:crypto'
import { homedir, uptime } from 'node:os'
import { join } from 'node:path'
import { existsSync, unlinkSync } from 'node:fs'
import { acquireLaneLock, defaultPidAlive, releaseLaneLock, sleepSync, withFileLock } from './lane-registry.mjs'
import { entry, jsonFile, plain, privateWrite, uuid, validGeneration } from './engine-swap-files.mjs'

const file = (dir, kind) => join(dir, 'engine-swap-' + kind)
const ADMISSION_WAIT_MS = 1000

// A restart of the computer ends every process, so a record from before it holds
// nothing, whichever programs have its process numbers now.
function beforeRestart(path) {
  const stat = entry(path)
  return !!stat && stat.mtimeMs < Date.now() - uptime() * 1000 - 1000
}
const takeAdmission = lock =>
  acquireLaneLock(lock, { isAlive: pid => !beforeRestart(lock) && defaultPidAlive(pid) }).acquired

// Another prompt of this agent holds the lock for a few milliseconds. A pausing
// Helper holds it for as long as its stop takes, and then this prompt is refused.
function admitPrompt(lock) {
  const until = Date.now() + ADMISSION_WAIT_MS
  while (!takeAdmission(lock)) {
    if (Date.now() >= until) throw Error('The engine is pausing before accepting another turn.')
    sleepSync(20)
  }
}

// This hook runs on every prompt, so a damaged record must not refuse them all.
// The prompt writes a new one, and a pause never trusts a record it cannot read.
function turnRecord(path) {
  try {
    const turn = jsonFile(path)
    return Array.isArray(turn?.active) ? turn : null
  } catch { return null }
}

// A claude the agent starts itself inherits its id. The record belongs to the
// pinned session, and losing it would leave the agent looking busy to a move.
function ownedByPinnedSession(dir, prior, sessionId, daemonPid) {
  if (!prior || prior.sessionId === sessionId || prior.pid === daemonPid) return false
  try { return plain(join(dir, 'session-id')).toString().trim() === prior.sessionId } catch { return false }
}
// Once service control is dispatched it may still stop the CLI after a timeout
// or watcher exit. Both the daemon and its CLI must be gone before admission reopens.
export function claudeStopPending(dir, alive = defaultPidAlive) {
  const path = file(dir, 'stopping.json')
  if (beforeRestart(path)) return false
  const record = jsonFile(path)
  if (!record) return false
  if (!validGeneration(record.generation) || !Number.isSafeInteger(record.claudePid) || record.claudePid <= 1)
    throw Error('The service shutdown record cannot be verified.')
  return alive(record.generation.pid) || alive(record.claudePid)
}

export function hookSwapBoundary(payload, daemonPid, home = homedir(), id = process.env.HOAI_SUPERVISED_ASSISTANT_ID) {
  if (!['UserPromptSubmit', 'Stop', 'SessionEnd'].includes(payload.hook_event_name) || payload.agent_id ||
      !uuid(payload.session_id) || !/^[1-9]\d*$/.test(id ?? '')) return
  try { recordBoundary(payload, daemonPid, home, id) } catch (error) {
    // Nothing can move an agent that has no Codex side, so nothing here may refuse its prompts.
    if (existsSync(join(home, '.codex-bgos', 'agents', id))) throw error
  }
}

function recordBoundary(payload, daemonPid, home, id) {
  // The supervisor pin follows this CLI across directory and session changes.
  const dir = join(home, '.bgos-agent', id)
  const lock = file(dir, 'admission.lock')
  const prompt = payload.hook_event_name === 'UserPromptSubmit'
  if (prompt) admitPrompt(lock)
  const path = file(dir, 'turn.json')
  try {
    if (prompt && claudeStopPending(dir)) throw Error('The agent is awaiting service shutdown.')
    // Ending a turn must still clear its marker while a watcher checks idle.
    // Only admissions need the long lease. All hook writes share this short lock.
    withFileLock(path, () => {
      const prior = turnRecord(path)
      const same = prior && prior.pid === daemonPid && prior.sessionId === payload.session_id
      if ((!prompt && !same) || ownedByPinnedSession(dir, prior, payload.session_id, daemonPid)) return
      const active = new Set(same ? prior.active : [])
      const turn = typeof payload.prompt_id === 'string' && payload.prompt_id.trim() ? payload.prompt_id : 'unknown'
      if (prompt) active.add(turn)
      else if (payload.hook_event_name === 'SessionEnd') active.clear()
      // An uncorrelated Stop cannot prove which of several prompts finished.
      else if (turn !== 'unknown') active.delete(turn)
      const epoch = prompt ? randomUUID() : prior.epoch
      privateWrite(path, JSON.stringify({ sessionId: payload.session_id, pid: daemonPid, at: Date.now(), epoch, active: [...active] }))
    }, { waitMs: 500 })
  } finally { if (prompt) releaseLaneLock(lock) }
}

export async function withClaudePause({ dir, sessionId, generation, swapId, epoch, idle, waitFor, stop }) {
  const lock = file(dir, 'admission.lock')
  if (!takeAdmission(lock)) throw Error('The agent is admitting a turn.')
  const request = file(dir, 'pause.json'), stopping = file(dir, 'stopping.json'), nonce = randomUUID()
  try {
    // The connector reads this record before it answers a pause.
    if (beforeRestart(stopping)) unlinkSync(stopping)
    privateWrite(request, JSON.stringify({ nonce, swapId, sessionId, generation, epoch, watcherPid: process.pid }))
    const acknowledged = () => {
      if (jsonFile(lock)?.pid !== process.pid || jsonFile(request)?.nonce !== nonce) throw Error('The pause lease was released.')
      const ack = jsonFile(file(dir, 'pause-ack.json'))
      if (ack?.nonce !== nonce || ack.bootId !== generation.bootId) return false
      if (ack.released) throw Error('The pause lease was released.')
      if (!ack.idle || ack.epoch !== epoch) throw Error('The agent is busy.')
      return true
    }
    await waitFor(acknowledged)
    const assertHeld = () => {
      if (!acknowledged()) throw Error('The pause lease was released.')
    }
    if (!await idle()) throw Error('The agent has background work.')
    assertHeld()
    const dispatch = claudePid => {
      assertHeld()
      if (!Number.isSafeInteger(claudePid) || claudePid <= 1) throw Error('The Claude process could not be identified.')
      privateWrite(stopping, JSON.stringify({ nonce, swapId, sessionId, generation, claudePid }))
      try { assertHeld() } catch (error) { unlinkSync(stopping); throw error }
    }
    await stop(dispatch)
    // stop resolves only after the named processes exit. On a lost reply or a
    // watcher crash, the private record keeps their prompts and deliveries held.
    if (jsonFile(stopping)?.nonce === nonce) unlinkSync(stopping)
  } finally {
    try { if (jsonFile(request)?.nonce === nonce) unlinkSync(request) }
    finally { releaseLaneLock(lock) }
  }
}

const BOOT_MS = 2 * 60_000
const RECORD_RETRY_MS = 10_000

// Only a prompt writes the turn record, so an agent that is idle since its restart had none and could not be moved.
// Its connector writes an empty one, but only when no turn can be running: the last record since claude started says
// they all ended, or there is none since then and this connector started together with claude. Every prompt hook
// writes under the same lock, so one that starts now is never written over. True once a record names this connector.
function recordIdle({ dir, generation, bootAt, sessionId, startedAt }) {
  const path = file(dir, 'turn.json')
  if (turnRecord(path)?.pid === generation.pid) return true
  const claudeAt = startedAt()
  if (!Number.isFinite(claudeAt)) return false
  return withFileLock(path, () => {
    const prior = turnRecord(path)
    if (prior?.pid === generation.pid) return true
    if (prior?.at >= claudeAt ? prior.active.length > 0 : bootAt - claudeAt > BOOT_MS) return false
    privateWrite(path, JSON.stringify({ sessionId, pid: generation.pid, at: Date.now(), epoch: randomUUID(), active: [] }))
    return true
  }, { waitMs: 0 })
}

// Only the live pairing holder acknowledges. Its delivery drain and the CLI's
// admission lock stay held until the service exits or the watcher releases them.
export function serveClaudePause({ dir, generation, bootAt, session, active, busy, drain, alive, startedAt = /** @returns {number | null} */ () => null }) {
  let holding = null, recorded = false, lookAt = 0
  return () => {
    try {
      if (!recorded && Date.now() >= lookAt && active() && !busy() && session()) {
        lookAt = Date.now() + RECORD_RETRY_MS
        try { recorded = recordIdle({ dir, generation, bootAt, sessionId: session(), startedAt }) } catch { /* Tried again. */ }
      }
      const stopping = jsonFile(file(dir, 'stopping.json'))
      if (stopping?.generation?.bootId === generation.bootId && stopping.generation.pid === generation.pid) {
        if (holding !== stopping.nonce) { drain(true); holding = stopping.nonce }
        return
      }
      const request = jsonFile(file(dir, 'pause.json'))
      const lock = request && jsonFile(file(dir, 'admission.lock'))
      const match = request && uuid(request.nonce) && uuid(request.swapId) && active() &&
        request.generation?.bootId === generation.bootId && request.generation?.pid === generation.pid &&
        request.sessionId === session() && lock?.pid === request.watcherPid && alive(request.watcherPid)
      if (holding && (!match || holding !== request.nonce || busy())) {
        const path = file(dir, 'pause-ack.json'), ack = jsonFile(path)
        if (ack?.nonce === holding && ack.bootId === generation.bootId) privateWrite(path, JSON.stringify({ ...ack, idle: false, released: true }))
        drain(false)
        holding = null
      }
      const ackPath = file(dir, 'pause-ack.json')
      // A busy or withdrawn acknowledgement stays final for this request.
      if (!match || holding || jsonFile(ackPath)?.nonce === request.nonce) return
      const turn = jsonFile(file(dir, 'turn.json'))
      const idle = turn?.pid === generation.pid && turn.at >= bootAt && turn.sessionId === request.sessionId &&
        uuid(turn.epoch) && turn.epoch === request.epoch && Array.isArray(turn.active) && turn.active.length === 0 && !busy()
      if (idle) { drain(true); holding = request.nonce }
      privateWrite(ackPath, JSON.stringify({ nonce: request.nonce, bootId: generation.bootId, epoch: turn?.epoch, idle }))
    } catch { /* Missing acknowledgement leaves the agent running. */ }
  }
}
