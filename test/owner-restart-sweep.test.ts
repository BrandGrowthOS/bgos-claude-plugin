/**
 * RESTARTFIX5: the owner's Restart over every combination of the fake computer
 * (test/helpers/restart-world.ts), each held to the rules that no single scenario can show hold
 * everywhere (test/helpers/restart-sweep.ts lists them). The review of round 4 ran 7584 combinations of
 * the old fake world; this is the same idea for the start record rule. RESTARTFIX6 adds what the review
 * of round 5 met as conditions of their own (a login chosen since, a provider, a folder that names no
 * agent, a node upgrade, a person's own claude in the folder, a clock set forward, a service gone), and
 * the pairs of conditions are in test/owner-restart-pairs.test.ts.
 *
 * Run: npx tsx --test test/owner-restart-sweep.test.ts
 */

import './helpers/real-os-sentinel.ts'

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { ACCOUNTS, ALSO, HELPERS, RUNNING, SERVICES, sweep } from './helpers/restart-sweep.ts'
import type { WorldOptions } from './helpers/restart-world.ts'

function* combinations(): Generator<WorldOptions> {
  for (const running of RUNNING) for (const account of ACCOUNTS) for (const helper of HELPERS) for (const service of SERVICES) for (const also of ALSO) yield { ...running, ...account, ...helper, ...service, ...also }
}

test('every combination of the fake computer keeps the rules of the start record', async (t) => {
  const { runs } = await sweep(t, combinations())
  assert.ok(runs >= 24_000, `${runs} combinations`)
})
