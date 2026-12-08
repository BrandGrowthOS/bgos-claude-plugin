/**
 * The owner changed this agent's brain in the app ("Runs on" in the agent's
 * settings). The server tells THIS agent's daemon on its own pairing room
 * with `claude_code_brain_changed` (ids and a version only, never a key), and
 * the daemon restarts its own claude through the same restart authority a
 * plugin update uses. The launcher then reads the new brain before the start
 * and, the brain being new, starts a fresh session in the same chat
 * (lib/claude-code-brain.mjs).
 *
 * Pure: the decision and the one effect to run are separate, so the test
 * reads every branch with no process touched.
 */

import { parseSupervisorFile, type RestartAuthority } from './update-readiness.js'

/**
 * The restart marker of a live marker-watching launcher of this agent, the
 * same test as the launcher tier of resolveSupervision: its supervisor.json
 * declares `relaunch` and its pid is alive. Null otherwise.
 */
export function liveLauncherMarker(
  supervisorRaw: string | null,
  alive: (pid: number) => boolean,
  markerPath: string | null,
): string | null {
  if (!markerPath) return null
  const supervisor = parseSupervisorFile(supervisorRaw)
  if (!supervisor || !supervisor.capabilities.includes('relaunch')) return null
  return alive(supervisor.pid) ? markerPath : null
}

export interface BrainChangedFrame {
  assistantId?: unknown
  version?: unknown
}

export type BrainRestartStep =
  | { kind: 'ignore'; why: 'other-agent' | 'malformed' | 'stale' }
  | { kind: 'marker'; markerPath: string }
  | { kind: 'command'; file: string; args: string[] }
  | { kind: 'signal'; pid: number }
  | { kind: 'by-hand' }

/**
 * What holds this daemon, asked only when the authority is a service.
 * `serviceOwnsUs` is the 2026-09-11 ownership rule (the job's main pid is in
 * this process's ancestry); `liveLauncherMarker` is the restart marker of a
 * live marker-watching launcher of this agent (its supervisor.json declares
 * `relaunch` and its pid is alive), or null.
 */
export interface BrainRestartHolder {
  serviceOwnsUs: () => boolean
  liveLauncherMarker: string | null
}

/**
 * What to do for one frame. Another agent's frame is ignored (a pairing can
 * hold several agents); a version not above the last one acted on is a
 * repeat; `staged` means nothing here can restart claude, so the change
 * waits for the next start.
 *
 * A service is the restart only when it really holds this daemon. A service
 * can be installed beside a launcher the person started by hand (the
 * watcher's keep alive): it then waits on that launcher's claude, so kicking
 * it restarts nothing and the new brain would never start (found live on the
 * providerbuild1 rig). The live launcher's marker is the restart then.
 */
export function brainRestartStep(
  frame: BrainChangedFrame | null | undefined,
  ownAssistantId: string | number,
  lastVersion: number,
  authority: RestartAuthority,
  holder: BrainRestartHolder = { serviceOwnsUs: () => true, liveLauncherMarker: null },
): BrainRestartStep {
  const id = Number(frame?.assistantId)
  const version = Number(frame?.version)
  if (!Number.isSafeInteger(id) || !Number.isSafeInteger(version)) return { kind: 'ignore', why: 'malformed' }
  if (id !== Number(ownAssistantId)) return { kind: 'ignore', why: 'other-agent' }
  if (version <= lastVersion) return { kind: 'ignore', why: 'stale' }
  if (authority.kind === 'launcher') return { kind: 'marker', markerPath: authority.markerPath }
  if (authority.kind === 'service') {
    if (holder.serviceOwnsUs()) return { kind: 'command', file: authority.command.file, args: authority.command.args }
    return holder.liveLauncherMarker ? { kind: 'marker', markerPath: holder.liveLauncherMarker } : { kind: 'by-hand' }
  }
  if (authority.kind === 'keepalive') return { kind: 'signal', pid: authority.sessionPid }
  return { kind: 'by-hand' }
}

/**
 * The note of the last catch up this daemon acted on, beside the agent's
 * other state (`~/.bgos-agent/<id>/brain-catchup.json`): ids and a version.
 */
export const BRAIN_CATCHUP_FILE_NAME = 'brain-catchup.json'

export type BrainCatchUp =
  | { kind: 'restart'; frame: { assistantId: number; version: number } }
  | { kind: 'none'; why: 'malformed' | 'never-applied' | 'current' | 'already-tried' }

function wholeFromZero(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function parsedObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw)
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/**
 * Review rvprovider1 S2: a brain saved while this agent's computer was away.
 * `claude_code_brain_changed` is sent once, at save; a daemon that was not
 * connected never hears it. So on each start and reconnect the daemon reads
 * the saved version (GET integrations/claude-code-brain/version, no key) and
 * this decides, purely:
 *
 * - `answer` is the server's `{assistantId, version}`; anything else, or
 *   another agent's, restarts nothing.
 * - `appliedRaw` is the launcher's brain-applied.json. Without a recorded
 *   version (none yet, or an older launcher) nothing is compared: the next
 *   start reads the brain afresh anyway.
 * - A saved version above the applied one becomes the same frame a live
 *   change sends, for brainRestartStep to act on through the same authority.
 * - `caughtUpRaw` is this file's note of the last version tried. One try per
 *   version: a launcher that cannot read its brain (and so does not record
 *   the new version) is not restarted on every connect.
 */
export function brainCatchUpFrame(
  answer: unknown,
  appliedRaw: string | null,
  caughtUpRaw: string | null,
  ownAssistantId: string | number,
): BrainCatchUp {
  const own = Number(ownAssistantId)
  const asked = answer && typeof answer === 'object' ? (answer as Record<string, unknown>) : null
  const version = wholeFromZero(asked?.version)
  if (!asked || version === null || Number(asked.assistantId) !== own || !Number.isSafeInteger(own)) {
    return { kind: 'none', why: 'malformed' }
  }
  const applied = parsedObject(appliedRaw)
  const appliedVersion = typeof applied?.fingerprint === 'string' ? wholeFromZero(applied.version) : null
  if (appliedVersion === null) return { kind: 'none', why: 'never-applied' }
  if (version <= appliedVersion) return { kind: 'none', why: 'current' }
  const tried = parsedObject(caughtUpRaw)
  const triedVersion = Number(tried?.assistantId) === own ? wholeFromZero(tried?.version) : null
  if (triedVersion !== null && version <= triedVersion) return { kind: 'none', why: 'already-tried' }
  return { kind: 'restart', frame: { assistantId: own, version } }
}

/** The catch up note for one frame acted on. */
export function brainCatchUpNote(frame: { assistantId: number; version: number }, at: string): string {
  return `${JSON.stringify({ assistantId: frame.assistantId, version: frame.version, at })}\n`
}
