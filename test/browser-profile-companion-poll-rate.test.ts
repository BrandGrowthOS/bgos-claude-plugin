import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import os from 'node:os'
import path from 'node:path'
import { BrowserHost } from '../bin/hoai-browser-host.mjs'
import { AgentBrowserProfileCompanion } from '../lib/browser-profile-companion.mjs'

/**
 * THE SETUP QUESTION'S RATE. "Is anyone asking to set up a browser on this machine?" is nearly always
 * answered "no", so the host lets the server hold it instead of asking again on every tick.
 *
 * The real host timer, companion and HTTP client run here; only the server is a fake, and it holds an
 * empty answer the way HOAI does: for waitMs when the caller sends one, otherwise 5 s, and not at all
 * once the pairing has an agent endpoint.
 */
type Row = Record<string, any>
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)) }

async function rig(t: any, { enrolled = false, records = 0 } = {}) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_800_000_000_000 })
  const asked: Row[] = [], held = new Set<() => void>(), waiting: Row[] = [], aborted: Row[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.ok(url.endsWith('/endpoint-offers/pending'), url)
    const body = JSON.parse(String(options.body)), row = { at: Date.now(), body }
    asked.push(row)
    const hold = body.waitMs ?? (enrolled ? 0 : 5_000)
    if (!waiting.length && hold > 0) await new Promise<void>((resolve, reject) => {
      const done = () => { held.delete(done); clearTimeout(timer); resolve() }, timer = setTimeout(done, hold)
      held.add(done)
      options.signal!.addEventListener('abort', () => { if (!held.delete(done)) return; clearTimeout(timer); aborted.push(row); reject(new Error('aborted')) }, { once: true })
    })
    return new Response(JSON.stringify({ intents: waiting, truncated: false }), { status: 201 })
  })
  const socket: any = new EventEmitter(); socket.id = 'socket-a'; socket.connected = true; socket.disconnect = () => {}; socket.connect = () => {}
  const agentRoot = path.join(os.tmpdir(), `hoai-poll-rate-${randomUUID()}`)
  const steps: number[] = [], logs: string[] = []
  const host: any = new BrowserHost({
    agentRoot, env: {}, browserTools: [], createEngine: async () => { throw Error('no engine here') }, listDir: () => ['credentials-42.json'],
    readText: () => JSON.stringify({ backendUrl: 'https://hoai.test', pairingToken: 'synthetic', pairingId: 7, assistantId: 42 }), io: (() => socket) as any,
    createProfileCompanion: ((connection: any) => {
      const companion: any = new AgentBrowserProfileCompanion({ connection, agentRoot, deviceLabel: 'Fixture', keyStore: {}, stateStore: { loadAll: async () => [] }, loadBrowser: async () => ({}), createEngine: async () => ({}), createRelay: () => ({}), log: (line: string) => logs.push(line) } as any)
      for (let i = 0; i < records; i++) companion.records.set(`record-${i}`, { scope: { endpointId: `record-${i}`, assistantId: 42 }, engineTasks: new Set(), runtime: null })
      // A step talks to the server too, so it counts only if its client's one request slot is free.
      companion._step = async () => { if (companion.client.activity().pendingPhysicalOperations === 0) steps.push(Date.now()) }
      companion._dispose = async () => {}
      return companion
    }) as any,
  } as any).start()
  const companion: any = [...host.connections.values()].map((connection: any) => connection.profileCompanion)[0]
  let stopped = false
  const stop = async () => { if (stopped) return; stopped = true; const work = companion.stop(); await flush(); for (const done of [...held]) done(); await flush(); await work; clearInterval(host._profileTimer); clearInterval(host._rescanTimer); clearInterval(host._downloadsTimer) }
  t.after(stop)
  socket.emit('connect'); await flush()
  return {
    asked, steps, logs, held, aborted, companion, socket, stop,
    async run(ms: number, step = 100) { for (let passed = 0; passed < ms; passed += step) { t.mock.timers.tick(step); await flush() } },
    /** A person asks to set up a browser on this machine: the server wakes the question it holds. */
    offer() {
      waiting.push({ intentId: randomUUID(), profileId: randomUUID(), actingUserId: 'recipient', assistantId: 42, ownerUserId: 'machine-owner', pairingId: 7, requestNonce: 'a'.repeat(43), expiresAt: Date.now() + 290_000, state: 'pending', offer: null, acceptedEndpoint: null })
      for (const done of [...held]) done()
    },
  }
}

test('an idle machine asks at most 7 times in 2 minutes (it asked 20 times)', async t => {
  const f = await rig(t); await f.run(120_000)
  assert.ok(f.asked.length >= 2 && f.asked.length <= 7, `asked ${f.asked.length} times`)
})

test('a machine with a set up browser asks at most 13 times in 2 minutes (it asked 40 times) and still steps that browser every 6 s', async t => {
  const f = await rig(t, { enrolled: true, records: 1 }); await f.run(120_000)
  assert.ok(f.asked.length >= 2 && f.asked.length <= 13, `asked ${f.asked.length} times`)
  assert.ok(f.steps.length >= 20, `stepped ${f.steps.length} times`)
  for (let i = 1; i < f.steps.length; i++) assert.ok(f.steps[i] - f.steps[i - 1] <= 6_100, `a step came ${f.steps[i] - f.steps[i - 1]} ms after the last`)
})

for (const kind of [{ enrolled: false, records: 0 }, { enrolled: true, records: 1 }]) test(`a setup request reaches the machine at once while the question is held, and within 4 s at the worst moment (${kind.enrolled ? 'set up' : 'idle'})`, async t => {
  for (const after of [7_300, 24_900, 25_100, 27_900, 31_700]) await t.test(`made ${after} ms in`, async t => {
    const f = await rig(t, kind); await f.run(after)
    const made = Date.now(), wasHeld = f.held.size > 0
    f.offer(); await flush()
    while (!f.companion.candidates.size && Date.now() - made < 10_000) await f.run(100)
    assert.equal(f.companion.candidates.size, 1); const took = Date.now() - made
    assert.ok(took <= (wasHeld ? 0 : 4_000), `took ${took} ms, held ${wasHeld}`)
  })
})

test('stopping the host drops the held question instead of waiting for its answer, and leaves nothing behind', async t => {
  const f = await rig(t); await f.run(10_000); assert.equal(f.held.size, 1)
  const stopping = f.companion.stop().then(() => 'stopped'); await flush()
  assert.equal(await Promise.race([stopping, flush().then(() => 'still waiting')]), 'stopped')
  assert.deepEqual(f.companion.activity(), { activeProfiles: 0, pendingPhysicalOperations: 0, cleanupUnknown: false })
  assert.equal(f.logs.some(line => line.includes('unavailable')), false, f.logs.join('\n'))
})

test('a lost connection drops the held question, and the machine asks again on the next tick', async t => {
  const f = await rig(t); await f.run(10_000); const before = f.asked.length; assert.equal(f.held.size, 1)
  f.socket.emit('disconnect', 'transport close'); await flush(); assert.equal(f.aborted.length, 1)
  await f.run(2_000); assert.equal(f.asked.length, before + 1); assert.equal(f.held.size, 1)
  assert.equal(f.logs.some(line => line.includes('unavailable')), false, f.logs.join('\n'))
})
