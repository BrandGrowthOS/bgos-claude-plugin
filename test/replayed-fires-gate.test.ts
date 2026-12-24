/**
 * A SCHEDULED FIRE THAT ALREADY RAN IS NOT SENT AGAIN BY ANY LANE (feedback 6d1dfdb9, 2026-12-22).
 *
 * Restart recovery leaves such a fire out of its list (test/restart-recovery.test.ts). The socket, the stream replay
 * and the poll's own new rows can bring it too, and a card can wait minutes in the holds while its run ends. So the
 * one function every channel card goes through (server.ts channelNotify) asks the record again when it builds the card.
 *
 * channelNotify is run here as server.ts has it, lifted out of its source, over the REAL record on disk. Only what
 * belongs to the rest of the daemon is stood in for: the sender, the reply reminders, the delivery proof and the log.
 *
 * Run with: npx tsx --test test/replayed-fires-gate.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'

import { createFireLedger } from '../lib/private-turn.mjs'
import { scratchDir } from './helpers/scratch-dirs.ts'

const SERVER = readFileSync(new URL('../server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const CHAT = '501'

function gate(name: string) {
  const ledger = createFireLedger({ path: join(scratchDir(name), 'private-fires.json') })
  const sent: string[] = []
  const settled: number[] = []
  const cleared: string[] = []
  const logs: string[] = []
  const pendingInbounds = new Map<string, { messageId: number }>()
  /** Cards that wait in a hold, as in lib/quiet-turn.mjs: built only when they are let go. */
  const held: Array<() => void> = []
  const world = { hold: false }
  const daemon: Record<string, unknown> = {
    USER_ID: 'user_owner1',
    providerPeerIds: null,
    process: { env: {} },
    otherProviderSender: () => null,
    isOtherProviderPeer: () => false,
    hasProviderBridge: () => false,
    privateFires: ledger,
    pendingInbounds,
    clearInbound: (chatId: string) => { cleared.push(chatId); pendingInbounds.delete(chatId) },
    deliveryProof: { noteSettled: (id: number) => { settled.push(id) } },
    log: (line: string) => { logs.push(line) },
    mcp: {
      notification: async ({ params }: { params: () => { content: string } | null }) => {
        if (world.hold) await new Promise<void>((resolve) => { held.push(resolve) })
        const card = params()
        if (card) sent.push(card.content)
      },
    },
  }
  const start = SERVER.indexOf('\nfunction channelNotify(')
  assert.ok(start > 0, 'channelNotify exists in server.ts')
  const source = SERVER.slice(start + 1, SERVER.indexOf('\n}\n', start) + 3)
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText
  // eslint-disable-next-line no-new-func
  const channelNotify = new Function('daemon', `with (daemon) {\n${js}\nreturn channelNotify\n}`)(daemon) as
    (makeCard: () => { content: string } | null, options: { message: Record<string, unknown> }) => Promise<void>
  return {
    ledger, sent, settled, cleared, logs, pendingInbounds, world,
    letGo: () => { for (const go of held.splice(0)) go() },
    /** One card, and whether it was built: building it is what records a delivery in the private turn tracker. */
    async send(messageId: number, fireKey: string | null) {
      const message: Record<string, unknown> = { chatId: CHAT, messageId, payload: {}, fromHuman: false, fireKey }
      let built = false
      await channelNotify(() => { built = true; return { content: `card ${messageId}` } }, { message })
      return { built, refused: message.refused === true }
    },
  }
}

test('a fire whose run is over is not built or sent again; one cut off, one not known and a person still are', async () => {
  const g = gate('replayed-gate-over')
  g.ledger.record('native:ran')
  g.ledger.runsOver(['native:ran'])
  g.ledger.record('native:cut')
  assert.deepEqual(await g.send(1, 'native:ran'), { built: false, refused: true }, 'refused, so no reply is waited for')
  assert.deepEqual(await g.send(2, 'native:cut'), { built: true, refused: false })
  assert.deepEqual(await g.send(3, 'native:new'), { built: true, refused: false })
  assert.deepEqual(await g.send(4, 'owner:4'), { built: true, refused: false })
  assert.deepEqual(await g.send(5, null), { built: true, refused: false })
  assert.deepEqual(g.sent, ['card 2', 'card 3', 'card 4', 'card 5'])
  assert.equal(g.logs.filter((line) => /Scheduled fire not sent again: message 1 in chat 501 already ran/.test(line)).length, 1)
})

test('a second copy that waits in a hold while the run ends is not sent when it is let go', async () => {
  const g = gate('replayed-gate-held')
  g.ledger.record('native:busy')
  g.world.hold = true
  const waiting = g.send(1, 'native:busy')
  g.ledger.runsOver(['native:busy'])
  g.letGo()
  assert.deepEqual(await waiting, { built: false, refused: true })
  assert.deepEqual(g.sent, [])
})

test('a fire left out counts as dealt with: the delivery proof does not wait for it, and only its own reminder is cleared', async () => {
  const g = gate('replayed-gate-settled')
  g.ledger.record('native:ran')
  g.ledger.runsOver(['native:ran'])
  g.pendingInbounds.set(CHAT, { messageId: 1 })
  await g.send(1, 'native:ran')
  assert.deepEqual(g.settled, [1], 'or a healthy build is taken for one that does not deliver')
  assert.deepEqual(g.cleared, [CHAT])
  g.pendingInbounds.set(CHAT, { messageId: 9 })
  await g.send(1, 'native:ran')
  assert.deepEqual(g.cleared, [CHAT], 'the reminder of another message stays')
})

test('every lane that hands a stored message over names the fire it is', () => {
  for (const lane of ['pollMessage', 'streamMessage', 'wsMessage']) {
    const at = SERVER.indexOf(`const ${lane}: ChannelMessage = {`)
    assert.ok(at > 0, lane)
    assert.match(SERVER.slice(at, SERVER.indexOf('\n      }\n', at)), /fireKey: privateFireKey\(\{/, lane)
  }
})
