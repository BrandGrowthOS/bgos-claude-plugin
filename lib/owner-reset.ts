import { freshPinnedSessionId, SESSION_ID_FILE_NAME } from '../bin/hoai-core.mjs'
import { sessionPinPath } from './session-pin.ts'
import { agentStateDir, parseSupervisorFile, restartMarkerPath, supervisorFilePath } from './update-readiness.ts'

type Read = (path: string) => string | null

// The numeric .last-reset claim covers refusals and legacy terminal resets.
// Only a launcher handoff establishes a history cutoff, and it applies
// exclusively to the main chat where the owner asked for it.
const CLAIM_SUFFIX = '.last-reset'
const CHAT_ID = /^[1-9]\d*$/

/** Load once per lock acquisition, even if the inbox is unavailable or the
 * first replay arrives for a chat absent from discovery. */
export function ownerResetFloors(home: string, assistantId: string | number, list: (dir: string) => string[], read: Read): Map<string, number> {
  const floors = new Map<string, number>()
  const dir = agentStateDir(home, assistantId)
  const pin = sessionPinPath(home, assistantId)
  if (!dir || !pin) return floors
  const prefix = SESSION_ID_FILE_NAME + CLAIM_SUFFIX + '.'
  for (const name of list(dir)) {
    if (!name.startsWith(prefix)) continue
    const chatId = name.slice(prefix.length)
    if (!CHAT_ID.test(chatId)) continue
    const id = Number(read(pin + CLAIM_SUFFIX + '.' + chatId))
    if (Number.isSafeInteger(id) && id > 0) floors.set(chatId, id)
  }
  return floors
}

/** The caller has checked the sender and the owner's main chat. An old
 * command must never interrupt a later conversation. In particular the
 * launcher may stop this daemon before its poll or stream cursor flushes. */
export function requestOwnerReset(input: {
  home: string
  assistantId: string | number
  chatId: string
  messageId: number
  sentDate: unknown
  now: number
  alive(pid: number): boolean
  read: Read
  write(path: string, body: string): boolean
  remove(path: string): void
}): 'stale' | 'duplicate' | 'failed' | 'no_launcher' | 'upgrade_launcher' | 'restarting' {
  const { home, assistantId, chatId, messageId, sentDate, now, read, write } = input
  const sent = typeof sentDate === 'number' ? sentDate : typeof sentDate === 'string' ? Date.parse(sentDate) : NaN
  if (!Number.isFinite(sent) || Math.abs(now - sent) > 120_000) return 'stale'
  const pin = sessionPinPath(home, assistantId)
  const supervisor = supervisorFilePath(home, assistantId)
  const marker = restartMarkerPath(home, assistantId)
  if (!pin || !supervisor || !marker || !CHAT_ID.test(chatId) || !Number.isSafeInteger(messageId) || messageId <= 0) return 'failed'
  const claim = pin + CLAIM_SUFFIX
  const boundary = claim + '.' + chatId
  const previousBoundary = read(boundary)
  const last = Math.max(Number(read(claim)), Number(previousBoundary))
  if (!Number.isSafeInteger(last)) return 'failed'
  if (messageId <= last) return 'duplicate'

  const launcher = parseSupervisorFile(read(supervisor))
  const canRelaunch = launcher !== null && launcher.capabilities.includes('relaunch') && input.alive(launcher.pid)
  // A launcher can outlive a plugin upgrade. Older ones spend the update
  // budget on /new and can silently drop the marker after three restarts.
  if (!canRelaunch || !launcher.capabilities.includes('owner_reset')) {
    // A restart to load a capable launcher can replay this very command
    // before the chat cursor flushes. Consume it without retiring history.
    if (!write(claim, String(messageId))) return 'failed'
    return canRelaunch ? 'upgrade_launcher' : 'no_launcher'
  }

  const previous = read(pin)
  const fresh = freshPinnedSessionId({ path: pin, writeFile: write })
  if (!fresh) return 'failed'
  // Publish the marker last. Its reader can end this process immediately.
  const recorded = write(boundary, String(messageId))
  if (recorded && write(marker, JSON.stringify({ reason: 'owner_reset', requestedAt: new Date(now).toISOString() }))) {
    return 'restarting'
  }
  if (recorded && read(boundary) === String(messageId)) {
    if (previousBoundary === null) input.remove(boundary)
    else write(boundary, previousBoundary)
  }
  if (read(pin) === fresh) {
    if (previous === null) input.remove(pin)
    else write(pin, previous)
  }
  return 'failed'
}
