import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { jsonFile, privateWrite, uuid, validGeneration } from './engine-swap-files.mjs'

const digest = text => createHash('sha256').update(text.trim()).digest('hex')

// The target captures its launch marker once, before admitting messages. The
// reply handler keeps the answering prompt across the network await. Only an
// admitted successful Stop for that prompt can turn a delivery into a receipt.
export function claudeSwapAnswer(dir, id, generation, bootAt = Date.now()) {
  if (!dir || !validGeneration(generation)) return null
  const path = join(dir, 'engine-swap-pending.json')
  let marker
  try { marker = jsonFile(path) } catch { return null }
  if (marker?.engine !== 'claude-code' || marker.assistantId !== Number(id) ||
      !uuid(marker.swapId) || !uuid(marker.sessionId) || !uuid(marker.launchId)) return null
  let delivered = null
  return {
    launchId: marker.launchId,
    current() {
      try {
        const turn = jsonFile(join(dir, 'engine-swap-turn.json'))
        if (turn?.sessionId === marker.sessionId && turn.pid === generation.pid && turn.at >= bootAt &&
            turn.active?.length === 1 && turn.active[0] !== 'unknown') return turn.active[0]
      } catch { /* An unbound prompt cannot acknowledge this swap. */ }
      return null
    },
    delivered(turnId, text) {
      if (turnId && typeof text === 'string' && text.trim()) delivered = { turnId, hash: digest(text) }
    },
    hook(payload, at) {
      if (!delivered || !(at >= bootAt) || payload.agent_id || payload.session_id !== marker.sessionId ||
          payload.prompt_id !== delivered.turnId || payload.hook_event_name !== 'Stop') return
      const answer = delivered
      delivered = null
      if (payload.error || payload.is_interrupt || payload.stop_hook_active ||
          typeof payload.last_assistant_message !== 'string' || digest(payload.last_assistant_message) !== answer.hash) return
      try {
        if (isDeepStrictEqual(marker, jsonFile(path))) privateWrite(join(dir, 'engine-swap-answer.json'),
          JSON.stringify({ ...marker, generation, turnId: answer.turnId, completed: true }))
      } catch { /* A receipt must never fail the completed turn. */ }
    },
  }
}
