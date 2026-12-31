/**
 * The owner's automatic updates switch, set from the app's Updates card.
 *
 * Three facts, kept apart on purpose:
 *   - BGOS_AUTO_UPDATE (lib/self-update.ts isAutoUpdateEnabled) is the
 *     computer's own setting. An off there stands for as long as the owner has
 *     not pressed the switch.
 *   - auto-update.json `disabled` is the ROLLBACK latch, reported as
 *     rollbackLatched and shown in the app as paused. It is not touched here.
 *   - auto-update-owner.json (this file) is the owner's choice from the app.
 *     Missing means the owner never chose; then the computer's own setting
 *     alone decides, exactly as before this file existed.
 *
 * Once the owner has pressed the switch, the owner decides. One exception: on
 * a CLONE the computer's own off is final (envIsFinal) and On is refused
 * 'env_off', because bin/bgos-daemon-wrapper.mjs reads the same setting before
 * this process exists, and while it is off it watches for no crash and rolls
 * nothing back. An update that breaks there would stay broken.
 *
 * Two questions, one reader each:
 *   - autoUpdateEnabledWith: does anything update BY ITSELF here? (the idle
 *     updater, the clone's scheduled check, the marketplace boot enrolment)
 *   - updateNowAllowedWith: may the owner's own click update it? Turning
 *     automatic updates off never takes Update now away. The heartbeat reports
 *     this one as updateReadiness.autoUpdateEnabled, and ownerReadinessFields
 *     adds ownerSwitch and ownerAutoUpdate.
 *
 * Wire: the backend sends `update_rpc {rpcId, op}` with op 'auto_update_on' or
 * 'auto_update_off' (nothing else, ever) and re-sends it every 1.5s until it
 * hears POST integrations/update-rpc/:rpcId/auto-update
 * {autoUpdateEnabled, refused?}. A daemon from before this file drops the op
 * (normalizeUpdateRpc accepts only update_now) and the app says it did not
 * answer.
 */
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { isAutoUpdateEnabled } from './self-update'

export const AUTO_UPDATE_OWNER_FILE = 'auto-update-owner.json'

/** Beside auto-update.json, in the daemon's own state folder. */
export function resolveOwnerChoicePath(daemonStateFile: string): string {
  return join(dirname(daemonStateFile), AUTO_UPDATE_OWNER_FILE)
}

export interface OwnerRecord {
  /** null: the owner never chose. */
  enabled: boolean | null
  /** The owner pressed the switch, and the press can be read. */
  chosen: boolean
  /** This plugin turned Claude Code's own marketplace update off for the owner. */
  marketplaceHeld: boolean
}

/**
 * The owner's saved record. A file that exists but cannot be read as a choice
 * reads as OFF: the owner said something, and the safe reading of an
 * unreadable "stop updating" is to keep updates stopped. The app's switch
 * rewrites it.
 */
export function readOwnerRecord(path: string): OwnerRecord {
  if (!existsSync(path)) return { enabled: null, chosen: false, marketplaceHeld: false }
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    if (raw && typeof raw === 'object' && typeof raw.enabled === 'boolean') {
      return { enabled: raw.enabled, chosen: true, marketplaceHeld: raw.marketplaceHeld === true }
    }
  } catch {}
  return { enabled: false, chosen: false, marketplaceHeld: false }
}

/** The owner's choice alone: null when never set (readOwnerRecord). */
export function readOwnerChoice(path: string): boolean | null {
  return readOwnerRecord(path).enabled
}

/** Atomic (tmp then rename). False when it could not land. */
export function writeOwnerChoice(
  path: string,
  enabled: boolean,
  now: () => number = Date.now,
  marketplaceHeld = false,
): boolean {
  const tmp = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(
      tmp,
      `${JSON.stringify({ schemaVersion: 1, enabled, changedAt: new Date(now()).toISOString(), marketplaceHeld })}\n`,
      { mode: 0o600 },
    )
    renameSync(tmp, path)
    return true
  } catch {
    try {
      unlinkSync(tmp)
    } catch {}
    return false
  }
}

/**
 * What the heartbeat's updateReadiness adds for the app: `ownerSwitch` says
 * this daemon answers the switch, so the app offers it only here;
 * `ownerAutoUpdate` is the owner's choice (never set reads on), kept apart
 * from `autoUpdateEnabled`, which says whether Update now works.
 */
export function ownerReadinessFields(path: string): { ownerSwitch: true; ownerAutoUpdate: boolean } {
  return { ownerSwitch: true, ownerAutoUpdate: readOwnerChoice(path) !== false }
}

/** Does anything update by itself here? The owner's press, else the computer's own setting. */
export function autoUpdateEnabledWith(
  envFlag: string | undefined,
  ownerChoice: boolean | null,
  envIsFinal: boolean,
): boolean {
  if (isAutoUpdateEnabled(envFlag)) return ownerChoice !== false
  return !envIsFinal && ownerChoice === true
}

