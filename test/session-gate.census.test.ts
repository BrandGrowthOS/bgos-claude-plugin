/**
 * CENSUS: deliverToSession is the only way into the session.
 *
 * Read from the syntax tree of server.ts, so a comment, a line break or a
 * variable changes nothing. Four things fail it: another call or alias of
 * channelNotify, another card sent to the session by hand, a notification
 * whose method cannot be read, and a delivery that does not say what becomes
 * of it while /new is pending. Then the gate itself is run out of server.ts.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { sessionGate } from '../lib/session-gate.ts'

const ROOT = join(import.meta.dirname, '..')
const SERVER = readFileSync(join(ROOT, 'server.ts'), 'utf8')
const CARD = 'notifications/claude/channel'
/** The daemon's answer to a permission card: a yes or a no to a tool call that is waiting, no message. */
const PERMISSION = 'notifications/claude/channel/permission'
const HOLDS = ['message', 'tap', 'saved', 'only']

function functionOf(node: ts.Node): string {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) if (ts.isFunctionDeclaration(at) && at.name) return at.name.text
  return ''
}

/** Does every shape this options object can take name one of the four holds? */
function saysWhatWaits(node: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return saysWhatWaits(node.expression)
  if (ts.isConditionalExpression(node)) return saysWhatWaits(node.whenTrue) && saysWhatWaits(node.whenFalse)
  return ts.isObjectLiteralExpression(node) && node.properties.some((property) =>
    ts.isSpreadAssignment(property) ? saysWhatWaits(property.expression) : !!property.name && HOLDS.includes(property.name.getText()))
}

function census(source: string): { problems: string[]; deliveries: number } {
  const file = ts.createSourceFile('server.ts', source, ts.ScriptTarget.ES2022, true)
  const problems: string[] = []
  let deliveries = 0
  let primitives = 0
  const report = (node: ts.Node, what: string): void => {
    problems.push(`server.ts:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${what}`)
  }

  const visit = (node: ts.Node): void => {
    ts.forEachChild(node, visit)
    if (ts.isIdentifier(node) && node.text === 'channelNotify') {
      const called = ts.isCallExpression(node.parent) && node.parent.expression === node
      if (called && functionOf(node) === 'deliverToSession') return
      if (!ts.isFunctionDeclaration(node.parent)) report(node, 'uses channelNotify past the gate')
      return
    }
    if (ts.isIdentifier(node) && node.text === 'deliverToSession') {
      if (ts.isFunctionDeclaration(node.parent)) return
      if (!ts.isCallExpression(node.parent) || node.parent.expression !== node) return report(node, 'passes the gate on as a value')
      if (functionOf(node) === 'deliverToSession') return
      deliveries++
      if (!node.parent.arguments[1] || !saysWhatWaits(node.parent.arguments[1])) report(node, 'does not say what becomes of it while /new is pending')
      return
    }
    // The method written down anywhere but in a comparison is a card about to be sent.
    if (ts.isStringLiteralLike(node) && node.text === CARD) {
      if (ts.isBinaryExpression(node.parent)) return
      if (functionOf(node) !== 'channelNotify') return report(node, 'names the card method outside channelNotify')
      primitives++
      return
    }
    const sends = ts.isCallExpression(node) &&
      ((ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'notification') || node.expression.getText() === 'sendMcpNotification')
    if (!sends) return
    const sent = (node as ts.CallExpression).arguments[0]
    // The hold chain hands on the very notification it was given.
    if (sent && ts.isIdentifier(sent) && sent.text === 'notification') return
    let shape: ts.Expression | undefined = sent
    while (shape && ts.isAsExpression(shape)) shape = shape.expression
    const method = shape && ts.isObjectLiteralExpression(shape)
      ? shape.properties.find((property): property is ts.PropertyAssignment => ts.isPropertyAssignment(property) && property.name.getText() === 'method')?.initializer
      : undefined
    if (method && ts.isStringLiteralLike(method) && (method.text === PERMISSION || method.text === CARD)) return
    report(node, 'sends a notification whose method cannot be read')
  }
  visit(file)
  if (primitives !== 1) problems.push(`the card method is written ${primitives} times in channelNotify, not once`)
  return { problems, deliveries }
}

