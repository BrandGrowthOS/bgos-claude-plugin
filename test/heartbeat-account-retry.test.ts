/**
 * The Claude account verdict reaches the server even when its one immediate
 * beat failed (BGOS mission 559, lane stucklimit1).
 *
 * The daemon sends a changed `lastError` code once (sweepClaudeLogin's
 * sendNow). A post that fails is swallowed without a log line, and until now
 * only the 6 hourly beat carried the code again, so a usage limit could reach
 * the server hours late or, with the 6 hourly beats timing out too, not at
 * all. The minute change poll now sends again while the server has not taken
 * the current code, and when the signed in Claude account changes (the owner
 * switched the login: the server can offer a restart only once it knows).
 */

import { describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { startVersionHeartbeat } from '../lib/version-heartbeat'
import { scratchDir } from './helpers/scratch-dirs'

function root(): string {
  const d = scratchDir('hb-retry-')
  writeFileSync(join(d, 'package.json'), JSON.stringify({ version: '0.91.26' }))
  return d
}

type Call = { path: string; body: Record<string, unknown> }

function harness(opts: { failFirst?: number } = {}) {
  const calls: Call[] = []
  let failures = opts.failFirst ?? 0
  let error: { code: string; message: string; at: string } | null = null
  let label: string | null = 'first@example.com'
  const handle = startVersionHeartbeat({
    authMode: 'pairing',
    rootDir: root(),
    post: async (path, body) => {
      calls.push({ path, body })
      if (failures > 0) {
        failures -= 1
        throw new Error('POST 502: bad gateway')
      }
      return {}
    },
    log: () => {},
    lastError: () => error,
    claudeAccount: () => ({ key: 'abcdef012345', label }),
  })!
  return {
    calls,
    handle,
    setError: (e: typeof error) => (error = e),
    setLabel: (l: string | null) => (label = l),
    stop: () => {
      clearInterval(handle.timer)
      clearInterval(handle.readinessTimer)
      clearInterval(handle.statusTimer)
    },
  }
}

const LIMIT = {
  code: 'claude_usage_limit',
  message: "This agent's Claude account hit its usage limit, resetting at 2026-12-11T18:00:00.000Z.",
  at: '2026-12-06T01:48:45.384Z',
}

describe('the account verdict is sent again until the server took it', () => {
  test('a failed immediate beat is retried by the minute poll, then the poll is quiet', async () => {
    const h = harness()
    await Bun.sleep(0)
    expect(h.calls.length).toBe(1) // the boot beat, taken, no error
    h.setError(LIMIT)
    // The immediate beat fails (a 502, a timeout): swallowed, as before.
    const failing = harness({ failFirst: 2 })
    await Bun.sleep(0)
    failing.setError(LIMIT)
    failing.handle.sendNow()
    await Bun.sleep(0)
    expect(failing.calls.length).toBe(2)
    expect((failing.calls[1]!.body.lastError as { code: string }).code).toBe('claude_usage_limit')
    // The minute poll sees a code the server never took and sends again.
    await failing.handle.pollReadiness()
    expect(failing.calls.length).toBe(3)
    expect((failing.calls[2]!.body.lastError as { code: string }).code).toBe('claude_usage_limit')
    // Taken: nothing more until something changes.
    await failing.handle.pollReadiness()
    await failing.handle.pollReadiness()
    expect(failing.calls.length).toBe(3)
    h.stop()
    failing.stop()
  })

  test('a cleared verdict is sent again too (the agent is back)', async () => {
    const h = harness()
    await Bun.sleep(0)
    h.setError(LIMIT)
    h.handle.sendNow()
    await Bun.sleep(0)
    expect(h.calls.length).toBe(2)
    await h.handle.pollReadiness()
    expect(h.calls.length).toBe(2)
    h.setError(null)
    await h.handle.pollReadiness()
    expect(h.calls.length).toBe(3)
    expect(h.calls[2]!.body.lastError).toBeNull()
    h.stop()
  })

  test('a model outage is known by its newest failed turn: a lost beat for the next one is sent again (BGOS PR #8309)', async () => {
    const off = (at: string) => ({ code: 'model_unreachable', message: 'API Error: Connection refused (ECONNREFUSED)', at })
    const atOf = (call: Call) => (call.body.lastError as { at: string } | null)?.at
    const h = harness()
    await Bun.sleep(0)
    h.setError(off('2026-12-23T08:00:00.000Z'))
    h.handle.sendNow()
    await Bun.sleep(0)
    // The next failed turn's immediate beat was lost: the code is the one the server has, its time is not.
    h.setError(off('2026-12-23T08:05:00.000Z'))
    await h.handle.pollReadiness()
    expect(h.calls.map(atOf)).toEqual([undefined, '2026-12-23T08:00:00.000Z', '2026-12-23T08:05:00.000Z'])
    await h.handle.pollReadiness()
    expect(h.calls.length).toBe(3)
    // Any other code is known by the code alone: its time may move without news.
    h.setError(LIMIT)
    await h.handle.pollReadiness()
    h.setError({ ...LIMIT, at: '2026-12-06T02:00:00.000Z' })
    await h.handle.pollReadiness()
    expect(h.calls.length).toBe(4)
    h.stop()
  })

  test('a changed signed in Claude account is sent within the minute, not on the 6 hourly beat', async () => {
    const h = harness()
    await Bun.sleep(0)
    expect(h.calls.length).toBe(1)
    await h.handle.pollReadiness()
    expect(h.calls.length).toBe(1)
    h.setLabel('second@example.com')
    await h.handle.pollReadiness()
    expect(h.calls.length).toBe(2)
    expect((h.calls[1]!.body.env as { claudeAccountLabel?: string }).claudeAccountLabel).toBe('second@example.com')
    await h.handle.pollReadiness()
    expect(h.calls.length).toBe(2)
    h.stop()
  })
})
