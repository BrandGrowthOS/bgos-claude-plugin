/**
 * Ask once and wait, second round. Ported from BGOS
 * agent-browser/__tests__/shim.ask-once.r2.test.js to TypeScript and
 * node:test; the rig and the synthetic desktop are in
 * test/helpers/ask-once-rig.ts. This rig can also hold one answer on its way
 * back to the shim, and its relay answers a repeated JSON-RPC id with the
 * call it already holds, as the real relay does.
 *
 *   - A cancel that lands while the desktop's "still waiting" answer to the
 *     shim's re-attach is on its way back names a request the desktop already
 *     finished. The shim then sends one last re-attach and cancels it, so the
 *     desktop withdraws the request, and a later Allow runs nothing.
 *   - Each re-attach has a fresh id (a relay that replays by id would hand an
 *     old answer back), the held wait runs beside the request queue (a ping is
 *     answered while it is held), and the hold has its own cap.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rig, textOf, until, wait, WINDOW_MS } from './helpers/ask-once-rig'

for (const relay of [false, true]) {
  test(`${relay ? 'relay' : 'local'}: a cancel while the desktop's still waiting answer is on its way back withdraws the request, and a later Allow runs nothing`, { timeout: 30000 }, async (t) => {
    const waitId = relay ? 70 : 80
    // Hold the desktop's answer to the shim's first re-attach on its way back to the shim.
    const r = await rig(t, { relay, hold: (m) => m.method === 'tools/call' && m.id === `n${waitId}:hoai-wait-1` })
    r.client.send({ id: waitId, method: 'tools/call', params: { name: 'hoai_browser_wait_gate', arguments: { gate_id: r.gateId } } })
    await r.held
    // The desktop has answered that re-attach and holds no waiter now; the agent cancels at this very moment.
    r.client.cancel(waitId)
    await wait(300)
    r.release()
    // Give the shim time to finish whatever it sends on a cancel; then the owner presses Allow.
    const end = Date.now() + 3000
    while (r.desktop.gate && Date.now() < end) await wait(25)
    assert.equal(r.desktop.answerGate(r.gateId!, 'allow_once'), false, 'a later Allow finds nothing: the request was withdrawn')
    await wait(WINDOW_MS * 2)
    assert.equal(r.desktop.orders.length, 0, 'nothing ran')
    assert.equal(r.client.responses.some((msg) => msg.id === waitId), false, 'a cancelled call gets no reply')
  })
}

test('relay: through a relay that replays a result by id, the one wait still waits across windows and wakes once', { timeout: 30000 }, async (t) => {
  const r = await rig(t, { relay: true })
  const waitId = 90
  r.client.send({ id: waitId, method: 'tools/call', params: { name: 'hoai_browser_wait_gate', arguments: { gate_id: r.gateId } } })
  // Each re-attach is a new call under a fresh id; an id used again would only get its old answer replayed.
  await until(() => r.desktop.attaches.length >= 3, () => `the desktop saw ${r.desktop.attaches.length} attaches`, 15000)
  const ids = r.seen.filter((m) => m.method === 'tools/call' && m.params?.name === 'hoai_browser_wait_gate').map((m) => m.id)
  assert.equal(new Set(ids).size, ids.length, `every re-attach has its own id: ${ids.join(', ')}`)
  assert.equal(r.client.responses.some((msg) => msg.id === waitId), false)
  assert.equal(r.desktop.answerGate(r.gateId!, r.desktop.gate!.choices.find((c) => c !== 'deny')!), true)
  await until(() => r.client.responses.some((msg) => msg.id === waitId), 'the owner\'s answer wakes the agent')
  const woke = r.client.responses.filter((msg) => msg.id === waitId)
  assert.equal(woke.length, 1)
  assert.match(textOf(woke[0]), /ordered \(1\)/)
  assert.equal(r.desktop.orders.length, 1)
})

test('local: while the one wait is held, a ping is answered at once: the wait runs beside the queue', { timeout: 30000 }, async (t) => {
  const r = await rig(t)
  const waitId = 91
  r.client.send({ id: waitId, method: 'tools/call', params: { name: 'hoai_browser_wait_gate', arguments: { gate_id: r.gateId } } })
  await until(() => r.desktop.attaches.length >= 2, 'the shim waits for the owner', 15000)
  r.client.send({ id: 92, method: 'ping', params: {} })
  await until(() => r.client.responses.some((msg) => msg.id === 92), 'the ping is not held behind the owner\'s answer', 2000)
  assert.equal(r.client.responses.some((msg) => msg.id === waitId), false, 'and the wait is still held')
})

test('local: the hold has its cap: past HOAI_GATE_WAIT_HOLD_MS the one wait hands back the still waiting answer', { timeout: 30000 }, async (t) => {
  const r = await rig(t, { env: { HOAI_GATE_WAIT_HOLD_MS: '1000' } })
  const waitId = 93
  const started = Date.now()
  r.client.send({ id: waitId, method: 'tools/call', params: { name: 'hoai_browser_wait_gate', arguments: { gate_id: r.gateId } } })
  await until(() => r.client.responses.some((msg) => msg.id === waitId), 'the capped wait answers', 8000)
  const took = Date.now() - started
  const answer = r.client.responses.find((msg) => msg.id === waitId)
  assert.ok(took >= 900, `held for the cap first (${took} ms)`)
  assert.match(textOf(answer), /^gate_parked: /m, textOf(answer))
  assert.match(textOf(answer), new RegExp(`^gateId: ${r.gateId}$`, 'm'))
  const seenAttaches = r.desktop.attaches.length
  await wait(WINDOW_MS * 2)
  assert.equal(r.desktop.attaches.length, seenAttaches, 'and the shim stops re-attaching')
  assert.equal(r.desktop.orders.length, 0)
})
