/**
 * PERSON LANES, the OWNER's daemon side (shared agents Phase 3, P3; design
 * 4.2 steps 1 and 2, 5.2 "When lanes are on for an agent").
 *
 * The owner's daemon (server.ts) is the one socket that stands in
 * `pairing:<id>`, so it is the one that hears `lane_wake`. It does very
 * little with it, all of it here, so server.ts carries only the wiring:
 *
 *   - `lanes_state` tells it which of the pairing's agents run lanes. Until
 *     the server says lanes are on for THIS agent, a wake is ignored and the
 *     owner's chat path is exactly today's.
 *   - `lane_wake` (for this agent only, for a safe person id) leaves the
 *     single use ticket in that lane's state folder (0600) and starts the
 *     lane's supervisor, detached, unless one is already running; the running
 *     lane daemon picks the fresh ticket up when it needs a session.
 *   - `lane_revoked` asks that lane's supervisor to stop.
 *   - The supervisors and lane daemons leave events in each lane folder; the
 *     owner's daemon reports `lane_busy`, `lane_stopped` and `lane_failed`
 *     to the backend with its pairing credential, and posts a notice's FIXED
 *     sentence (lib/lane-core.mjs LANE_NOTICES) in the person's chat: nothing
 *     a lane writes can choose the words, only which of the agent's chats.
 *
 * The owner's own deliveries are guarded by ownerLaneVerdict
 * (lib/lane-core.mjs): a delivery stamped for a person never runs here.
 *
 * No em or en dashes in this file.
 */
import * as nodeFs from 'node:fs'
import { join } from 'node:path'

import {
  isSafeAssistantId,
  isSafeLaneUserId,
  lanePaths,
  LANE_ENV_KEEP,
  LANE_SUPERVISOR_VERSION,
  LANE_ENV_KEEP_WIN32,
  LANE_LOGIN_ENV,
  LANE_LOGIN_CONFIG_ENV,
  laneNoticeSentence,
  laneEventLine,
  parseLaneEventLine,
  peopleDirOf,
  LANE_KEY_RE,
  laneFolderOwner,
} from './lane-core.mjs'
import { openLaneFoldersCarried } from './lane-carry.mjs'

/**
 * The lane folders in an agent's `people/` folder, with whose each is. A folder named by a key belongs to the person its
 * identity record names, checked against the name; a folder named by an id
 * itself is a lane of an earlier version (`legacy`), still run by an old
 * supervisor until it is stopped and its lane reopened under its key.
 */
export function laneFoldersIn(peopleDir: string, fs: typeof nodeFs): Array<{ userId: string; laneDir: string; legacy: boolean }> {
  let names: string[]
  try { names = fs.readdirSync(peopleDir).map(String) } catch { return [] }
  const out: Array<{ userId: string; laneDir: string; legacy: boolean }> = []
  for (const name of names) {
    if (LANE_KEY_RE.test(name)) {
      const userId = laneFolderOwner({ peopleDir, name, fs })
      if (userId) out.push({ userId, laneDir: join(peopleDir, name), legacy: false })
    } else if (isSafeLaneUserId(name)) {
      out.push({ userId: name, laneDir: join(peopleDir, name), legacy: true })
    }
  }
  return out
}
import { liveLaneSupervisor } from './lane-registry.mjs'
import { stripProviderBridge } from './claude-code-brain.mjs'
import { readRefusalReceipts } from './lane-notices.mjs'
import { queueAccessChange } from './person-access.mjs'
import { shareEndedReason } from './person-browser-profile.mjs'

/** A lane wake as the backend sends it (BGOS LaneWakeFrame). */
export interface LaneWake {
  userId: string
  laneTicket: string
  ticketExpiresAt: string | null
  reason: string
}

/**
 * Read a `lane_wake` frame for THIS agent. Anything addressed to another agent
 * on the pairing, an unsafe person id or a missing ticket is not ours.
 */
