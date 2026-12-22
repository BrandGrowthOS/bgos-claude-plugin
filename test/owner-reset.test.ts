import assert from 'node:assert/strict'
import { test } from 'node:test'
import { supervisorFileBody } from '../bin/hoai-core.mjs'
import { ownerResets, RESET_REPLIES } from '../lib/owner-reset.ts'
import { SETTLED_PER_CHAT, settledStore } from '../lib/settled-store.ts'

const now = Date.now()
const dir = '/home/test/.bgos-agent/42'
const marker = dir + '/restart-requested.json'
const taken = dir + '/restart-requested.taken.json'
const pin = dir + '/session-id'
const pendingPin = dir + '/session-id.pending'
const ledger = dir + '/settled.json'
const supervisor = dir + '/supervisor.json'
const previous = '11111111-1111-4111-8111-111111111111'
const oldLauncher = JSON.stringify({ pid: 123, capabilities: ['relaunch'] })

function rig() {
  const files = new Map([[pin, previous], [supervisor, supervisorFileBody(123, new Date(now).toISOString())]])
  const deps = {
    home: '/home/test', assistantId: '42', sessionId: null as string | null, startedAt: () => now,
    alive: (pid: number): boolean => pid === 123,
    read: (path: string) => files.get(path) ?? null,
    write: (path: string, value: string) => !!files.set(path, value),
    remove: (path: string) => files.delete(path),
  }
  /** Each daemon reads the files again, as a restarted one does. */
  const daemon = (over: Partial<typeof deps> = {}) => {
    const all = { ...deps, ...over }
    return ownerResets({ ...all, store: settledStore(all) })
  }
  const owed = () => settledStore(deps).owed()
  const ask = (messageId = 901, { chatId = '501', sentDate = now as unknown, at = now, ...over }: Partial<typeof deps> & { chatId?: string; sentDate?: unknown; at?: number } = {}) =>
    daemon(over).request({ chatId, messageId, sentDate, now: at })
  const untouched = () => {
    assert.equal(files.get(pin), previous)
    assert.equal(files.has(marker), false)
    assert.equal(daemon().resume().floors.size, 0)
  }
  return { files, deps, daemon, ask, owed, untouched }
}

test('/new saves its verdict and the new pin before the launcher can read the marker, and runs once', () => {
  const { files, deps, daemon, ask } = rig()
  assert.equal(ask(901, { write: (path, value) => {
    if (path === marker) {
      assert.notEqual(files.get(pin), previous)
      assert.equal(daemon().settled('501', 901), true)
    }
    return deps.write(path, value)
  } }), 'restarting')
  assert.match(files.get(pin)!, /^[0-9a-f-]{36}$/)
  assert.equal(JSON.parse(files.get(marker)!).reason, 'owner_reset')
  files.delete(marker)
  const after = files.get(pin)
  for (const messageId of [901, 900]) {
    assert.equal(ask(messageId), 'duplicate')
    assert.equal(files.has(marker), false)
    assert.equal(files.get(pin), after)
  }
})

test('the history cutoff moves when the fresh session arms, and not a step earlier', () => {
  const { files, daemon, ask } = rig()
  ask()
  const held = { chatId: '501', messageId: 901, previousPin: previous, freshPin: files.get(pin)!, sessionId: null, at: now }
  const waits = (name: string, seen: ReturnType<ReturnType<typeof daemon>['resume']>) =>
    assert.deepEqual(seen, { handoff: held, floors: new Map() }, name)
  waits('the marker is still there', daemon().resume())
  files.set(taken, files.get(marker)!)
  files.delete(marker)
  waits('the launcher is ending claude', daemon().resume())
  files.delete(taken)
  waits('the daemon that asked re-arms', daemon({ startedAt: () => now - 1 }).resume())
  waits('a new daemon inside the old session', daemon({ sessionId: previous }).resume())
  waits('another session of the agent', daemon({ sessionId: 'another' }).resume())
  assert.deepEqual(daemon({ sessionId: held.freshPin }).resume(), { handoff: null, floors: new Map([['501', 901]]) })
  assert.deepEqual(daemon().resume(), { handoff: null, floors: new Map([['501', 901]]) }, 'and it stays moved')
})

