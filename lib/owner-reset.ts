import { freshPinnedSessionId } from '../bin/hoai-core.mjs'
import { liveLauncherMarker } from './claude-code-brain-restart.ts'
import { sessionPinPath } from './session-pin.ts'
import { restartMarkerPath, supervisorFilePath } from './update-readiness.ts'

/** The caller has checked the sender and the owner's main chat. An old
 * command must never interrupt a later conversation. In particular the
 * launcher may stop this daemon before its poll or stream cursor flushes.
 * Claim the id on disk before either restarting or typing into a pane. */
export function requestOwnerReset(input: {
  home: string
  assistantId: string | number
  messageId: number
  sentDate: unknown
  now: number
  alive(pid: number): boolean
  read(path: string): string | null
  write(path: string, body: string): boolean
  remove(path: string): void
}): 'stale' | 'duplicate' | 'failed' | 'no_launcher' | 'restarting' {
  const { home, assistantId, messageId, sentDate, now, read, write } = input
  const sent = typeof sentDate === 'number' ? sentDate : typeof sentDate === 'string' ? Date.parse(sentDate) : NaN
  if (!Number.isFinite(sent) || Math.abs(now - sent) > 120_000) return 'stale'
  const pin = sessionPinPath(home, assistantId)
  const supervisor = supervisorFilePath(home, assistantId)
  if (!pin || !supervisor || !Number.isSafeInteger(messageId) || messageId <= 0) return 'failed'
  const claim = pin + '.last-reset'
  const last = Number(read(claim) ?? 0)
  if (!Number.isSafeInteger(last)) return 'failed'
  if (messageId <= last) return 'duplicate'
  if (!write(claim, String(messageId))) return 'failed'

  const marker = liveLauncherMarker(read(supervisor), input.alive, restartMarkerPath(home, assistantId))
  if (!marker) return 'no_launcher'
  // Even a launcher started before this plugin update rereads the pin
  // after Claude exits. Preserve the old transcript for session history.
  const previous = read(pin)
  const fresh = freshPinnedSessionId({ path: pin, writeFile: write })
  if (!fresh) return 'failed'
  if (write(marker, JSON.stringify({ reason: 'owner_reset', requestedAt: new Date(now).toISOString() }))) {
    return 'restarting'
  }
  if (read(pin) === fresh) {
    if (previous === null) input.remove(pin)
    else write(pin, previous)
  }
  return 'failed'
}
