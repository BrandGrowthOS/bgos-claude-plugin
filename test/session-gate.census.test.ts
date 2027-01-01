/**
 * CENSUS: channelNotify is the only way a card reaches the session, so what it leaves out stays out.
 *
 * Read from the syntax tree of server.ts, so a comment, a line break or an alias changes nothing: whatever can write
 * to Claude Code (the MCP server object, its notification method, its transport) may only be touched in the places
 * named below. The owner's `/new` is built on another branch, whose census of this name covers its own gate as well
 * (deliverToSession, the terminal, the answers of a question card). When it lands, keep both sides.
 *
 * THEN THE GATE ITSELF IS RUN.
 * A SCHEDULED FIRE THAT ALREADY RAN IS NOT SENT AGAIN BY ANY LANE (feedback 6d1dfdb9, 2026-12-22).
 *
 * Restart recovery leaves such a fire out of its list (test/restart-recovery.test.ts). The socket, the stream replay
 * and the poll's own new rows can bring it too, and a card can wait minutes in the holds while its run ends. So the
 * one function every channel card goes through (server.ts channelNotify) asks the record again when it builds the card.
 *
 * channelNotify is run here as server.ts has it, lifted out of its source, over the REAL record on disk. Only what
 * belongs to the rest of the daemon is stood in for: the sender, the reply reminders, the delivery proof and the log.
 *
 * Run with: npx tsx --test test/session-gate.census.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'

import { createFireLedger } from '../lib/private-turn.mjs'
import { scratchDir } from './helpers/scratch-dirs.ts'

const SERVER = readFileSync(new URL('../server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const CHAT = '501'

// ── The census ───────────────────────────────────────────────────────────────

const ROOT = join(import.meta.dirname, '..')
const CARD = 'notifications/claude/channel'
/** The daemon's answer to a permission card: a yes or a no to a tool call that is waiting, no message. */
const PERMISSION = 'notifications/claude/channel/permission'
/** The statements that build the way out: the server, the holds around its notification method, and its transport.
 *  Each is there once. A new one here is a new way into the session, so it has to go through channelNotify. */
const PLACES = [
  'const mcp = new Server(',
  'pinChannelProtocolRevision(mcp)',
  'const sendMcpNotification = mcp.notification.bind(mcp)',
  'mcp.notification = ((notification: ',
  'mcp.notification = holdChannelCardsDuringGrantedRun(scheduleGrantRuns, mcp.notification.bind(mcp), {',
  'mcp.notification = holdChannelCardsDuringQuietTurn(quietTurns, mcp.notification.bind(mcp), {',
  'mcp.notification = holdChannelCardsWhileBusy(modelEffortControl, mcp.notification.bind(mcp), () => {',
  'const transport = new StdioServerTransport()',
  'const writeToClaudeCode = transport.send.bind(transport)',
  'transport.send = (...args: ',
  'await mcp.connect(transport)',
]
const DOORS = ['mcp', 'sendMcpNotification', 'writeToClaudeCode', 'StdioServerTransport']
const DOOR_MEMBERS = ['notification', 'transport', 'sendNotification', 'sendRequest']
const TOUCHES = 'touches the way to Claude Code outside the named places'

function above(node: ts.Node, match: (at: ts.Node) => boolean): ts.Node | undefined {
  let at: ts.Node | undefined = node.parent
  while (at && !match(at)) at = at.parent
  return at
}
const inChannelNotify = (node: ts.Node): boolean => !!above(node, (at) => ts.isFunctionDeclaration(at) && at.name?.text === 'channelNotify')