export function readLaneWake(frame: unknown, assistantId: string): { ok: true; wake: LaneWake } | { ok: false; why: string } {
  if (!frame || typeof frame !== 'object') return { ok: false, why: 'unreadable' }
  const f = frame as Record<string, unknown>
  if (String(f.assistantId) !== String(assistantId)) return { ok: false, why: 'other_agent' }
  if (!isSafeLaneUserId(f.actorUserId)) return { ok: false, why: 'unsafe_person' }
  if (typeof f.laneTicket !== 'string' || f.laneTicket.length === 0 || f.laneTicket.length > 200) return { ok: false, why: 'no_ticket' }
  return {
    ok: true,
    wake: {
      userId: f.actorUserId as string,
      laneTicket: f.laneTicket,
      ticketExpiresAt: typeof f.ticketExpiresAt === 'string' ? f.ticketExpiresAt : null,
      reason: typeof f.reason === 'string' ? f.reason : 'delivery',
    },
  }
}

/**
 * Which agents of the pairing run lanes, from `lanes_state` (or
 * `GET lanes/state`). Null when the frame says nothing about this agent.
 */
export function lanesOnFor(frame: unknown, assistantId: string): boolean | null {
  const body = frame as { assistants?: unknown; enabled?: unknown } | null
  if (!Array.isArray(body?.assistants) || (body.enabled !== undefined && typeof body.enabled !== 'boolean')) return null
  const states = new Map<string, boolean>()
  for (const row of body.assistants) {
    if (!row || !['string', 'number'].includes(typeof row.assistantId) || !isSafeAssistantId(row.assistantId) ||
        typeof row.lanesOn !== 'boolean' || states.has(String(row.assistantId)) || (body.enabled === false && row.lanesOn)) return null
    states.set(String(row.assistantId), row.lanesOn)
  }
  return states.get(assistantId) ?? null
}

export interface LaneOwnerDeps {
  assistantId: string
  home: string
  stateRoot?: string
  platform?: string
  fs?: typeof nodeFs
  /** The agent's owner: never treated as a person whose share ended. */
  ownerUserId?: string
  /**
   * The owner's CLAUDE_CONFIG_DIR as this daemon has it, unset when unset: the
   * value a supervisor it starts gets (supervisorEnv), so a lane folder the
   * sweep moves carries its transcripts in the same config trees.
   */
  ownerConfigDir?: string
  /** Start `hoai-lane run --assistant <id> --lane <userId>`, detached. */
  startSupervisor: (userId: string) => void
  isSupervised?: (lockPath: string) => number | null
  log: (line: string) => void
}

function writePrivate(fs: typeof nodeFs, path: string, body: string): void {
  const tmp = `${path}.${process.pid}.tmp`
  fs.writeFileSync(tmp, body, { mode: 0o600 })
  fs.renameSync(tmp, path)
  try { fs.chmodSync(path, 0o600) } catch { /* best effort */ }
}

/**
 * Handle one `lane_wake`. Returns what happened, for the log and the tests.
 */
export function handleLaneWake(
  frame: unknown,
  lanesOn: boolean,
  deps: LaneOwnerDeps,
): 'ignored' | 'lanes_off' | 'running' | 'started' | 'failed' {
  const read = readLaneWake(frame, deps.assistantId)
  if (!read.ok) {
    if (read.why !== 'other_agent') deps.log(`lane_wake ignored: ${read.why}`)
    return 'ignored'
  }
  if (!lanesOn) {
    deps.log('lane_wake ignored: the server has not said lanes are on for this agent')
    return 'lanes_off'
  }
  const fs = deps.fs ?? nodeFs
  const { wake } = read
  try {
    const paths = lanePaths({ home: deps.home, assistantId: deps.assistantId, userId: wake.userId, stateRoot: deps.stateRoot, platform: deps.platform })
    fs.mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 })
    // A fresh wake means the backend admits the person again (a re-share):
    // the revoke marker a past revoke left goes.
    try { fs.unlinkSync(paths.revokedPath) } catch { /* none */ }
    writePrivate(fs, paths.ticketPath, `${JSON.stringify({ laneTicket: wake.laneTicket, ticketExpiresAt: wake.ticketExpiresAt, reason: wake.reason, at: new Date().toISOString() })}\n`)
    const live = (deps.isSupervised ?? ((p) => liveLaneSupervisor(p)))(paths.launcherLockPath)
    if (live !== null) {
      deps.log(`lane_wake for ${wake.userId} (${wake.reason}): supervisor ${live} already running; ticket left for it`)
      return 'running'
    }
    deps.startSupervisor(wake.userId)
    deps.log(`lane_wake for ${wake.userId} (${wake.reason}): supervisor started`)
    return 'started'
  } catch (err) {
    deps.log(`lane_wake for ${wake.userId} failed: ${err instanceof Error ? err.message : String(err)}`)
    return 'failed'
  }
}

