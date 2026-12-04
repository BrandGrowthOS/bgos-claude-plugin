/**
 * Subscriptions: the setup token never leaves through a tool or a log line (lib/subscription-token-mask.mjs,
 * and its one call site at the top of server.ts's tool handler). The canary is built from parts at run time.
 *
 * Run: npx tsx --test test/subscription-token-mask.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  SUBSCRIPTION_TOKEN_REFUSAL,
  carriesToken,
  scrubToken,
  subscriptionTokenGuard,
  tokenForms,
} from '../lib/subscription-token-mask.mjs'

const canary = ['fixture', 'setup', 'token', 'Zq81Lm', 'x'.repeat(30)].join('.')
const forms = tokenForms(canary)
const bytes = Buffer.from(canary)

test('each encoded form is blocked, with a positive control for the plain text around it', () => {
  const encodings: Record<string, string> = {
    exact: canary,
    padded: `  ${canary}\n`,
    base64: bytes.toString('base64'),
    base64url: bytes.toString('base64url'),
    urlEncoded: encodeURIComponent(canary),
    hexLower: bytes.toString('hex'),
    hexUpper: bytes.toString('hex').toUpperCase(),
    hexMixed: bytes.toString('hex').replace(/[a-f]/g, (c, i) => (i % 2 ? c.toUpperCase() : c)),
    spacedOut: canary.match(/.{1,7}/g)!.join(' \n'),
  }
  for (const [name, encoded] of Object.entries(encodings)) {
    assert.equal(carriesToken({ text: `here it is: ${encoded} ok` }, forms), true, name)
  }
  // Positive control: the same message without the token goes.
  assert.equal(carriesToken({ text: 'here it is: nothing secret ok', chat_id: '1' }, forms), false)
  assert.equal(carriesToken({ text: canary.slice(0, 12) }, forms), false, 'a short prefix is not the token')
})

test('anywhere in the arguments: nested rows, lists and object keys', () => {
  assert.equal(carriesToken({ rows: [{ cells: { note: `x ${canary}` } }] }, forms), true)
  assert.equal(carriesToken({ map: { [canary]: 1 } }, forms), true)
  assert.equal(carriesToken(['a', ['b', [canary]]], forms), true)
  assert.equal(carriesToken({ rows: [{ cells: { note: 'x' } }] }, forms), false)
})

test('no token in the env: nothing is ever blocked; a short value is not watched', () => {
  assert.equal(subscriptionTokenGuard({}).carries({ text: canary }), false)
  assert.equal(subscriptionTokenGuard({ CLAUDE_CODE_OAUTH_TOKEN: 'short' }).active, false)
  const guard = subscriptionTokenGuard({ CLAUDE_CODE_OAUTH_TOKEN: `${canary}\n` })
  assert.equal(guard.active, true)
  assert.equal(guard.carries({ text: canary }), true)
  assert.deepEqual(guard.secrets, [canary], 'the email checks get the value to refuse, trimmed')
})

test('a log line keeps its words and loses every form of the token', () => {
  const line = `a ${canary} b ${bytes.toString('base64url')} c ${bytes.toString('hex')}`
  const scrubbed = scrubToken(line, forms)
  for (const form of forms) assert.equal(scrubbed.includes(form), false)
  assert.equal(scrubbed, 'a [hidden] b [hidden] c [hidden]')
  assert.equal(SUBSCRIPTION_TOKEN_REFUSAL.includes(canary), false)
})

test('server.ts: the guard runs on every tool call, before admission and before any tool reads its arguments', () => {
  const server = readFileSync(join(import.meta.dirname, '..', 'server.ts'), 'utf8')
  const handler = server.indexOf('mcp.setRequestHandler(CallToolRequestSchema')
  const guard = server.indexOf('if (subscriptionToken().carries(req.params.arguments) === true)', handler)
  const admission = server.indexOf('decideToolAdmission(', handler)
  const dispatch = server.indexOf('switch (req.params.name)', handler)
  assert.ok(handler > 0 && guard > handler, 'the guard is inside the one tool handler')
  assert.ok(guard < admission && guard < dispatch, 'it runs before admission and before any tool')
  // Every log line is scrubbed, and the email checks refuse the token as the agent's own credential.
  assert.match(server, /const line = `\[bgos\] \$\{subscriptionToken\(\)\.scrub\(msg\)\}\\n`/)
  assert.equal((server.match(/\.\.\.subscriptionToken\(\)\.secrets/g) ?? []).length, 4)
})
