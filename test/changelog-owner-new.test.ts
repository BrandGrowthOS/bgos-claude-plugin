/**
 * THE CHANGELOG PROMISES THE OWNER NO `/new` THAT THE PLUGIN DOES NOT HAVE.
 *
 * The owner's `/new` is built on its own branch and is not released. Its changelog text was handed over together with
 * another fix, written for a round of `/new` that later rounds replaced. Pasted in at merge time, it would tell owners
 * of a command that is not there, or of one that behaves another way.
 *
 * Only entries above 0.92.77 are read, the last release before any of it. A person's lane had its own `/new` long before.
 *
 * Run with: npx tsx --test test/changelog-owner-new.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'

const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')

test('a new changelog entry offers /new only when the plugin has it, and never in the words of the round that was replaced', () => {
  const [newer, ...rest] = read('CHANGELOG.md').split('\n## 0.92.77\n')
  assert.equal(rest.length, 1, 'the entry of the last release before /new is there once')
  // lib/session-gate.ts is the owner's /new: no release without it can start a fresh session.
  if (!existsSync(new URL('../lib/session-gate.ts', import.meta.url))) assert.doesNotMatch(newer!, /`\/new`/)
  // Since round 8 the session that is there goes on answering until the fresh one takes over.
  assert.doesNotMatch(newer!, /the agent answers whatever you send with one line/)
})
