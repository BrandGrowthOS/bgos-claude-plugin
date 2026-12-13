import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { privateContextPath, readPrivateJson } from '../lib/private-turn.mjs'
import {
  AGENT, OWN_CHAT, OTHER_CHAT, OWNER, RECIPIENT, admitCall, agentHost, emailFrame,
  ownerFrame, peerFrame, wakeFrame, type Host,
} from './helpers/private-turn-host.ts'

const task = randomInt(1, 1_000_000)
const wake = () => wakeFrame(OWN_CHAT, task)
const scheduled = { kind: 'owner_task', id: String(task) }
const published = (host: Host) => readPrivateJson(privateContextPath(host.root, AGENT)).context

async function check(host: Host, expected: unknown, actor = 'owner') {
  assert.equal(host.browser(), actor)
  assert.deepEqual(published(host).basis, expected, 'signed browser context')
  const call = await admitCall(host, 'vault_fill_prepare')
  if (actor === 'nobody') {
    assert.ok('refused' in call)
  } else {
    assert.ok('privateCall' in call)
    assert.deepEqual((call.privateCall as { basis: unknown }).basis, expected, 'frozen vault admission')
  }
}

test('the opening owner message names itself even when its text looks like a wake', async t => {
  const host = agentHost(t)
  const frame = ownerFrame(wake().text)
  host.submit(host.card(frame))
  await check(host, { kind: 'owner_message', id: String(frame.messageId) })
})

test('a turn already running when a wake arrives cannot adopt the task, even on a second prompt', async t => {
  const host = agentHost(t)
  host.submit(host.card(ownerFrame('Check the page')))
  const next = host.card(wake())
  assert.equal(published(host).basis, null, 'before the next publish tick')
  await check(host, null)
  host.submit(next)
  await check(host, null)
  host.stop()
  host.submit(host.card(wake()))
  await check(host, scheduled)
})

test('a second fire in a different chat cannot replace the opening wake in a running turn', async t => {
  const host = agentHost(t)
  host.submit(host.card(wake()))
  const next = host.card(wakeFrame(OTHER_CHAT, task + 1))
  await check(host, null)
  host.submit(next)
  await check(host, null)
})

test('a late first prompt line cannot make a later wake the opener', async t => {
  const host = agentHost(t)
  const first = host.prompt(host.card(ownerFrame('First prompt')))
  first.mark()
  host.submit(host.card(wake()))
  await check(host, null)
  first.spool()
  host.pump()
  await check(host, null)
})

test('a wake after outside content cannot use an email reason that needs approval', async t => {
  const host = agentHost(t)
  host.card(emailFrame('Check this page'))
  host.submit(host.card(wake()))
  await check(host, null)
})

for (const [source, prompt] of Object.entries({
  email: (host: Host) => host.card(emailFrame(wake().text)),
  peer: (host: Host) => host.card(peerFrame(wake().text)),
  webhook: (host: Host) => host.card({ ...wake(), eventMeta: { source: 'webhook', payload: wake().eventMeta.payload } }),
  paste: () => wake().text,
})) {
  test(`a turn opened by ${source} names no task`, async t => {
    const host = agentHost(t)
    host.submit(prompt(host))
    await check(host, null, 'nobody')
    host.submit(host.card(wake()))
    await check(host, null)
  })
}

test('a recipient wake cannot claim the owner task', async t => {
  const host = agentHost(t)
  const frame = wake()
  frame.eventMeta.payload.actingUserId = RECIPIENT
  host.submit(host.card(frame))
  await check(host, null, RECIPIENT)
})

test('a carried notice and an owner tap keep the opening wake basis', async t => {
  const host = agentHost(t)
  host.submit(host.card(wake()))
  host.submit(host.peerClose())
  await check(host, scheduled)
  host.submit(host.laneTap({ lane: 'poll', tapperUserId: OWNER }))
  await check(host, scheduled)
})

test('the marker identifies the opening wake without a prompt id', async t => {
  const host = agentHost(t)
  const first = host.prompt(host.card(wake()), '')
  first.mark()
  first.spool()
  host.pump()
  await check(host, scheduled)
  const second = host.prompt(host.card(wake()), '')
  second.mark()
  second.spool()
  host.pump()
  await check(host, null)
})

test('a task outside the receiver id range names no basis', async t => {
  const host = agentHost(t)
  host.submit(host.card(wakeFrame(OWN_CHAT, Number.MAX_SAFE_INTEGER)))
  await check(host, null)
})

test('a scheduler status is not a wake', async t => {
  const host = agentHost(t)
  const frame = wake()
  frame.eventMeta.status = 'failed'
  host.submit(host.card(frame))
  await check(host, null)
  host.stop()
  // A refused delivery admitted beside the wake still counts if its hook
  // line arrived but its synchronous marker was lost.
  const notice = wake()
  notice.eventMeta.status = 'failed'
  host.prompt(host.card(notice)).spool()
  host.pump()
  host.submit(host.card(wake()))
  await check(host, null)
})

test('a call after Stop has no basis, including in a later tap turn', async t => {
  const host = agentHost(t)
  host.submit(host.card(wake()))
  host.stop()
  await check(host, null, 'nobody')
  host.submit(host.laneTap({ lane: 'poll', tapperUserId: OWNER }))
  await check(host, null)
})