test('only the session /new asked for confirms it, by its name, and every other one leaves the channel to it', () => {
  const [own, beside, minted] = ['2', '3', '4'].map((digit) => digit.repeat(8) + '-2222-4222-8222-222222222222')
  const start = (over: Record<string, unknown> = {}) => {
    const r = rig()
    r.ask(901, { sessionId: own, ...over })
    r.files.delete(marker)
    return r
  }
  const { files, daemon } = start()
  assert.deepEqual([own, previous, beside, files.get(pin)!].map((sessionId) => daemon({ sessionId }).awaitsAnother()), [false, false, true, false])
  for (const sessionId of [own!, previous, beside!]) assert.equal(daemon({ sessionId }).resume().handoff?.messageId, 901, sessionId)

  // The launcher can start it under another id, and says so in the pin, or in
  // the pending pin while that session has not proved it stays up.
  for (const [path, body] of [[pin, minted! + '\n'], [pendingPin, JSON.stringify({ sessionId: minted })]] as const) {
    const again = start()
    again.files.set(path, body)
    assert.equal(again.daemon({ sessionId: minted }).awaitsAnother(), false)
    assert.equal(again.daemon({ sessionId: beside }).awaitsAnother(), true)
    assert.equal(again.daemon({ sessionId: minted }).resume().handoff, null, path)
  }

  // A Claude Code that names no session: one that was open before is not it.
  const unnamed = start({ sessionId: null })
  assert.equal(unnamed.daemon({ startedAt: () => now - 1 }).awaitsAnother(), true)
  assert.equal(unnamed.daemon({ startedAt: () => now + 1 }).awaitsAnother(), false)
  assert.equal(unnamed.daemon({ startedAt: () => now + 1 }).resume().handoff, null)
  assert.equal(unnamed.daemon({ sessionId: beside }).awaitsAnother(), false, 'nothing is waited for any more')
})

test('what reached no session is settled and its line is owed in one write, for each message by itself', () => {
  const { daemon, ask, owed } = rig()
  ask()
  daemon().settle('501', 902, 'starting', { keep: true })
  daemon().settle('777', 77, 'starting', { keep: true, peer: true })
  daemon().owe({ chatId: '501', messageId: 880, outcome: 'starting' })
  daemon().cancel(daemon().handoff()!)
  assert.deepEqual(owed(), [
    { chatId: '501', messageId: 902, outcome: 'starting' }, { chatId: '777', messageId: 77, outcome: 'starting', peer: true },
    { chatId: '501', messageId: 880, outcome: 'starting' }, { chatId: '501', messageId: 901, outcome: 'cancelled' },
  ])
  assert.equal(RESET_REPLIES.starting, 'Starting a fresh session. Send that again in a moment.')
  assert.deepEqual([902, 880].map((id) => daemon().settled('501', id)), [true, true], 'a command up to the /new is settled with it')
  assert.equal(daemon().settled('777', 77), true)
})

test('calling a reset off withdraws it for good and gives the old session its pin back', () => {
  for (const stage of ['waiting', 'taken', 'gone']) {
    const { files, daemon, ask, untouched } = rig()
    ask()
    if (stage !== 'waiting') files.delete(marker)
    if (stage === 'taken') files.set(taken, '{}')
    const resets = daemon()
    assert.equal(resets.stage(), stage)
    assert.equal(resets.cancel(resets.handoff()!), true)
    assert.equal(files.has(taken), false)
    untouched()
    assert.equal(resets.handoff(), null)
    assert.equal(ask(), 'duplicate')
    assert.equal(ask(902), 'restarting', 'the owner can ask again')
  }
})

test('a launcher that moved in the same moment wins, and the reset is not called off', () => {
  for (const at of [marker, taken]) {
    const { files, daemon, ask } = rig()
    ask()
    files.delete(marker)
    files.set(at, JSON.stringify({ reason: 'owner_reset' }))
    const resets = daemon({ remove: () => false })
    assert.equal(resets.cancel(resets.handoff()!), false)
    assert.equal(resets.handoff()?.messageId, 901)
    assert.notEqual(files.get(pin), previous)
  }
})

test('calling a reset off leaves a restart someone else asked for', () => {
  const { files, daemon, ask } = rig()
  ask()
  const update = JSON.stringify({ requestedAt: 'later' })
  files.set(marker, update)
  const resets = daemon()
  assert.equal(resets.cancel(resets.handoff()!), true)
  assert.equal(files.get(marker), update)
  assert.equal(files.get(pin), previous)
})

test('a reset called off just before a crash is neither a fresh session nor held for again', () => {
  for (const sessionId of [null, previous]) {
    const { files, daemon, ask, untouched } = rig()
    ask()
    files.delete(marker)
    files.set(pin, previous) // the pin went back, the verdict did not reach the disk
    assert.deepEqual(daemon({ sessionId }).resume(), { handoff: null, floors: new Map() })
    untouched()
    assert.equal(ask(), 'duplicate')
  }
})

test('a stored refusal is final, moves nothing, and says nothing about another chat', () => {
  const { files, daemon, ask, untouched } = rig()
  assert.equal(daemon().settle('777', 905, 'refused'), true)
  assert.equal(daemon().settle('501', 900, 'unknown_chat'), true)
  untouched()
  assert.equal(ask(900), 'duplicate')
  assert.equal(ask(905, { chatId: '777' }), 'duplicate')
  untouched()
  assert.equal(ask(901), 'restarting', 'an older id than the guest, in the chat of the owner')
  assert.equal(files.has(marker), true)
})

test('a verdict that could not be saved is no verdict', () => {
  const { files, daemon, ask, untouched } = rig()
  const write = () => false
  assert.equal(daemon({ write }).settle('501', 901, 'refused'), false)
  assert.equal(ask(901, { write }), 'unsaved')
  files.set(supervisor, oldLauncher)
  assert.equal(ask(901, { write }), 'unsaved')
  untouched()
  assert.equal(daemon().settled('501', 901), false)
})

