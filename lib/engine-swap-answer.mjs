import { join } from 'node:path'
import { jsonFile, privateWrite, uuid } from './engine-swap-files.mjs'

// Capture the pending swap at boot. A daemon that was already running when
// the marker appeared, or one answering after Undo, cannot acknowledge it.
export function claudeSwapAnswer(dir, id) {
  if (!dir) return () => {}
  const path = join(dir, 'engine-swap-pending.json')
  let marker
  try { marker = jsonFile(path) } catch { /* An unreadable marker cannot attest a reply. */ }
  if (marker?.engine !== 'claude-code' || marker.assistantId !== Number(id) || !uuid(marker.swapId) || !uuid(marker.sessionId)) return () => {}
  let recorded = false
  return sessionId => {
    if (recorded || sessionId !== marker.sessionId) return
    try {
      if (jsonFile(path)?.swapId !== marker.swapId) return
      const { assistantId, engine, swapId } = marker
      privateWrite(join(dir, 'engine-swap-answer.json'), JSON.stringify({ assistantId, engine, swapId }))
      recorded = true
    } catch { /* A receipt must never fail the delivered reply. */ }
  }
}
