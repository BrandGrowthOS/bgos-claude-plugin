import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { jsonFile, privateWrite, uuid, validGeneration } from './engine-swap-files.mjs'

const digest = text => createHash('sha256').update(text.trim()).digest('hex')

// The Helper owns the immutable dispatch marker. The connector owns its
// process launch record, including when its service manager restarts it.
export function captureEngineSwapLaunch(dir, engine, id, generation) {
  if (!dir || !validGeneration(generation)) return null
  const path = join(dir, 'engine-swap-pending.json')
  let marker
  try { marker = jsonFile(path) } catch { return null }
  if (marker?.engine !== engine || marker.assistantId !== Number(id) ||
      !uuid(marker.swapId) || !uuid(marker.sessionId) || !uuid(marker.launchId)) return null
  const launch = { ...marker, dispatchId: marker.launchId, launchId: generation.bootId, generation }
  const launchPath = join(dir, 'engine-swap-launch.json')
  const verifyDispatch = () => {
    if (!isDeepStrictEqual(marker, jsonFile(path))) throw Error('The engine launch was superseded.')
  }
  privateWrite(launchPath, JSON.stringify(launch), 0o600, verifyDispatch, false, true)
  return {
    launch,
    verifyCurrent() {
      verifyDispatch()
      if (!isDeepStrictEqual(launch, jsonFile(launchPath))) throw Error('A newer engine owns this dispatch.')
    },
  }
}

// Only a successful Stop for the delivered prompt can produce a receipt.
export function claudeSwapAnswer(dir, id, generation, bootAt = Date.now()) {
  const capture = captureEngineSwapLaunch(dir, 'claude-code', id, generation)
  if (!capture) return null
  const { launch, verifyCurrent } = capture
  let delivered = null
  return {
    dispatchId: launch.dispatchId,
    launchId: launch.launchId,
    current() {
      try {
        const turn = jsonFile(join(dir, 'engine-swap-turn.json'))
        if (turn?.sessionId === launch.sessionId && turn.pid === generation.pid && turn.at >= bootAt &&
            turn.active?.length === 1 && turn.active[0] !== 'unknown') return turn.active[0]
      } catch { /* An unbound prompt cannot acknowledge this swap. */ }
      return null
    },
    delivered(turnId, text) {
      if (turnId && typeof text === 'string' && text.trim()) delivered = { turnId, hash: digest(text) }
    },
    hook(payload, at) {
      if (!delivered || !(at >= bootAt) || payload.agent_id || payload.session_id !== launch.sessionId ||
          payload.prompt_id !== delivered.turnId || payload.hook_event_name !== 'Stop') return
      const answer = delivered
      delivered = null
      if (payload.error || payload.is_interrupt || payload.stop_hook_active ||
          typeof payload.last_assistant_message !== 'string' || digest(payload.last_assistant_message) !== answer.hash) return
      try {
        privateWrite(join(dir, 'engine-swap-answer.json'), JSON.stringify({ ...launch, turnId: answer.turnId, completed: true }),
          0o600, verifyCurrent)
      } catch { /* A receipt must never fail the completed turn. */ }
    },
  }
}
