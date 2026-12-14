/**
 * Ask once and wait, through the vendored shim. Ported from BGOS
 * agent-browser/__tests__/shim.ask-once.test.js to TypeScript and node:test;
 * the rig and the synthetic desktop are in test/helpers/ask-once-rig.ts.
 *
 * The desktop answers a request still waiting for the owner with gate_parked
 * once per attach window (90 s in production, 400 ms here). The agent tells
 * the owner once and sends ONE hoai_browser_wait_gate; the shim keeps that
 * one call open across the windows and the agent is woken once, by the
 * owner's answer. A cancel of that one call ends the wait, withdraws the
 * request, and a later answer runs nothing. The purchase is a fake step
 * counted in `orders`.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rig, textOf, until, wait, WINDOW_MS } from './helpers/ask-once-rig'

for (const relay of [false, true]) {
  const door = relay ? 'relay' : 'local'

  test(`${door}: one hoai_browser_wait_gate waits across the desktop's windows and wakes once, on the owner's answer`, { timeout: 30000 }, async (t) => {
    const r = await rig(t, { relay })
    assert.match(textOf(r.buy), /^says: .*shop\.example/m, 'the agent is handed the one sentence for the owner')
    assert.match(textOf(r.buy), /^says_ar: /m, 'and its Arabic')
    const waitId = 50
    r.client.send({ id: waitId, method: 'tools/call', params: { name: 'hoai_browser_wait_gate', arguments: { gate_id: r.gateId } } })
    // Idle across several attach windows: the agent's one call stays open and it sends nothing more.
    await until(() => r.desktop.attaches.length >= 3, () => `the shim re-attached ${r.desktop.attaches.length} times`, 15000)
    assert.equal(r.client.responses.some((msg) => msg.id === waitId), false, 'no gate_parked is handed back to the agent while the owner decides')
    assert.equal(r.client.sentByAgent.filter((m) => m.method === 'tools/call').length, 3, 'the agent\'s calls: open, the purchase, one wait')
    assert.equal(r.desktop.orders.length, 0, 'nothing ran while the owner decides')
    const choice = r.desktop.gate!.choices.find((c) => c !== 'deny')!
    assert.equal(r.desktop.answerGate(r.gateId!, choice), true)
    await until(() => r.client.responses.some((msg) => msg.id === waitId), 'the owner\'s answer wakes the agent')
    await wait(WINDOW_MS * 2)
    const woke = r.client.responses.filter((msg) => msg.id === waitId)
    assert.equal(woke.length, 1, 'woken once')
    assert.equal(!!woke[0].result?.isError, false, textOf(woke[0]))
    assert.match(textOf(woke[0]), /ordered \(1\)/, 'with the purchase\'s own result')
    assert.equal(r.desktop.orders.length, 1, 'one purchase')
  })

  test(`${door}: a cancel of the one wait ends it, withdraws the request, and a later answer runs nothing`, { timeout: 30000 }, async (t) => {
    const r = await rig(t, { relay })
    const waitId = 60
    r.client.send({ id: waitId, method: 'tools/call', params: { name: 'hoai_browser_wait_gate', arguments: { gate_id: r.gateId } } })
    await until(() => r.desktop.attaches.length >= 2, 'the shim waits for the owner', 15000)
    r.client.cancel(waitId)
    await until(() => !r.desktop.gate, 'the request is withdrawn', 10000)
    assert.equal(r.desktop.answerGate(r.gateId!, 'allow_once'), false, 'a late answer finds nothing')
    await wait(WINDOW_MS * 2)
    assert.equal(r.desktop.orders.length, 0, 'nothing ran')
    assert.equal(r.client.responses.some((msg) => msg.id === waitId), false, 'a cancelled call gets no reply')
  })
}
