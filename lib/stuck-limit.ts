/**
 * A usage limit this session is STILL ON, read from its own transcript
 * (BGOS mission 559, lane stucklimit1).
 *
 * Stub for the red run: every reader says "nothing". The real rules follow
 * in the next commit.
 */

import type { RestingSignal } from './resting.ts'

export interface StandingLimit {
  resetAt: string
  atMs: number
  text: string
}

export function standingLimitFromTail(_chunk: string, _nowMs: number, _timeZone?: string): StandingLimit | null {
  return null
}

export function parseEtimeMs(_text: string): number | null {
  return null
}

export function limitScreenMayBeOpen(_limit: StandingLimit, _claudeStartedAtMs: number | null): boolean {
  return false
}

export function standingLimitSignal(_standing: StandingLimit | null, _claudeStartedAtMs: number | null): RestingSignal | null {
  return null
}
