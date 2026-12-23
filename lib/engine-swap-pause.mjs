// The synchronous prompt hook and the Helper contend for the same admission
// lock. Only the Helper keeps it through the service manager's stop.
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { unlinkSync } from 'node:fs'
import { acquireLaneLock, defaultPidAlive, releaseLaneLock, withFileLock } from './lane-registry.mjs'
import { jsonFile, privateWrite, uuid, validGeneration } from './engine-swap-files.mjs'

const file = (dir, kind) => join(dir, 'engine-swap-' + kind)
// Once service control is dispatched it may still stop the CLI after a timeout
// or watcher exit. Both the daemon and its CLI must be gone before admission reopens.
export function claudeStopPending(dir, alive = defaultPidAlive) {
  const record = jsonFile(file(dir, 'stopping.json'))
  if (!record) return false
  if (!validGeneration(record.generation) || !Number.isSafeInteger(record.claudePid) || record.claudePid <= 1)
    throw Error('The service shutdown record cannot be verified.')
  return alive(record.generation.pid) || alive(record.claudePid)
}

export function hookSwapBoundary(payload, daemonPid, home = homedir(), id = process.env.HOAI_SUPERVISED_ASSISTANT_ID) {
  if (!['UserPromptSubmit', 'Stop', 'SessionEnd'].includes(payload.hook_event_name) || payload.agent_id ||
      !uuid(payload.session_id) || !/^[1-9]\d*$/.test(id ?? '')) return
  // The supervisor pin follows this CLI across directory and session changes.
  const dir = join(home, '.bgos-agent', id)
  const lock = file(dir, 'admission.lock')
  const prompt = payload.hook_event_name === 'UserPromptSubmit'
  if (prompt && !acquireLaneLock(lock, { isAlive: defaultPidAlive }).acquired)
    throw Error('The engine is pausing before accepting another turn.')
  const path = file(dir, 'turn.json')
  try {
    if (prompt && claudeStopPending(dir)) throw Error('The agent is awaiting service shutdown.')
    // Ending a turn must still clear its marker while a watcher checks idle.
    // Only admissions need the long lease. All hook writes share this short lock.
    withFileLock(path, () => {
      const prior = jsonFile(path)
      const same = prior && prior.pid === daemonPid && prior.sessionId === payload.session_id
      if (!prompt && !same) return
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
  if (!acquireLaneLock(lock, { isAlive: defaultPidAlive }).acquired) throw Error('The agent is admitting a turn.')
  const request = file(dir, 'pause.json'), nonce = randomUUID()
  try {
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
    const stopping = file(dir, 'stopping.json')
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

// Only the live pairing holder acknowledges. Its delivery drain and the CLI's
// admission lock stay held until the service exits or the watcher releases them.
// The Helper stops this process on the answer, so `facts` (what it leaves for
// the other engine) is written first. Failing to write them stops nothing.
/**
 * @param {{ dir: string, generation: { pid: number, bootId: string }, bootAt: number, session: () => string | null,
 *   active: () => boolean, busy: () => boolean, drain: (on: boolean) => void, alive?: (pid: number) => boolean,
 *   facts?: (() => Promise<void>) | null }} opts
 */
export function serveClaudePause({ dir, generation, bootAt, session, active, busy, drain, alive, facts = null }) {
  let holding = null, answering = null
  function release() {
    const path = file(dir, 'pause-ack.json'), ack = jsonFile(path)
    if (ack?.nonce === holding && ack.bootId === generation.bootId) privateWrite(path, JSON.stringify({ ...ack, idle: false, released: true }))
    drain(false)
    holding = answering = null
  }
  return () => {
    try {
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
      if (holding && (!match || holding !== request.nonce || busy())) release()
      const ackPath = file(dir, 'pause-ack.json')
      // A busy or withdrawn acknowledgement stays final for this request.
      if (!match || holding || jsonFile(ackPath)?.nonce === request.nonce) return
      const turn = jsonFile(file(dir, 'turn.json'))
      const idle = turn?.pid === generation.pid && turn.at >= bootAt && turn.sessionId === request.sessionId &&
        uuid(turn.epoch) && turn.epoch === request.epoch && Array.isArray(turn.active) && turn.active.length === 0 && !busy()
      const answer = () => privateWrite(ackPath, JSON.stringify({ nonce: request.nonce, bootId: generation.bootId, epoch: turn?.epoch, idle }))
      if (!idle) return answer()
      drain(true)
      holding = request.nonce
      if (!facts) return answer()
      const mine = answering = {}
      void facts().catch(() => {}).then(() => {
        // A look above, or work that came in meanwhile, takes the pause back.
        if (answering !== mine) return
        if (busy()) release()
        else answer()
      }).catch(() => {})
    } catch { /* Missing acknowledgement leaves the agent running. */ }
  }
}
