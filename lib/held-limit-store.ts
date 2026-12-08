/**
 * THE HELD USAGE LIMIT STOP, AS THE DAEMON KEEPS IT (BGOS mission 559 goal 2,
 * lane stuckfix4, REPORT-RVSTUCKLIMIT3 H5).
 *
 * lib/stuck-limit.ts decides the stop (nextHeldLimit) and reads and writes
 * its file; lib/claude-login.ts turns it into the heartbeat's account error.
 * This module is the wiring between them that server.ts used to hold in
 * three loose lines: the file read at boot, the stop moved (in memory and in
 * the file), and the account error every beat reports, built from the stop
 * held now. A review mutant that passed `held: heldLimit && null`, and one
 * that set `heldLimit = null` right after the read, survived a guard that
 * read server.ts as text. Here the wiring loads without starting a daemon,
 * so test/stuck-limit-held.test.ts puts a held file in a temp home and reads
 * what the heartbeat would report.
 *
 * server.ts opens ONE store at the top level, before the boot heartbeat, and
 * keeps no copy of the stop of its own.
 */

import { join } from 'node:path'

import { heartbeatClaudeAccountError, type ClaudeLoginState } from './claude-login.ts'
import type { RestingEpisode } from './resting.ts'
import { readHeldLimitFile, writeHeldLimitFile, type HeldLimit } from './stuck-limit.ts'
import { agentStateDir } from './update-readiness.ts'

/** Where an agent's held stop lives: its own state folder, else the shared fallback. */
export function heldLimitFilePath(home: string, assistantId: string | number | null | undefined): string {
  return join(agentStateDir(home, assistantId) ?? join(home, '.bgos-agent', 'unknown'), 'held-limit.json')
}

export interface HeldLimitStore {
  /** The stop held now, or null. */
  current(): HeldLimit | null
  /**
   * Hold this stop (or none). True when it changed, and then the file is
   * written too, so a restarted daemon starts from it.
   */
  move(next: HeldLimit | null): boolean
  /** The account error a heartbeat reports now, built from the stop held now. */
  accountError(input: {
    login: ClaudeLoginState
    resting: RestingEpisode | null
    now: number
  }): { code: string; message: string; at: string } | null
}

/** Open the store: the file is read now, once. Never throws. */
export function openHeldLimitStore(path: string): HeldLimitStore {
  let held: HeldLimit | null = readHeldLimitFile(path)
  return {
    current: () => held,
    move(next) {
      if (JSON.stringify(next) === JSON.stringify(held)) return false
      held = next
      writeHeldLimitFile(path, next)
      return true
    },
    accountError: ({ login, resting, now }) => heartbeatClaudeAccountError({ login, resting, now, held }),
  }
}