test('nothing in server.ts reaches the session but through deliverToSession, and every delivery says what becomes of it during /new', () => {
  const { problems, deliveries } = census(SERVER)
  assert.deepEqual(problems, [])
  assert.ok(deliveries >= 31, `found ${deliveries} deliveries`)
})

test('the census sees every way past the gate', () => {
  for (const [planted, problem] of [
    ['channelNotify(() => null, {})', /past the gate/],
    ['const send = channelNotify', /past the gate/],
    ['const rail = { send: channelNotify }', /past the gate/],
    ['const send = deliverToSession', /as a value/],
    ['deliverToSession(() => null, {} as Delivery)', /does not say/],
    ['deliverToSession(() => null, { quiet: null } as unknown as Delivery)', /does not say/],
    ['deliverToSession(() => null, { ...(1 ? { only: "session" } : {}) } as Delivery)', /does not say/],
    [`mcp.notification({ method: '${CARD}', params: { content: 'x' } })`, /outside channelNotify/],
    [`const METHOD = '${CARD}'; mcp.notification({ method: METHOD, params: {} })`, /outside channelNotify/],
    ["mcp.notification({ method: ['notifications', 'claude', 'channel'].join('/'), params: {} })", /cannot be read/],
    ['sendMcpNotification(card)', /cannot be read/],
  ] as const) {
    const { problems } = census(`${SERVER}\nasync function planted(card: any) { ${planted} }\n`)
    assert.ok(problems.some((line) => problem.test(line)), `${planted}\n${problems.join('\n')}`)
  }
})