/**
 * Handle one `lane_revoked` for this agent: ask that lane to stop. When the
 * SHARE ended (share_revoked, view_removed, agent_transferred) the
 * person's browser profile on this computer is deleted too, and the reason is
 * kept in the revoke marker, where the browser host reads it to close a
 * browser still open for them (lib/person-browser-profile.mjs).
 */
export function handleLaneRevoked(frame: unknown, deps: Omit<LaneOwnerDeps, 'startSupervisor'>): boolean {
  const f = (frame ?? {}) as Record<string, unknown>
  if (String(f.assistantId) !== String(deps.assistantId) || !isSafeLaneUserId(f.actorUserId)) return false
  const fs = deps.fs ?? nodeFs
  const ended = shareEndedReason(f.reason)
  if (ended && fs === nodeFs && f.actorUserId !== deps.ownerUserId) {
    try {
      queueAccessChange({ agentRoot: join(deps.home, '.bgos-agent'), assistantId: deps.assistantId,
        frame: { assistantId: deps.assistantId, userId: f.actorUserId, all: true, origins: [] } })
    } catch {
      deps.log('Browser cleanup could not be queued. The host will check the revoke marker.')
    }
  }
  try {
    const paths = lanePaths({ home: deps.home, assistantId: deps.assistantId, userId: f.actorUserId as string, stateRoot: deps.stateRoot, platform: deps.platform })
    // The lane's keyed folder, and the folder an earlier version named by the
    // id while an old supervisor may still run in it:
    // a revoke reaches both.
    const folders = [paths.laneDir, paths.legacyLaneDir].filter((dir, i, all) => all.indexOf(dir) === i && fs.existsSync(dir))
    if (folders.length === 0) return false
    const body = `${JSON.stringify({ reason: 'revoked', ...(ended ? { shareReason: f.reason } : {}), at: new Date().toISOString(), by: 'owner-daemon' })}\n`
    // The marker a starting supervisor honours (it clears stop requests at
    // start, so a revoke landing mid start would otherwise be lost; security
    // review finding 3). Only a fresh wake removes it.
    for (const dir of folders) {
      writePrivate(fs, join(dir, 'revoked.json'), body)
      writePrivate(fs, join(dir, 'stop-request.json'), body)
    }
    // The ticket and the session the person can no longer use go too.
    try { fs.unlinkSync(paths.ticketPath) } catch { /* none */ }
    try { fs.unlinkSync(paths.sessionPath) } catch { /* none */ }
    deps.log(`lane_revoked for ${String(f.actorUserId)}: asked the lane to stop`)
    return true
  } catch (err) {
    deps.log(`lane_revoked failed: ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}

export interface LaneEventSinks {
  /** POST lanes/report with the owner's pairing credential. */
  report: (userId: string, event: 'lane_busy' | 'lane_stopped' | 'lane_failed') => Promise<void>
  /** Post one fixed sentence in one of the agent's chats, as the agent. */
  notify: (chatId: number, sentence: string) => Promise<void>
  notifyOwner?: (sentence: string) => Promise<void>
  /** Resolve this person's chats from the backend, never from a local claim. */
  notifyPerson?: (userId: string, sentence: string) => Promise<void>
}

/** Stop old person launches at the next owner check, even during a turn. */
export function sweepUnsafePersonLanes(deps: Omit<LaneOwnerDeps, 'startSupervisor'>): number {
  if (!isSafeAssistantId(deps.assistantId)) return 0
  const fs = deps.fs ?? nodeFs
  const peopleDir = peopleDirOf({ home: deps.home, assistantId: deps.assistantId, platform: deps.platform })
  let stopped = 0
  for (const folder of laneFoldersIn(peopleDir, fs)) {
    const userId = folder.userId
    try {
      // A legacy folder (named by the id, an earlier version's layout) is read
      // where it is; its supervisor is stopped whatever its record says, so
      // the lane reopens under its key.
      const keyed = lanePaths({ home: deps.home, assistantId: deps.assistantId, userId, stateRoot: deps.stateRoot, platform: deps.platform })
      const paths = folder.legacy
        ? { ...keyed, laneDir: folder.laneDir, launchPolicyPath: join(folder.laneDir, 'launch-policy.json'), launcherLockPath: join(folder.laneDir, 'launcher.lock'), stopRequestPath: join(folder.laneDir, 'stop-request.json'), eventsPath: join(folder.laneDir, 'events.jsonl') }
        : keyed
      if (!fs.lstatSync(paths.laneDir).isDirectory()) continue
      let launch: any = null
      try { launch = JSON.parse(fs.readFileSync(paths.launchPolicyPath, 'utf8')) } catch { if (!folder.legacy) throw new Error('no launch record') }
      // A locked record does not prove that the running code is current.
      // Retire unmarked supervisors before their old launch loop can restart.
      if (!folder.legacy && launch?.supervisorVersion === LANE_SUPERVISOR_VERSION && !launch?.tools?.includes('Bash') && launch?.policy?.shell !== true &&
          launch?.policy?.ownerMcpServers !== true && !(Array.isArray(launch?.ownerServers) && launch.ownerServers.length > 0)) continue
      const pid = (deps.isSupervised ?? ((p) => liveLaneSupervisor(p)))(paths.launcherLockPath)
      // An earlier version's folder nobody runs in is moved under its key, or
      // quarantined, now, not at that person's next wake.
      // Its conversation and thread state follow it, as when the supervisor moves it.
      if (pid === null && folder.legacy) {
        const opened = openLaneFoldersCarried({ paths: keyed, userId, fs, platform: deps.platform, home: deps.home, ownerConfigDir: deps.ownerConfigDir ?? '' })
        deps.log(`lane folder of ${userId}: an earlier version's folder was ${opened.opened}${opened.carried === null ? '' : `, ${opened.carried} transcript folder(s) moved with it`}`)
        continue
      }
      if (pid === null) continue
      // The old supervisor already understands a stop request and exits its
      // launch loop, so the next wake uses the updated code too.
      writePrivate(fs, paths.stopRequestPath, `${JSON.stringify({ reason: 'sharing_update', by: 'owner-daemon' })}\n`)
      stopped += 1
      const marker = join(paths.laneDir, 'sharing-update-notice.json')
      const key = JSON.stringify([pid, launch?.at ?? null])
      let prior = ''
      try { prior = fs.readFileSync(marker, 'utf8').trim() } catch { /* first check */ }
      if (prior !== key) {
        fs.appendFileSync(paths.eventsPath, laneEventLine({ event: 'notice', notice: 'sharing_update' }), { mode: 0o600 })
        writePrivate(fs, marker, `${key}\n`)
        deps.log(`stopping ${userId} to apply updated sharing permissions`)
      }
    } catch (err) {
      deps.log(`lane update check for ${userId} failed: ${String(err)}`)
    }
  }
  return stopped
}

