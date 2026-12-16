/**
 * An agent never loops after its computer is switched to another Claude account (ACCTLOOP1).
 *
 * The owner's report (15 Dec 2026): after an account switch the agent was relaunched again and
 * again and never answered. Claude Code keeps a conversation with the account it began on. On
 * another one the resumed session comes up as usual, live footer and all, and refuses every turn:
 * "This session belongs to another account, so nothing was sent. ...". Nobody read those words, and
 * every relaunch, whoever asked for it, resumed the same pinned session and met the same refusal.
 *
 * These tests run the real launcher under the real expect, restarted as the service restarts it,
 * around a stand-in claude that refuses the way 2.1.347 does (test/helpers/account-switch-rig.ts).
 * No real login is read or changed. They skip where expect is missing (it never exists on Windows);
 * test/hoai-core.account-switch.test.ts covers the same decisions with a fake claude everywhere.
 *
 * Run: npx tsx --test test/account-switch-loop.test.ts
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'

import { expectBin } from './helpers/gate-expect'
import { OLD_SESSION, accountRig, until } from './helpers/account-switch-rig'

const SLOW = { timeout: 120_000 }
type Rig = ReturnType<typeof accountRig>

function ready(t: TestContext): boolean {
  if (expectBin && process.platform !== 'win32') return true
  assert.notEqual(process.env.HOAI_REQUIRE_EXPECT, '1', 'HOAI_REQUIRE_EXPECT=1 but expect is missing')
  t.skip('expect is not installed on this machine')
  return false
}

const shape = (rig: Rig) => rig.launches().map((l) => `${l.how} ${l.sessionId === OLD_SESSION ? 'old' : 'new'} ${l.refused ? 'refused' : 'works'}`)
const detail = (rig: Rig) => () => `launches: ${JSON.stringify(shape(rig))}\nstatus: ${rig.status()}\n${rig.output().slice(-3000)}`

/** The agent is asked to restart whenever it has not answered, as the watcher and the owner do, at most `times`. */
async function restartWhileSilent(rig: Rig, times: number, done: () => boolean): Promise<void> {
  for (let i = 0; i < times && !done(); i++) {
    const launched = rig.launches().length
    // Well past the gate block's own verdict on a start up screen (about 7 s here); the real ones wait minutes.
    const askAt = Date.now() + 15_000
    while (Date.now() < askAt && !done()) await new Promise((resolve) => setTimeout(resolve, 100))
    if (done()) return
    rig.askRestart()
    await until(() => done() || rig.launches().length > launched, 'the relaunch that was asked for', 20_000, detail(rig))
  }
}

test('live: the session refuses the first message after an account switch; the agent answers it from ONE new session on the current login, instead of every relaunch meeting the refusal again', SLOW, async (t) => {
  if (!ready(t)) return
  const rig = accountRig()
  t.after(rig.stop)
  rig.start()
  await until(() => rig.launches().length === 1, 'the first launch', 20_000, detail(rig))
  const message = rig.message()
  await restartWhileSilent(rig, 3, () => rig.answers().length > 0)
  await until(() => rig.answers().length > 0, 'an answer', 10_000, detail(rig))

  assert.deepEqual(shape(rig), ['resume old refused', 'create new works'], detail(rig)())
  const fresh = rig.launches()[1]!.sessionId
  assert.deepEqual(rig.answers(), [{ id: message, sessionId: fresh }])
  assert.equal(rig.pin(), fresh, 'the new session is the one every later launch resumes')
  assert.equal(rig.keys(), '', 'no key was ever sent to the refused session (THE ACCOUNT RULE)')
  // Nothing copied: the old conversation is still where it was, and no line of it is in the new one.
  const of = (id: string) => readFileSync(join(rig.transcripts, `${id}.jsonl`), 'utf8')
  assert.match(of(OLD_SESSION), /made on account one/)
  assert.doesNotMatch(of(fresh), /made on account one|belongs to another account/)
  assert.deepEqual(readdirSync(rig.transcripts).sort(), [`${OLD_SESSION}.jsonl`, `${fresh}.jsonl`].sort())
  assert.equal(rig.notice()?.outcome, 'fresh_started', 'and the owner is told, once')

  // A later restart resumes the new session, and it works.
  rig.askRestart()
  await until(() => rig.launches().length === 3, 'the later restart', 20_000, detail(rig))
  assert.deepEqual(shape(rig), ['resume old refused', 'create new works', 'resume new works'])
})

