/**
 * The plugin's own answers to the owner's commands carry
 * `postedBy: 'command_answer'` (lib/connection-texts.ts).
 *
 * WHY. The server counts an assistant row with no mark as the agent answering,
 * and that ends the agent's "on its usage limit" line. The plugin answers some
 * commands itself (/status, /login, /compact, Stop, the model picker), so one
 * /login typed after a limit report hid that the agent was still stuck.
 *
 * AND THE OTHER WAY ROUND. A text that proves the agent works again must carry
 * no mark, or a recovered agent would go on reading as stuck. "Compaction
 * complete" is one: Claude wrote the summary, which a used up limit refuses.
 *
 * These run the real senders, cut out of server.ts, and look at the body they
 * post. test/connection-texts.test.ts holds the source level guards.
 *
 * Run: npx tsx --test test/command-answer-mark.test.ts
 */
import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import ts from 'typescript'

import * as connectionTexts from '../lib/connection-texts.ts'
import { evaluateCompactionOutcome } from '../lib/compact-confirm.ts'
import { runDaemonCommand } from '../lib/daemon-command-sender.ts'
import { STOP_TURN_CONFIRMATION } from '../lib/voice-rpc.ts'

const source = readFileSync(new URL('../server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

/** One top level function of server.ts, or nothing when it has no such function. */
function declaration(name: string, required = true): string {
  const start = source.search(new RegExp(`\\n(?:async )?function ${name}\\(`))
  if (start < 0 && !required) return ''
  assert.ok(start >= 0, `server.ts no longer has ${name}`)
  return source.slice(start, source.indexOf('\n}\n', start) + 3)
}

/** The arrow function behind `<name>: (chatId, text) =>`, as an expression. */
function chatSender(name: string): string {
  const head = `  ${name}: (chatId, text) =>\n`
  const at = source.indexOf(head)
  assert.ok(at >= 0, `server.ts no longer has the ${name} sender`)
  assert.equal(source.indexOf(head, at + 1), -1, `${name} is named twice`)
  const end = source.indexOf('\n    })', at)
  // Up to the line that closes the post, without the property's own comma.
  const lineEnd = source.indexOf('\n', end + 1)
  return source.slice(at + `  ${name}: `.length, lineEnd).replace(/,$/, '')
}

type Body = Record<string, unknown> & { text: string; postedBy?: string }

const OWNER = 'owner'
const ownerMessage = { sender: { userId: OWNER, relationship: 'owner' } }
const BOUNDARY_AT = '2026-01-01T00:00:10.000Z'

/** The daemon's real senders and its /compact work, over a recorded POST. */
function rig(options: { tmux?: boolean; tail?: string } = {}) {
  const bodies: Body[] = []
  let clock = Date.parse('2026-01-01T00:00:00.000Z')
  const FakeDate = class extends Date {
    constructor(at?: number) { super(at ?? clock) }
    static override now() { return clock }
  }
  const scope: Record<string, unknown> = {
    ...connectionTexts,
    bgosPost: async (path: string, body: Body) => {
      assert.equal(path, 'send-message')
      bodies.push(body)
      return { message: { id: 1000 + bodies.length } }
    },
    Date: FakeDate,
    ASSISTANT_ID: '42', USER_ID: OWNER,
    log: () => {}, peerDeliveryOf: () => 'forwarded',
    // The sign-in card: no chips are posted here (test/own-card-answer.test.ts drives those).
    LOGIN_METHOD_WINDOW_MS: 1, loginController: { phase: 'idle', methodOfferVersion: 0 },
    announcedClickIds: new Set(), recentButtonPrompts: new Map(),
    settleLoginMethodCard: () => {}, readOwnPostedCard: async () => {},
    // /compact
    runDaemonCommand,
    compactTarget: options.tmux ? { target: 'agent', source: 'test' } : null,
    modelEffortControl: { busy: false },
    steerGate: { pressDone: async () => {} },
    tmuxTargetAlive: async () => true,
    buildInjectionSteps: () => [],
    sleepMs: async (ms: number) => { clock += ms },
    execFileAsync: async () => ({}),
    sessionBinder: { readContextPct: () => 80, readBoundTail: () => options.tail ?? '' },
    evaluateCompactionOutcome, reportContextPct: () => {},
    COMPACT_CONFIRM_TIMEOUT_MS: 60_000, COMPACT_CONFIRM_POLL_MS: 5_000, COMPACT_TS_SLACK_MS: 5_000,
  }
  const js = ts.transpileModule([
    declaration('fmtPct'), declaration('sendDaemonText'), declaration('sendCompactionDone', false),
    declaration('sendConnectionNotice'), declaration('sendLoginText'),
    declaration('handleRemoteCompact'), declaration('compactAsOwner'), declaration('confirmCompaction'),
    `const stopConfirmation = ${chatSender('sendChatMessage')}`,
    `const pickerNote = ${chatSender('sendNote')}`,
  ].join('\n'), { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText
  const api = new Function(...Object.keys(scope), `let loginMethodCard = null; let compactInFlight = false;\n${js}\nreturn {
    sendDaemonText, sendConnectionNotice, sendLoginText, handleRemoteCompact, confirmCompaction, stopConfirmation, pickerNote,
  }`)(...Object.values(scope)) as Record<
    'sendDaemonText' | 'sendConnectionNotice' | 'sendLoginText' | 'handleRemoteCompact' | 'confirmCompaction' | 'stopConfirmation' | 'pickerNote',
    (...args: any[]) => Promise<unknown>
  >
  return { api, bodies }
}

/** Let the confirmation watcher, which nobody awaits, run to its end. */
const settle = async () => { for (let i = 0; i < 200; i++) await Promise.resolve() }

const onlyBody = (bodies: Body[]): Body => {
  assert.equal(bodies.length, 1)
  return bodies[0]!
}

test('the answer to /login carries the command answer mark', async () => {
  const { api, bodies } = rig()
  await api.sendLoginText('501', 'Signed in as someone.')
  assert.equal(onlyBody(bodies).postedBy, 'command_answer')
})

test('the answer to /status, and a refused command, carry the command answer mark', async () => {
  const { api, bodies } = rig()
  await api.sendDaemonText('501', 'Agent status')
  await api.handleRemoteCompact('502', { sender: { userId: 'guest', relationship: 'shared_recipient' } })
  assert.equal(bodies.length, 2)
  assert.match(bodies[1]!.text, /^\/compact was not run/)
  for (const body of bodies) assert.equal(body.postedBy, 'command_answer')
})

test('the Stop confirmation carries the command answer mark', async () => {
  const { api, bodies } = rig()
  await api.stopConfirmation('501', STOP_TURN_CONFIRMATION)
  assert.equal(onlyBody(bodies).text, STOP_TURN_CONFIRMATION)
  assert.equal(onlyBody(bodies).postedBy, 'command_answer')
})

test('the note after the owner switches the model carries the command answer mark', async () => {
  const { api, bodies } = rig()
  await api.pickerNote('501', 'Switched to Sonnet, effort high.')
  assert.equal(onlyBody(bodies).postedBy, 'command_answer')
})

test('/compact says it started, or that it could not, with the command answer mark', async () => {
  const cannot = rig()
  await cannot.api.handleRemoteCompact('501', ownerMessage)
  assert.match(onlyBody(cannot.bodies).text, /cannot compact remotely/)
  assert.equal(onlyBody(cannot.bodies).postedBy, 'command_answer')

  // No boundary ever comes, which is what a used up limit looks like.
  const stuck = rig({ tmux: true })
  await stuck.api.handleRemoteCompact('501', ownerMessage)
  await settle()
  assert.deepEqual(stuck.bodies.map((b) => b.text.split(/[ ,.]/)[0]), ['Compaction', 'I'])
  assert.match(stuck.bodies[1]!.text, /could not confirm/)
  for (const body of stuck.bodies) assert.equal(body.postedBy, 'command_answer')
})

test('"Compaction complete" carries no mark: Claude wrote the summary, so the agent works again', async () => {
  const { api, bodies } = rig({
    tail: JSON.stringify({ type: 'system', subtype: 'compact_boundary', timestamp: BOUNDARY_AT }),
  })
  await api.confirmCompaction('501', 80, Date.parse(BOUNDARY_AT) - 1)
  assert.match(onlyBody(bodies).text, /^Compaction complete/)
  assert.equal('postedBy' in onlyBody(bodies), false)
})

test('a text the plugin posts on its own initiative keeps its own mark', async () => {
  const { api, bodies } = rig()
  await api.sendConnectionNotice('501', 'Heads up')
  assert.equal(onlyBody(bodies).postedBy, 'connection')
})