/** Persist successful recipients independently of the supervisor's generated flag. */
async function deliverRefusalNotice(
  fs: typeof nodeFs, laneDir: string, userId: string,
  event: { notice?: string; chatIds?: number[] },
  sentence: string, sinks: LaneEventSinks, log: (line: string) => void,
): Promise<void> {
  const path = join(laneDir, 'notice-delivery.json')
  const receipts = readRefusalReceipts(fs, path)
  const receipt = receipts[event.notice!] ??= { ownerDelivered: false, personDelivered: false, chatIds: [] }
  const save = () => {
    writePrivate(fs, path, `${JSON.stringify(receipts)}\n`)
  }
  let pending = false
  log(sentence)
  if (sinks.notifyOwner && !receipt.ownerDelivered) {
    try {
      await sinks.notifyOwner(sentence)
      receipt.ownerDelivered = true
      save()
    } catch (err) {
      pending = true
      log(`lane owner notice for ${userId} not delivered: ${String(err)}`)
    }
  }
  for (const chatId of event.chatIds ?? []) {
    if (receipt.chatIds.includes(chatId)) continue
    try {
      await sinks.notify(chatId, sentence)
      receipt.chatIds.push(chatId)
      save()
    } catch (err) {
      pending = true
      log(`lane notice for ${userId} in chat ${chatId} not delivered: ${String(err)}`)
    }
  }
  if (!(event.chatIds ?? []).length && !receipt.personDelivered) {
    try {
      if (!sinks.notifyPerson) throw new Error('person notice sink unavailable')
      await sinks.notifyPerson(userId, sentence)
      receipt.personDelivered = true
      save()
    } catch (err) {
      pending = true
      log(`lane person notice for ${userId} not delivered: ${String(err)}`)
    }
  }
  if (pending) throw new Error('notice delivery pending')
  save()
}

