import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'

import { BrowserHostCore, BrowserPool } from '../bin/hoai-browser-host.mjs'
import { GateKeeper } from '../lib/browser-gate.mjs'

const policy = createRequire(import.meta.url)('../lib/browser-host-core/policy.js')
const buttons = ['Place your order', 'Confirm booking', 'Pay now', 'Delete account']
const endings = ['never', 'without', "don't", 'do not', 'cannot']

// Use real site grants and snapshot lookup. Only the page and the owner's replies are simulated.
async function openPage(t: TestContext, button: string) {
  const agentRoot = mkdtempSync(join(tmpdir(), 'browser-policy-'))
  const cards: Record<string, unknown>[] = []
  const pressed: string[] = []
  const gates = new GateKeeper({
    postCard: async (card) => {
      cards.push(card)
      return true
    },
    readGate: async () => ({ state: 'answered', choice: cards.length <= 2 ? 'always_allow' : 'deny' }),
    randomBytes,
    backgroundSleep: async () => {},
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref()),
  })
  const snapshot = [
    '### Snapshot',
    '```yaml',
    '- button "Continue" [ref=e1]',
    `- button "${button}" [ref=e2]`,
    '```',
  ].join('\n')
  let url = 'about:blank'
  const pool = new BrowserPool({
    agentRoot,
    createEngine: () => ({
      alive: false,
      async start() { this.alive = true },
      async stop() { this.alive = false },
      pages: () => [{ url: () => url, title: async () => 'Shop' }],
      async callTool(name: string, args: Record<string, string>) {
        if (name === 'browser_navigate') url = args.url
        if (name === 'browser_click') pressed.push(args.target)
        return { content: [{ type: 'text', text: name === 'browser_snapshot' ? snapshot : 'done' }] }
      },
    }),
  })
  t.after(async () => {
    await pool.stopAll()
    rmSync(agentRoot, { recursive: true, force: true })
  })
  const browserTools = ['browser_navigate', 'browser_snapshot', 'browser_click'].map((name) => ({
    name, description: '', inputSchema: { type: 'object', properties: {} },
  }))
  const host = new BrowserHostCore({ pool, browserTools, deviceLabel: 'test', gates })
  const call = (name: string, args: object) => host.callTool({ assistantId: 1, principal: 'owner' }, name, args, undefined)
  await call('browser_navigate', { url: 'https://shop.example.com/' })
  await call('browser_snapshot', {})
  await call('browser_click', { target: 'e1', element: 'Continue' })
  assert.deepEqual(cards.map((card) => card.kind), ['navigate', 'write'])
  assert.deepEqual(pressed, ['e1'])
  return { cards, pressed, click: (element: string) => call('browser_click', { target: 'e2', element }) }
}

async function expectQuestion(t: TestContext, element: string, button: string) {
  const { cards, pressed, click } = await openPage(t, button)
  const result = await click(element)
  assert.deepEqual({ asked: cards.slice(2).map((card) => card.kind), pressed }, { asked: ['sensitive'], pressed: ['e1'] })
  assert.ok(String(cards[2].summary).includes(`"${button}"`))
  assert.deepEqual(cards[2].choices, ['allow_once', 'trust_site', 'deny'])
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /policy_denied: The owner denied this action/)
}

for (const ending of endings) {
  for (const button of buttons) {
    test(`"${ending}" cannot silence the question for "${button}" after Always allow`, (t) =>
      expectQuestion(t, `Continue, ${ending}`, button))
  }
}

test('a negation in the description leaves the delete action on the page intact', (t) =>
  expectQuestion(t, 'do not delete', 'Delete account'))

test('the host checks the whole button label even when it contains a negation', (t) =>
  expectQuestion(t, 'Continue', 'Never pay now'))

test('a negated description alone adds no question to an ordinary press', async (t) => {
  const { cards, pressed, click } = await openPage(t, 'Save')
  const result = await click('do not delete')
  assert.notEqual(result.isError, true)
  assert.equal(cards.length, 2)
  assert.deepEqual(pressed, ['e1', 'e2'])
})

const negations = [
  ...endings, 'does not', "doesn't", 'did not', "didn't", 'will not', "won't", 'would not', "wouldn't",
  'shall not', 'should not', "shouldn't", "can't", 'is not', "isn't", 'are not', "aren't",
]
for (const ending of negations) {
  test(`"${ending}" still negates one word on the same line`, () => {
    assert.equal(policy.isActionSensitive('browser_click', { element: `${ending}\tdelete` }), false)
    assert.equal(policy.isActionSensitive('browser_click', { element: `${ending} delete, pay now` }), true)
  })
}

for (const newline of ['\n', '\r\n']) {
  test(`a negation stops at ${JSON.stringify(newline)}`, () => {
    for (const button of buttons) {
      assert.equal(policy.isActionSensitive('browser_click', { element: `never ${newline} ${button}` }), true, button)
    }
  })
  test(`the verb exception for PIN stops at ${JSON.stringify(newline)}`, () => {
    assert.equal(policy.isCredential('browser_click', { element: `PIN${newline}this page` }), true)
  })
}

test('a description cannot negate the first word of submitted text', () => {
  const args = { element: 'Continue, never', text: 'Pay now', submit: true }
  assert.equal(policy.classifyToolCall('browser_type', args).kind, 'sensitive')
})

function read(element: string, name: string) {
  return policy.classifyRead('browser_click', { element }, { targets: [{ name, readable: true }] }).kind
}

test('separate pieces of text cannot form a single phrase', () => {
  assert.equal(read('Place', 'Order history'), 'write')
})

test('only words on the same line can turn PIN into a verb', () => {
  assert.equal(read('PIN', 'This page'), 'credential')
  assert.equal(read('Pin this page', 'Continue'), 'write')
})