test('live: when the new session is refused too, the agent stops there and says so once: no third session, whoever restarts it', SLOW, async (t) => {
  if (!ready(t)) return
  const rig = accountRig({ refuseAll: true })
  t.after(rig.stop)
  rig.start()
  await until(() => rig.launches().length === 1, 'the first launch', 20_000, detail(rig))
  rig.message()
  await until(() => rig.launches().length === 2 && rig.notice()?.outcome === 'fresh_refused', 'the stop', 40_000, detail(rig))
  assert.deepEqual(shape(rig), ['resume old refused', 'create new refused'])
  assert.match(rig.status(), / outcome=account-refused /)
  const told = rig.notice()
  // Left alone, nothing is relaunched; asked to restart, it is the same new session, never a third.
  await new Promise((resolve) => setTimeout(resolve, 5_000))
  assert.equal(rig.launches().length, 2, detail(rig)())
  rig.askRestart()
  await until(() => rig.launches().length === 3, 'the restart that was asked for', 20_000, detail(rig))
  await until(() => / outcome=account-refused /.test(rig.status()), 'the same stop again', 20_000, detail(rig))
  assert.deepEqual(shape(rig), ['resume old refused', 'create new refused', 'resume new refused'])
  assert.deepEqual(rig.notice(), told, 'the same notice, not a second one')
  assert.equal(rig.keys(), '')
})

for (const [mode, what] of [['dialog', 'is the real 2.1.348 screen, after the development channels gate'], ['startup', 'stays on screen'],['startup-exit', 'is the last thing claude prints before it exits']] as const) {
  test(`start up: the refusal ${what}; the agent starts one new session on the current login and answers`, SLOW, async (t) => {
    if (!ready(t)) return
    const rig = accountRig({ mode })
    t.after(rig.stop)
    rig.message()
    rig.start()
    await restartWhileSilent(rig, 3, () => rig.answers().length > 0)
    await until(() => rig.answers().length > 0, 'an answer', 10_000, detail(rig))
    assert.deepEqual(shape(rig), ['resume old refused', 'create new works'], detail(rig)())
    assert.equal(rig.pin(), rig.launches()[1]!.sessionId)
    assert.equal(rig.notice()?.outcome, 'fresh_started')
    assert.equal(rig.keys(), '')
  })

  test(`start up: the refusal ${what} in the new session too; the agent is held after it, and the service starts nothing more`, SLOW, async (t) => {
    if (!ready(t)) return
    const rig = accountRig({ mode, refuseAll: true })
    t.after(rig.stop)
    rig.start()
    await until(() => / outcome=gate-held:account /.test(rig.status()) && !rig.childRunning(), 'the hold', 60_000, detail(rig))
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    assert.deepEqual(shape(rig), ['resume old refused', 'create new refused'], detail(rig)())
    assert.match(rig.status(), / outcome=gate-held:account why=gate-refused:account fresh=refused /)
    assert.equal(rig.starts(), 1, 'the service started hoai once')
    assert.equal(rig.notice()?.outcome, 'fresh_refused')
    assert.equal(rig.keys(), '')
  })
}

// -- ACCTLOOP2 --------------------------------------------------------------------------------------

