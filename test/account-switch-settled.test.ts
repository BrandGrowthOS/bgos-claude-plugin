/**
 * A refusal that is over never costs a healthy agent anything (ACCTLOOP4).
 *
 * Claude refused a message once, and the session has answered since. Claude paints that old refusal
 * again whenever it resumes the conversation, and when hoai does not see a live footer in time (one it
 * does not know, or one that comes late) the line looks like the start up screen: the healthy claude was
 * ended, and the agent was stopped or, with no login to compare, lost its conversation.
 *
 * The real launcher under the real expect, as in test/account-switch-loop.test.ts; a file of its own
 * because every one of these has to sit out the time in which the fault would show.
 *
 * Run: npx tsx --test test/account-switch-settled.test.ts
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'

import { expectBin } from './helpers/gate-expect'
import { OLD_SESSION, accountRig, until } from './helpers/account-switch-rig'

const SLOW = { timeout: 120_000 }
const BELONGS = 'This session belongs to another account, so nothing was sent. Send a message to choose which account to use.'
type Rig = ReturnType<typeof accountRig>

function ready(t: TestContext): boolean {
  if (expectBin && process.platform !== 'win32') return true
  assert.notEqual(process.env.HOAI_REQUIRE_EXPECT, '1', 'HOAI_REQUIRE_EXPECT=1 but expect is missing')
  t.skip('expect is not installed on this machine')
  return false
}

const shape = (rig: Rig) => rig.launches().map((l) => `${l.how} ${l.sessionId === OLD_SESSION ? 'old' : 'new'} ${l.refused ? 'refused' : 'works'}`)
const detail = (rig: Rig) => () => `launches: ${JSON.stringify(shape(rig))}\nstatus: ${rig.status()}\n${rig.output().slice(-3000)}`

const said = (at: string, over: Record<string, unknown>, model: string, text: string) =>
  JSON.stringify({ type: 'assistant', isSidechain: false, timestamp: at, ...over, message: { role: 'assistant', model, content: [{ type: 'text', text }] } })
const refusal = said('2026-11-01T10:00:00Z', { isApiErrorMessage: true, error: 'invalid_request' }, '<synthetic>', BELONGS)
const answer = said('2026-12-10T10:00:00Z', {}, 'claude-opus-5-5', 'months of work, long after the refusal')

for (const keepAlive of [false, true]) {
  for (const readable of [true, false]) {
    test(`${keepAlive ? '--keep-alive' : 'the service'}, ${readable ? 'the login unchanged' : 'no login to compare'}, a live footer hoai does not know: a refusal answered long ago leaves the healthy session running`, SLOW, async (t) => {
      if (!ready(t)) return
      const rig = accountRig({ mode: 'quotes', signedIn: 'one', history: [refusal, answer], keepAlive })
      if (!readable) writeFileSync(join(rig.home, '.claude.json'), '{}')
      t.after(rig.stop)
      rig.start()
      await until(() => rig.launches().length === 1, 'the launch', 20_000, detail(rig))
      // Past the block's own 12 s and the waits after it.
      await new Promise((resolve) => setTimeout(resolve, 18_000))
      assert.deepEqual(shape(rig), ['resume old works'], detail(rig)())
      assert.equal(rig.childRunning(), true)
      assert.equal(rig.pin(), OLD_SESSION)
      assert.equal(rig.notice(), null)
    })
  }
}

for (const keepAlive of [false, true]) {
  test(`${keepAlive ? '--keep-alive' : 'the service'}, the refusal is still the last word and the live footer unknown, but the session works again: it answers, and the same session stays up`, SLOW, async (t) => {
    if (!ready(t)) return
    const rig = accountRig({ mode: 'quotes', signedIn: 'one', history: [refusal], keepAlive })
    writeFileSync(join(rig.home, '.claude.json'), '{}')
    t.after(rig.stop)
    rig.message()
    rig.start()
    await until(() => rig.launches().length === 2, 'the launch after the mistaken screen', 30_000, detail(rig))
    await new Promise((resolve) => setTimeout(resolve, 18_000))
    assert.deepEqual(shape(rig), ['resume old works', 'resume old works'], detail(rig)())
    assert.equal(rig.answers().length, 1)
    assert.equal(rig.childRunning(), true)
    assert.equal(rig.pin(), OLD_SESSION)
    assert.equal(rig.notice(), null)
  })
}

test('a real switch in a conversation that quotes the words, claude exiting on the screen: the agent comes back in one new session', SLOW, async (t) => {
  if (!ready(t)) return
  const quote = JSON.stringify({ type: 'user', timestamp: '2026-12-15T10:00:00Z', message: { role: 'user', content: `It says: ${BELONGS}` } })
  const rig = accountRig({ mode: 'startup-exit', history: [quote] })
  t.after(rig.stop)
  rig.message()
  rig.start()
  await until(() => rig.answers().length > 0, 'an answer', 60_000, detail(rig))
  assert.deepEqual(shape(rig), ['resume old refused', 'resume old refused', 'resume old refused', 'create new works'], detail(rig)())
  assert.equal(rig.notice()?.outcome, 'fresh_started')
  assert.equal(rig.keys(), '')
})
