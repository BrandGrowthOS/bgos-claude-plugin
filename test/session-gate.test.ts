/** THE GATE: what reaches the session, what never does, and what gets the line while a fresh one starts (lib/session-gate.ts). */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { askGate, type GateSubject, OWNER_STOP, ownWords, STARTING_LINE } from '../lib/session-gate.ts'

const settled = (chatId: string, messageId: number) => chatId === '501' && messageId === 2
const ask = (subject: GateSubject, starting: boolean) => askGate(subject, { starting, settled })
const row = (messageId: number, chatId = '501') => ({ chatId, messageId })
const words: GateSubject[] = [{ message: row(1) }, { message: { ...row(2), edit: true } }, { tap: row(1) }, { message: row(2, '777') }, { asked: () => {} }]

test('with nothing pending everything goes, and only what was settled does not', () => {
  for (const subject of [...words, { only: 'notice' }, { only: 'stop' }] as GateSubject[]) assert.equal(ask(subject, false), 'go')
  assert.equal(ask({ message: row(2) }, false), 'settled')
  assert.equal(ask({ tap: row(2) }, false), 'settled')
})

test('while a fresh session starts nothing goes but the owner\'s Stop', () => {
  for (const subject of [...words, { only: 'notice' }] as GateSubject[]) assert.equal(ask(subject, true), 'starting')
  assert.equal(ask({ only: 'stop' }, true), 'go')
  assert.equal(ask({ message: row(2) }, true), 'settled', 'a sign-in code is not answered twice')
  assert.equal(ask({ tap: row(2) }, true), 'settled')
})

test('a card says itself that it is a Stop, and no other card passes for one', () => {
  for (const event_type of ['stop_turn', 'mission_paused', 'mission_cleared']) assert.equal(ask(ownWords({ event_type }), true), 'go', event_type)
  for (const event_type of ['mission_started', 'mission_resumed', 'boot_hello', 'voice_task', '', undefined, ['stop_turn', 'x']]) {
    assert.deepEqual(ownWords({ event_type }), { only: 'notice' }, String(event_type))
  }
  assert.equal(ask(OWNER_STOP, true), 'go')
})

test('the line is the one the owner was promised, and nothing is written down for later', async () => {
  assert.equal(STARTING_LINE, 'Starting a fresh session. Send that again in a moment.')
  assert.deepEqual(Object.keys(await import('../lib/session-gate.ts')).sort(), ['OWNER_STOP', 'STARTING_LINE', 'askGate', 'ownWords'], 'no queue, no file, no replay')
})

// A delivery says whose words it carries, once. These lines fail the typecheck when the type lets another shape through.
// @ts-expect-error nothing is named
void ({} satisfies GateSubject)
// @ts-expect-error two are named
void ({ tap: row(1), only: 'notice' } satisfies GateSubject)
// @ts-expect-error one is named and left empty
void ({ message: undefined } satisfies GateSubject)