test('an older launcher refuses only the command it was asked, even across an immediate upgrade', () => {
  const { files, ask, untouched } = rig()
  const capable = files.get(supervisor)!
  files.set(supervisor, oldLauncher)
  assert.equal(ask(), 'upgrade_launcher')
  untouched()
  files.set(supervisor, capable)
  assert.equal(ask(901, { at: now + 1_000 }), 'duplicate')
  assert.equal(ask(902), 'restarting')
})

test('/new ignores old or undated replays and never repins without a live launcher', () => {
  const { ask, untouched } = rig()
  for (const [i, sentDate] of [null, 'bad date', now - 3600000].entries()) {
    assert.equal(ask(890 + i, { sentDate }), 'stale')
    assert.equal(ask(890 + i), 'duplicate')
  }
  assert.equal(ask(901, { alive: () => false }), 'no_launcher')
  untouched()
  assert.equal(ask(), 'duplicate', 'a refused reset cannot run when a launcher appears')
  untouched()
})

test('a failed write leaves no restart and the old pin, and what the owner was told stays true', () => {
  for (const [fail, outcome, again] of [
    [pin, 'failed', 'duplicate'], [marker, 'failed', 'duplicate'], [ledger, 'unsaved', 'restarting'],
  ] as const) {
    const { deps, daemon, ask, untouched } = rig()
    assert.equal(ask(901, { write: (path, body) => path !== fail && deps.write(path, body) }), outcome, fail)
    untouched()
    assert.equal(daemon().handoff(), null)
    assert.equal(ask(), again, fail)
  }
})

test('a later failed reset keeps the last cutoff and its pin', () => {
  const { files, deps, daemon, ask } = rig()
  ask()
  files.delete(marker)
  daemon().resume()
  const fresh = files.get(pin)
  assert.equal(ask(905, { write: (path, body) => path !== marker && deps.write(path, body) }), 'failed')
  assert.equal(files.get(pin), fresh)
  assert.deepEqual(daemon().resume(), { handoff: null, floors: new Map([['501', 901]]) })
})

test('the file stays small and still forgets no command', () => {
  const { files, daemon } = rig()
  const last = SETTLED_PER_CHAT + 50
  for (let id = 1; id <= last; id++) assert.equal(daemon().settle('777', id, 'refused'), true)
  assert.equal(Object.keys(JSON.parse(files.get(ledger)!).chats['777'].messages).length, SETTLED_PER_CHAT)
  for (const id of [1, 50, 51, last]) assert.equal(daemon().settled('777', id), true)
  assert.equal(daemon().settled('777', last + 1), false)
  assert.equal(daemon().settled('501', 1), false)
})

test('every verdict the sender must hear is owed from the write that saves it, and only the last one of a command', () => {
  const { files, daemon, ask, owed } = rig()
  const stale = { chatId: '501', messageId: 890, outcome: 'stale' }
  assert.equal(ask(890, { sentDate: now - 180_000 }), 'stale')
  assert.deepEqual(owed(), [stale])
  assert.equal(ask(891), 'restarting')
  assert.deepEqual(owed(), [stale, { chatId: '501', messageId: 891, outcome: 'restarting' }])
  daemon().cancel(daemon().handoff()!)
  daemon().settle('777', 905, 'refused')
  assert.deepEqual(owed(), [
    stale, { chatId: '501', messageId: 891, outcome: 'cancelled' }, { chatId: '777', messageId: 905, outcome: 'refused' },
  ])
  for (const { outcome } of owed()) assert.ok(RESET_REPLIES[outcome])
  assert.ok(files.get(ledger))
})

test('a cancel owed when the process died is owed by the next one, also when only the pin had gone back', () => {
  const { files, daemon, ask, owed } = rig()
  ask()
  files.delete(marker)
  files.set(pin, previous)
  daemon().resume()
  assert.deepEqual(owed(), [{ chatId: '501', messageId: 901, outcome: 'cancelled' }])
})

test('a /new too old to run is told so even when the disk took nothing', () => {
  const { daemon } = rig()
  const resets = daemon({ write: () => false })
  assert.equal(resets.request({ chatId: '501', messageId: 901, sentDate: now - 180_000, now }), 'stale')
  assert.equal(resets.settled('501', 901), true, 'this process does not ask again')
})

test('a broken file reads as empty and is written whole again', () => {
  for (const body of ['', '{', 'null', '[]', '{"chats":{"501":null,"x":{}},"handoff":{"chatId":"501"}}', '{"chats":7,"handoff":7}']) {
    const { files, daemon, ask } = rig()
    files.set(ledger, body)
    assert.equal(daemon().settled('501', 901), false)
    assert.deepEqual(daemon().resume(), { handoff: null, floors: new Map() })
    assert.equal(ask(), 'restarting')
  }
})