test('start up: "Restart Claude Code to finish signing in.", with no login to compare; the same session is restarted once and then held, never replaced', SLOW, async (t) => {
  if (!ready(t)) return
  const rig = accountRig({ mode: 'startup', words: 'Restart Claude Code to finish signing in.', signedIn: 'one', refuseAll: true })
  writeFileSync(join(rig.home, '.claude.json'), '{}')
  t.after(rig.stop)
  rig.start()
  await until(() => / outcome=gate-held:account /.test(rig.status()) && !rig.childRunning(), 'the hold', 60_000, detail(rig))
  assert.deepEqual(shape(rig), ['resume old refused', 'resume old refused'], detail(rig)())
  assert.match(rig.status(), / why=gate-refused:account restarted=refused screen="Restart Claude Code to finish signing in\./)
  assert.equal(rig.pin(), OLD_SESSION)
  assert.equal(rig.notice()?.outcome, 'restart_refused')
  assert.equal(rig.keys(), '')
})

test('start up: switched back to the first account, the real 2.1.348 screen in the new session; the old conversation comes back', SLOW, async (t) => {
  if (!ready(t)) return
  const rig = accountRig({ mode: 'dialog' })
  t.after(rig.stop)
  rig.start()
  await until(() => rig.launches().length === 2, 'the new session', 40_000, detail(rig))
  rig.message()
  await until(() => rig.answers().length === 1, 'an answer from it', 20_000, detail(rig))
  rig.setLogin('one')
  rig.askRestart()
  await until(() => rig.launches().length === 4, 'the old conversation', 40_000, detail(rig))
  assert.deepEqual(shape(rig), ['resume old refused', 'create new works', 'resume new refused', 'resume old works'])
  assert.equal(rig.pin(), OLD_SESSION)
  assert.equal(rig.notice()?.outcome, 'earlier_resumed')
  assert.equal(rig.keys(), '')
})

test('--keep-alive with no terminal, the real 2.1.348 screen: one new session, which stays up and answers', SLOW, async (t) => {
  if (!ready(t)) return
  const rig = accountRig({ mode: 'dialog', keepAlive: true })
  t.after(rig.stop)
  rig.message()
  rig.start()
  await until(() => rig.answers().length > 0, 'an answer', 60_000, detail(rig))
  await new Promise((resolve) => setTimeout(resolve, 6_000))
  assert.deepEqual(shape(rig), ['resume old refused', 'create new works'], detail(rig)())
  assert.equal(rig.childRunning(), true)
  assert.equal(rig.notice()?.outcome, 'fresh_started')
  assert.equal(rig.keys(), '', 'the account screen got no key')
})

test('--keep-alive, the new session refused too: hoai stops there and says why, instead of relaunching for ever', SLOW, async (t) => {
  if (!ready(t)) return
  const rig = accountRig({ mode: 'dialog', keepAlive: true, refuseAll: true })
  t.after(rig.stop)
  rig.start()
  await until(() => !rig.childRunning(), 'the stop', 60_000, detail(rig))
  assert.deepEqual(shape(rig), ['resume old refused', 'create new refused'], detail(rig)())
  assert.match(rig.status(), / outcome=gate-held:account why=gate-refused:account fresh=refused screen="[^"]*Logged in as /)
  assert.equal(rig.notice()?.outcome, 'fresh_refused')
  assert.equal(rig.keys(), '')
})

test('a healthy session whose old conversation quotes the words, under a live footer the gate block does not know, is left running', SLOW, async (t) => {
  if (!ready(t)) return
  const quote = JSON.stringify({ type: 'user', timestamp: '2026-12-15T10:00:00Z', message: { role: 'user', content: 'It says: This session belongs to another account, so nothing was sent.' } })
  const rig = accountRig({ mode: 'quotes', signedIn: 'one', history: [quote] })
  t.after(rig.stop)
  rig.start()
  await until(() => rig.launches().length === 1, 'the launch', 20_000, detail(rig))
  // Past the block's own 12 s and the supervised wait.
  await new Promise((resolve) => setTimeout(resolve, 18_000))
  assert.deepEqual(shape(rig), ['resume old works'], detail(rig)())
  assert.match(rig.status(), / outcome=no-live-marker /)
  assert.equal(rig.pin(), OLD_SESSION)
  assert.equal(rig.notice(), null)
})