test('no other shipped file sends a card, except the lane of another person, which is its own process with no /new', () => {
  const senders: string[] = []
  const files = ['.', 'lib', 'bin', 'scripts'].flatMap((dir) => readdirSync(join(ROOT, dir))
    .filter((name) => /\.(ts|mjs|js)$/.test(name)).map((name) => join(dir, name)))
  assert.ok(files.includes('server.ts') && files.length > 100)
  for (const name of files) {
    const text = readFileSync(join(ROOT, name), 'utf8')
    if (/\.notification\(|method: ['"`]notifications\/claude\/channel['"`]/.test(text)) senders.push(name)
  }
  assert.deepEqual(senders.sort(), ['lane-server.ts', 'server.ts'])
  const lane = readFileSync(join(ROOT, 'lane-server.ts'), 'utf8')
  assert.equal(lane.match(/\.notification\(/g)?.length, 2, 'a message and a reaction')
  assert.doesNotMatch(lane, /owner-reset|ownerReset/)
})

// ── The gate, run out of server.ts ───────────────────────────────────────────

function rig() {
  const start = SERVER.indexOf('async function deliverToSession(')
  const source = SERVER.slice(start, SERVER.indexOf('\n}\n', SERVER.indexOf('function channelNotify(', start)) + 3)
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText
  const world = { pending: false, provider: false, settled: new Set<number>(), deleted: new Set<number>() }
  const sent: string[] = []
  const told: string[] = []
  /** The holds a card waits in behind the gate: a quiet turn, a scheduled run. */
  const chain: Array<() => void> = []
  let waits = false
  const inputGate = sessionGate({
    home: '/home/test', assistantId: '42', read: () => null, write: () => true, now: () => 1, log: () => {},
    pending: () => world.pending, settled: (_chat, id) => world.settled.has(id),
  })
  const bindings = {
    inputGate, USER_ID: 'u1', providerPeerIds: null, process: { env: {} }, log: () => {}, clearInbound: () => {}, pendingInbounds: new Map(),
    otherProviderSender: (message: { guest?: boolean }) => (message.guest ? 'human' : null),
    isOtherProviderPeer: (id: string | null) => id === '99', hasProviderBridge: () => world.provider,
    humanMessageEdits: { isDeleted: ({ messageId }: { messageId: number }) => world.deleted.has(messageId) },
    settleMessage: (_chat: string, id: number) => { world.settled.add(id) },
    sendDaemonText: async (chat: string) => { told.push(chat) },
    mcp: { notification: async ({ params }: { params: () => { content: string } | null }) => {
      if (waits) await new Promise<void>((resolve) => { chain.push(resolve) })
      const card = params()
      if (card) sent.push(card.content)
    } },
  }
  const deliver = new Function(...Object.keys(bindings), `${js}\nreturn deliverToSession`)(...Object.values(bindings)) as
    (card: () => { content: string } | null, delivery: Record<string, unknown>) => Promise<void>
  return { world, sent, told, chain, inputGate, deliver, wait: (on: boolean) => { waits = on } }
}
const message = (messageId: number, over = {}) => ({ message: { chatId: '501', messageId, payload: {}, fromHuman: true, ...over } })
const card = (content: string) => () => ({ content })

test('one function applies the hold, the settled check, the deletion and the owner check, for every kind of delivery', async () => {
  const { world, sent, told, inputGate, deliver } = rig()
  world.settled.add(2)
  world.deleted.add(3)
  for (const id of [1, 2, 3]) await deliver(card(`message ${id}`), message(id))
  assert.deepEqual(sent, ['message 1'])

  world.pending = true
  const unbuilt = () => assert.fail('a held card must not be built') as never
  await deliver(unbuilt, message(4))
  await deliver(unbuilt, { tap: { chatId: '501', messageId: 5 }, action: { chatId: '501', userId: 'u1' } })
  await deliver(unbuilt, { saved: () => ({ content: 'a spoken question', meta: {} }) })
  await deliver(unbuilt, { only: 'session' })
  await assert.rejects(deliver(unbuilt, { only: 'now' }), /fresh session/)
  assert.equal(inputGate.held().length, 4)
  assert.ok(inputGate.held().every((item) => item.claimed))

  Object.assign(world, { pending: false, provider: true })
  await deliver(unbuilt, message(6, { guest: true }))
  await deliver(unbuilt, { saved: () => ({ content: '' }), action: { chatId: '777', userId: 'guest' } })
  assert.deepEqual(told, ['501', '777'])
  assert.equal(world.settled.has(6), true, 'a refused message is settled, so no restart hands it over')
  assert.deepEqual(sent, ['message 1'])
})

test('a card that is held as text keeps its author, so the owner check still knows a guest after a restart', async () => {
  const { world, sent, told, inputGate, deliver } = rig()
  Object.assign(world, { pending: true, provider: true })
  // The card of a meeting line names the owner's account, whoever wrote the line.
  const line = { content: 'a line', meta: { chat_id: '501', user_id: 'u1' } }
  const from = [{ guest: true }, { agentOrigin: { sourceAssistantId: 99 } }, { agentOrigin: { sourceAssistantId: 7 } }, {}]
  for (const [at, over] of from.entries()) await deliver(() => line, { ...message(at + 1, over), saved: () => line })
  const records = inputGate.held().map((item) => item.record!)
  assert.deepEqual(records.map((record) => 'author' in record ? record.author : null), [
    { other: 'human', assistantId: null }, { other: null, assistantId: '99' }, { other: null, assistantId: '7' }, null,
  ])
  world.pending = false
  for (const record of records) {
    await deliver(card(`line ${record.messageId}`), {
      ...message(record.messageId, { fromHuman: false }), saved: () => line,
      author: 'author' in record ? record.author : undefined, action: { chatId: '501', userId: 'u1' },
    })
  }
  assert.deepEqual(sent, ['line 3', 'line 4'])
  assert.deepEqual(told, ['501', '501'])
  assert.deepEqual([...world.settled], [1, 2])
})

test('a card that waits behind the gate when /new comes in is held, and goes out once /new is called off', async () => {
  const { world, sent, chain, inputGate, deliver, wait } = rig()
  wait(true)
  let built = 0
  const going = deliver(() => { built++; return { content: 'a question' } }, message(1))
  world.pending = true
  chain.shift()!()
  await going
  assert.equal(built, 0, 'nothing is recorded for a card that did not go')
  assert.deepEqual(sent, [])
  assert.equal(inputGate.held().length, 1)
  Object.assign(world, { pending: false })
  wait(false)
  await inputGate.release(inputGate.held()[0]!, inputGate.held()[0]!.again!)
  assert.deepEqual(sent, ['a question'])
  assert.deepEqual(inputGate.held(), [])
})

test('a card that waits behind the gate while its message is settled never goes', async () => {
  const { world, sent, chain, deliver, wait } = rig()
  wait(true)
  const going = deliver(card('here is the code'), message(1))
  world.settled.add(1)
  chain.shift()!()
  await going
  assert.deepEqual(sent, [])
})