/**
 * Drain every lane's events file once. Each file is renamed before it is
 * read, so a line written meanwhile lands in a fresh file and is drained on
 * the next pass, never lost and never read twice. Notices go first, so the
 * person reads the reason before the backend's own failure sentence.
 */
export async function drainLaneEvents(
  deps: Omit<LaneOwnerDeps, 'startSupervisor'>,
  sinks: LaneEventSinks,
): Promise<number> {
  const fs = deps.fs ?? nodeFs
  if (!isSafeAssistantId(deps.assistantId)) return 0
  const peopleDir = peopleDirOf({ home: deps.home, assistantId: deps.assistantId, platform: deps.platform })
  let handled = 0
  // Each lane folder with whose it is (laneFoldersIn).
  for (const { userId, laneDir } of laneFoldersIn(peopleDir, fs)) {
    const eventsPath = join(laneDir, 'events.jsonl')
    const draining = `${eventsPath}.draining-${process.pid}`
    try {
      fs.renameSync(eventsPath, draining)
    } catch {
      continue
    }
    let text = ''
    try {
      text = String(fs.readFileSync(draining, 'utf8'))
    } finally {
      try { fs.unlinkSync(draining) } catch { /* gone */ }
    }
    const events = text.split('\n').map((line) => parseLaneEventLine(line)).filter((e) => e !== null)
    const ordered = [...events.filter((e) => e.event === 'notice'), ...events.filter((e) => e.event !== 'notice')]
    for (const e of ordered) {
      try {
        if (e.event === 'notice') {
          const sentence = laneNoticeSentence(e.notice)
          if (!sentence) continue
          if (e.notice === 'shell_refused' || e.notice === 'owner_mcp_refused') {
            await deliverRefusalNotice(fs, laneDir, userId, e, sentence, sinks, deps.log)
            handled += 1
            continue
          }
          if (e.notice === 'sharing_update') {
            if (!sinks.notifyPerson) throw new Error('person notice sink unavailable')
            await sinks.notifyPerson(userId, sentence)
          }
          for (const chatId of e.chatIds ?? []) {
            try {
              await sinks.notify(chatId, sentence)
            } catch (err) {
              deps.log(`lane notice for ${userId} in chat ${chatId} not delivered: ${String(err)}`)
            }
          }
          deps.log(`lane notice ${e.notice} for ${userId} attempted in ${(e.chatIds ?? []).length} chat(s)`)
        } else {
          await sinks.report(userId, e.event as 'lane_busy' | 'lane_stopped' | 'lane_failed')
          deps.log(`lane ${e.event} reported for ${userId}`)
        }
        handled += 1
      } catch (err) {
        deps.log(`lane event ${e.event} for ${userId} not delivered: ${err instanceof Error ? err.message : String(err)}`)
        if (e.event === 'notice' && ['sharing_update', 'shell_refused', 'owner_mcp_refused'].includes(e.notice ?? '')) {
          try { fs.appendFileSync(eventsPath, laneEventLine(e), { mode: 0o600 }) } catch (retryError) {
            deps.log(`lane notice for ${userId} could not be kept: ${String(retryError)}`)
          }
        }
      }
    }
  }
  return handled
}

/** Explicit supervisor inputs, including login entries for locked inherit lanes. */
export const SUPERVISOR_ENV_KEEP = Object.freeze([
  ...LANE_ENV_KEEP, ...LANE_ENV_KEEP_WIN32,
  'LC_ALL', 'LC_CTYPE', 'LC_COLLATE', 'LC_MESSAGES', 'LC_MONETARY', 'LC_NUMERIC', 'LC_TIME',
  ...LANE_LOGIN_ENV, ...LANE_LOGIN_CONFIG_ENV,
])

export function supervisorEnv(ownerEnv: Record<string, string | undefined>, backendUrl: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of SUPERVISOR_ENV_KEEP) {
    const value = ownerEnv[name]
    if (typeof value === 'string') env[name] = value
  }
  stripProviderBridge(ownerEnv, env)
  env.BGOS_BACKEND_URL = backendUrl
  return env
}
