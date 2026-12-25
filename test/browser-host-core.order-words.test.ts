/**
 * An order or a booking is a payment, so "Always allow" on a site does not cover it.
 *
 * THE BUG THIS PINS. The desktop's list of money words learned "Place your order", "Confirm order",
 * "Book now", "Complete booking" and "Confirm booking". The copy here still knew only "place order", so on a
 * site the owner had answered Always allow, but never trusted, the agent's own browser pressed those buttons
 * without asking.
 *
 * What each case buys:
 *  - one test per form of the list, so a form that falls out of the rule names itself.
 *  - the near misses: words that hold "order" or "book" and buy nothing stay an ordinary write.
 *  - Trust this site still covers a payment here, with no card, as it did before.
 *  - the host: the real pool, host core, gate keeper and settings file over a fake engine and a fake backend,
 *    with a real Always allow or Trust this site answer behind the press. No real Chrome.
 *
 * Run: npx tsx --test test/browser-host-core.order-words.test.ts
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BrowserHostCore, BrowserPool } from '../bin/hoai-browser-host.mjs'
import { GateKeeper } from '../lib/browser-gate.mjs'

const policy = createRequire(import.meta.url)(join(import.meta.dirname, '..', 'lib', 'browser-host-core', 'policy.js'))

const SITE = 'https://shop.example.com'
const ALWAYS_ALLOWED = { [SITE]: { access: 'allow', write: 'allow' } }
const TRUSTED = { [SITE]: { trust: 'allow' } }

function press(element: string, grants: object) {
  const classification = policy.classifyToolCall('browser_click', { element, ref: 'e1' }, { currentOrigin: SITE })
  const { verdict, gate, reason } = policy.decide({ profile: 'signed-in', classification, grants, settings: {}, preapproved: [] })
  return { kind: classification.kind, verdict, gate, reason }
}

/** The order and booking forms of the desktop's list, each word of it at least once. */
const ORDER_AND_BOOKING_WORDS = [
  // These two asked before the list grew, and still must.
  'Place order',
  'Order now',
  'Place your order',
  'Place the order',
  'Place my order',
  'Place an order',
  'Place a order',
  'Places your order',
  'Placing your order',
  'Place your orders',
  'Confirm order',
  'Confirms order',
  'Confirming order',
  'Confirm your order',
  'Confirm the order',
  'Confirm my order',
  'Confirm orders',
  'Confirm booking',
  'Confirm your booking',
  'Confirm bookings',
  'Book now',
  'Books now',
  'Booking now',
  'Complete booking',
  'Completes booking',
  'Completing booking',
  'Complete your booking',
  'Complete the booking',
  'Complete my booking',
  'Complete bookings',
  // Not an order word, but on the same line of the desktop's list: the name of a way to pay.
  'PayPal',
]

for (const words of ORDER_AND_BOOKING_WORDS) {
  test(`"${words}" asks on a site that is only Always allow`, () => {
    assert.deepEqual(press(words, ALWAYS_ALLOWED), { kind: 'sensitive', verdict: 'ask', gate: 'sensitive', reason: 'sensitive_action' })
  })
}

/** Words that sit next to an order or a booking and buy nothing. */
const NEAR_MISSES = [
  'Order history',
  'Booking details',
  'Sort order',
  'Reorder columns',
  'My orders',
  'Your bookings',
  'Placed orders',
  'Confirmed bookings',
  'Completed bookings',
  'Bookmark now',
  'Facebook now',
  'Confirm email',
  'Complete your profile',
]

for (const words of NEAR_MISSES) {
  test(`"${words}" stays an ordinary write, so Always allow covers it`, () => {
    assert.deepEqual(press(words, ALWAYS_ALLOWED), { kind: 'write', verdict: 'allow', gate: undefined, reason: 'write_granted' })
  })
}

for (const words of ['Place your order', 'Confirm order', 'Book now', 'Complete booking', 'Confirm booking']) {
  test(`"${words}" goes through on a trusted site with no question, as a payment there always did`, () => {
    assert.deepEqual(press(words, TRUSTED), { kind: 'sensitive', verdict: 'allow', gate: undefined, reason: 'trusted_site' })
  })
}

// ─── Through the host ──────────────────────────────────────────────────────

