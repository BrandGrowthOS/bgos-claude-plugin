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