/** May the owner's own click update it? Yes, unless the computer's own off still stands. */
export function updateNowAllowedWith(
  envFlag: string | undefined,
  owner: OwnerRecord,
  envIsFinal: boolean,
): boolean {
  return isAutoUpdateEnabled(envFlag) || (!envIsFinal && owner.chosen)
}

export interface AutoUpdateSwitchFrame {
  rpcId: string
  op: 'auto_update_on' | 'auto_update_off'
}

/** Exactly {rpcId, op}; every other field is dropped, anything else is null. */
export function normalizeAutoUpdateSwitch(raw: unknown): AutoUpdateSwitchFrame | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const rpcId = typeof r.rpcId === 'string' ? r.rpcId : ''
  if (!rpcId) return null
  if (r.op !== 'auto_update_on' && r.op !== 'auto_update_off') return null
  return { rpcId, op: r.op }
}

export interface AutoUpdateSwitchAnswer {
  autoUpdateEnabled: boolean
  refused?: 'env_off' | 'write_failed'
}

export interface AutoUpdateSwitchDeps {
  envFlag: () => string | undefined
  /** A clone: the computer's own off cannot be turned on from the app (see the top of this file). */
  envIsFinal: boolean
  choicePath: () => string
  postResult: (rpcId: string, body: Record<string, unknown>) => Promise<unknown>
  requestHeartbeat: () => void
  log: (message: string) => void
  now?: () => number
  /**
   * Marketplace installs: turn Claude Code's own plugin update off
   * (ensureMarketplaceAutoUpdate enabled false); true when this call changed
   * it. Absent for a clone. Turning it back ON is never done here: the boot
   * enrolment, the one gated path that enables it, takes back a hold this
   * file records (reclaim), and never a person's own false.
   */
  holdHostUpdates?: () => boolean
}

/** The backend re-sends until answered; a small memory is plenty. */
const ANSWERED_CAP = 100

export class AutoUpdateSwitchHandler {
  private readonly answered = new Map<string, AutoUpdateSwitchAnswer>()

  constructor(private readonly deps: AutoUpdateSwitchDeps) {}

  async handle(frame: AutoUpdateSwitchFrame): Promise<void> {
    const seen = this.answered.get(frame.rpcId)
    if (seen) {
      // A re-send means our answer may not have landed: the same answer
      // again, never a second change.
      await this.post(frame.rpcId, seen)
      return
    }
    const answer = this.apply(frame.op === 'auto_update_on')
    this.answered.set(frame.rpcId, answer)
    if (this.answered.size > ANSWERED_CAP) {
      const oldest = this.answered.keys().next().value
      if (oldest !== undefined) this.answered.delete(oldest)
    }
    this.deps.log(
      `auto_update switch: owner asked ${frame.op === 'auto_update_on' ? 'on' : 'off'}; ` +
        `now ${answer.autoUpdateEnabled ? 'on' : 'off'}${answer.refused ? ` (refused: ${answer.refused})` : ''}`,
    )
    await this.post(frame.rpcId, answer)
    if (!answer.refused) this.deps.requestHeartbeat()
  }

  private apply(wantOn: boolean): AutoUpdateSwitchAnswer {
    const path = this.deps.choicePath()
    const env = this.deps.envFlag()
    const { envIsFinal } = this.deps
    if (wantOn && envIsFinal && !isAutoUpdateEnabled(env)) {
      return { autoUpdateEnabled: false, refused: 'env_off' }
    }
    const before = readOwnerRecord(path)
    if (!writeOwnerChoice(path, wantOn, this.deps.now, before.marketplaceHeld)) {
      return { autoUpdateEnabled: autoUpdateEnabledWith(env, readOwnerChoice(path), envIsFinal), refused: 'write_failed' }
    }
    if (!wantOn && this.deps.holdHostUpdates) {
      try {
        if (this.deps.holdHostUpdates() && !before.marketplaceHeld) {
          writeOwnerChoice(path, false, this.deps.now, true)
        }
      } catch (err) {
        // The daemon's own update paths are off either way; Claude Code's
        // own may still update at its next launch, and the log says so.
        this.deps.log(
          `auto_update switch: could not turn Claude Code's own plugin update off: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
    return { autoUpdateEnabled: autoUpdateEnabledWith(env, readOwnerChoice(path), envIsFinal) }
  }

  private async post(rpcId: string, answer: AutoUpdateSwitchAnswer): Promise<void> {
    try {
      await this.deps.postResult(rpcId, { ...answer })
    } catch (err) {
      // The backend's own deadline tells the owner it did not hear back.
      this.deps.log(`auto_update switch: answer failed (rpc=${rpcId}): ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}