function census(source: string): { problems: string[]; cards: number } {
  const file = ts.createSourceFile('server.ts', source, ts.ScriptTarget.ES2022, true)
  const problems: string[] = []
  const found = PLACES.map(() => 0)
  let cards = 0
  let written = 0
  const report = (node: ts.Node, what: string): void => {
    problems.push(`server.ts:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${what}`)
  }
  const placeOf = (node: ts.Node): number => PLACES.findIndex((head) => node.getText().startsWith(head))
  const inPlace = (node: ts.Node): boolean => !!above(node, (at) => ts.isStatement(at) && !ts.isBlock(at) && !ts.isFunctionDeclaration(at) && placeOf(at) >= 0)
  let mainTransport: ts.Node | undefined

  /** `mcp.notification({ method: '...', ... })`, or the same past the holds, with that very method written down. A
   *  permission answer holds nothing but its params, so nothing can replace the method. */
  const sendsOnly = (node: ts.Node, method: string): boolean => {
    const sender = ts.isPropertyAccessExpression(node.parent) && node.parent.name.text === 'notification' ? node.parent : node
    const call = sender.parent
    if (!ts.isCallExpression(call) || call.expression !== sender || (sender === node && node.getText() !== 'sendMcpNotification')) return false
    let shape: ts.Expression | undefined = call.arguments[0]
    while (shape && ts.isAsExpression(shape)) shape = shape.expression
    if (!shape || !ts.isObjectLiteralExpression(shape)) return false
    const [first, ...rest] = shape.properties
    return !!first && ts.isPropertyAssignment(first) && first.name.getText() === 'method' && ts.isStringLiteralLike(first.initializer) && first.initializer.text === method &&
      (method === CARD || rest.every((property) => ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && property.name.text === 'params'))
  }
  const door = (node: ts.Node): void => {
    if (above(node, (at) => ts.isTypeNode(at) || ts.isImportDeclaration(at)) || inPlace(node)) return
    const member = node.parent
    const called = ts.isPropertyAccessExpression(member) && ts.isCallExpression(member.parent) && member.parent.expression === member
    if (called && ['setRequestHandler', 'setNotificationHandler'].includes(member.name.text)) return
    if (sendsOnly(node, PERMISSION) || (inChannelNotify(node) && sendsOnly(node, CARD))) return
    report(node, TOUCHES)
  }

  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer?.getText() === 'new StdioServerTransport()') mainTransport = above(node, ts.isFunctionLike) ?? file
    ts.forEachChild(node, visit)
    if (ts.isStatement(node) && !ts.isBlock(node) && placeOf(node) >= 0) found[placeOf(node)]!++
    // An index with the name written down is the same member.
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && DOOR_MEMBERS.includes(node.argumentExpression.text)) return report(node, TOUCHES)
    // The method written down anywhere but in a comparison is a card about to be sent.
    if (ts.isStringLiteralLike(node) && node.text === CARD) {
      if (ts.isBinaryExpression(node.parent) && /^[!=]==$/.test(node.parent.operatorToken.getText())) return
      if (!inChannelNotify(node)) return report(node, 'names the card method outside channelNotify')
      written++
      return
    }
    if (!ts.isIdentifier(node)) return
    if (node.text === 'channelNotify' && ts.isCallExpression(node.parent) && node.parent.expression === node) cards++
    const isMember = (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) || (ts.isBindingElement(node.parent) && (node.parent.propertyName ?? node.parent.name) === node)
    if (isMember ? DOOR_MEMBERS.includes(node.text) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.expression.getText() === 'mcp')
      : DOORS.includes(node.text) || (node.text === 'transport' && !!mainTransport && !!above(node, (at) => at === mainTransport))) door(node)
  }
  visit(file)
  if (written !== 1) problems.push(`the card method is written ${written} times in channelNotify, not once`)
  for (const [at, times] of found.entries()) if (times !== 1) problems.push(`"${PLACES[at]}" is there ${times} times, not once`)
  return { problems, cards }
}

test('nothing in server.ts reaches the session but through channelNotify', () => {
  const { problems, cards } = census(SERVER)
  assert.deepEqual(problems, [])
  assert.ok(cards >= 30, `found ${cards} cards`)
})

test('the census sees every way past the gate', () => {
  const touches = /outside the named places/
  const named = /outside channelNotify/
  const BUILT = "['notifications', 'claude', 'channel'].join('/')"
  for (const [planted, problem] of [
    [`mcp.notification({ method: '${CARD}', params: { content: 'x' } })`, named],
    [`const METHOD = '${CARD}'; mcp.notification({ method: METHOD, params: {} })`, named],
    [`mcp.notification({ method: ${BUILT}, params: {} })`, touches],
    [`mcp.notification({ method: '${PERMISSION}', ...card })`, touches],
    [`mcp.notification({ method: '${PERMISSION}', ['method']: card.method })`, touches],
    ['sendMcpNotification(card)', touches],
    ['writeToClaudeCode(card)', touches],
    ['const send = mcp.notification.bind(mcp); await send({ method: card.method, params: {} } as any)', touches],
    ['const { notification: out } = mcp; await out({ method: card.method, params: {} } as any)', touches],
    [`(mcp as any)['notification']({ method: ${BUILT}, params: {} })`, touches],
    ['mcp?.notification?.({ method: card.method, params: {} } as any)', touches],
    ["await (mcp as any).transport.send({ jsonrpc: '2.0', method: card.method, params: {} })", touches],
    ['const server = mcp; server.notification(card)', touches],
    ['const { transport } = card.server; transport.send(card)', touches],
    ['card.extra.sendNotification(card)', touches],
    ['new StdioServerTransport().send(card)', touches],
  ] as const) {
    const { problems } = census(`${SERVER}\nasync function planted(card: any) { ${planted} }\n`)
    assert.ok(problems.some((line) => problem.test(line)), `${planted}\n${problems.join('\n')}`)
  }
  assert.match(census(SERVER.replace('await mcp.connect(transport)', '$&\n  helper(transport)')).problems.join('\n'), touches)
})

test('no other shipped file sends a card, except the lane of another person, which is its own process', () => {
  const files = ['.', 'lib', 'bin', 'scripts'].flatMap((dir) => readdirSync(join(ROOT, dir))
    .filter((name) => /\.(ts|mjs|js)$/.test(name)).map((name) => join(dir, name)))
  assert.ok(files.includes('server.ts') && files.length > 100)
  const senders = files.filter((name) =>
    /\.(notification|sendNotification)\??\.?\(|method:['"`]notifications\/claude\/channel['"`]/.test(readFileSync(join(ROOT, name), 'utf8')))
  assert.deepEqual(senders.sort(), ['lane-server.ts', 'server.ts'])
})

// ── The gate, run out of server.ts ───────────────────────────────────────────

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