const PAGE = [
  '### Snapshot',
  '```yaml',
  '- button "Place your order" [ref=e2] [cursor=pointer]',
  '- button "Confirm booking" [ref=e3] [cursor=pointer]',
  '- link "Order history" [ref=e4] [cursor=pointer]',
  '```',
].join('\n')

/** The host with a fake engine. The owner answers each card with the next of `answers`, then with Deny. */
function startHost(answers: string[]) {
  const home = mkdtempSync(join(tmpdir(), 'order-words-'))
  const cards: Record<string, any>[] = []
  const answered = new Map<string, string>()
  const pressed: string[] = []
  let n = 0
  const gates = new GateKeeper({
    postCard: async (card: Record<string, any>) => {
      cards.push(card)
      answered.set(String(card.gateId), answers[cards.length - 1] ?? 'deny')
      return true
    },
    readGate: async (gateId: string) => ({ state: answered.has(gateId) ? 'answered' : 'unknown', choice: answered.get(gateId) ?? null }),
    randomBytes: (k: number) => Buffer.from(`${++n}`.padStart(k, 'g')),
    sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)),
    pollMs: 5,
  })
  const pool = new BrowserPool({
    agentRoot: join(home, '.bgos-agent'),
    createEngine: () => {
      let url = 'about:blank'
      return {
        alive: false,
        async start() {
          this.alive = true
        },
        pages: () => [{ url: () => url, title: async () => 'Page' }],
        async callTool(name: string, args: Record<string, any>) {
          if (name === 'browser_navigate') url = String(args.url)
          if (name === 'browser_click') pressed.push(String(args.target))
          return { content: [{ type: 'text', text: name === 'browser_snapshot' ? PAGE : `${name} ran` }] }
        },
        async stop() {
          this.alive = false
        },
      }
    },
  })
  const tools = ['browser_navigate', 'browser_snapshot', 'browser_click'].map((name) => ({ name, description: '', inputSchema: { type: 'object', properties: {} } }))
  const core: any = new BrowserHostCore({ pool, browserTools: tools, deviceLabel: 'box-1', gates })
  const call = (name: string, args: Record<string, unknown> = {}) => core.callTool({ assistantId: 900, principal: 'owner', assistantName: 'Atlas' }, name, args)
  const stop = async () => {
    await pool.stopAll()
    rmSync(home, { recursive: true, force: true })
  }
  return { cards, pressed, call, stop }
}

for (const [target, words] of [['e2', 'Place your order'], ['e3', 'Confirm booking']]) {
  test(`the host asks before a press on "${words}" after a real Always allow, though the agent only says "the blue button"`, async () => {
    const host = startHost(['always_allow', 'always_allow'])
    try {
      await host.call('browser_navigate', { url: `${SITE}/checkout-page` })
      await host.call('browser_snapshot')
      await host.call('browser_click', { target: 'e4', element: 'Order history' })
      assert.deepEqual(host.cards.map((card) => card.kind), ['navigate', 'write'], 'the owner answered Always allow to the site and to acting on it')
      await host.call('browser_click', { target: 'e4', element: 'Order history' })
      assert.equal(host.cards.length, 2, 'an ordinary press is covered from then on')

      const refused = await host.call('browser_click', { target, element: 'the blue button' })
      assert.equal(host.cards.length, 3, 'the order is asked about')
      assert.equal(host.cards[2].kind, 'sensitive')
      assert.deepEqual(host.cards[2].choices, ['allow_once', 'trust_site', 'deny'], 'Always allow is not offered for it')
      assert.equal(refused.isError, true, 'the owner said Deny')
      assert.deepEqual(host.pressed, ['e4', 'e4'], 'and the button was never pressed')
    } finally {
      await host.stop()
    }
  })
}

test('the host presses "Place your order" with no card once the owner trusted the site', async () => {
  const host = startHost(['trust_site'])
  try {
    await host.call('browser_navigate', { url: `${SITE}/checkout-page` })
    await host.call('browser_snapshot')
    const done = await host.call('browser_click', { target: 'e2', element: 'Place your order' })
    assert.notEqual(done.isError, true)
    assert.deepEqual(host.cards.map((card) => card.kind), ['navigate'], 'the one question was the site itself')
    assert.deepEqual(host.pressed, ['e2'])
  } finally {
    await host.stop()
  }
})
