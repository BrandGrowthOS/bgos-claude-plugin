/**
 * CENSUS: deliverToSession is the only way into the session, but for the
 * answers a question card returns as a tool result, which ask the same gate.
 *
 * Read from the syntax tree of server.ts, so a comment, a line break or a
 * variable changes nothing. Whatever can write to Claude Code (the MCP server
 * object, its notification method, its transport) may only be touched in the
 * places named below, in whatever shape: a call, an alias, a bind, a
 * destructuring, an index. Then the gate itself is run out of server.ts.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { parsePermissionChoice } from '../lib/permission-relay.ts'
import { askGate, type GateSubject, STARTING_LINE } from '../lib/session-gate.ts'

const ROOT = join(import.meta.dirname, '..')
const SERVER = readFileSync(join(ROOT, 'server.ts'), 'utf8')
const CARD = 'notifications/claude/channel'
/** The daemon's answer to a permission card: a yes or a no to a tool call that is waiting, no message. */
const PERMISSION = 'notifications/claude/channel/permission'
const SUBJECTS = ['message', 'tap', 'asked', 'only']
/** The statements that build the way out: the server, the holds around its notification method, and its transport.
 *  Each is there once. A new one here is a new way into the session, so it has to ask the gate. */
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
/** What turns the answers of a question card into words for the session. */
const ANSWERS = ['askResultRows', 'askWithdrawnText']

function above(node: ts.Node, match: (at: ts.Node) => boolean): ts.Node | undefined {
  let at: ts.Node | undefined = node.parent
  while (at && !match(at)) at = at.parent
  return at
}
const functionOf = (node: ts.Node): string => {
  const at = above(node, (up) => ts.isFunctionDeclaration(up) && !!up.name) as ts.FunctionDeclaration | undefined
  return at?.name?.text ?? ''
}
const calls = (node: ts.Node | undefined, name: string): boolean => !!node && ts.isCallExpression(node) && node.expression.getText() === name

/** Does every shape this options object can take say whose words the card carries? */
function namesItsSubject(node: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return namesItsSubject(node.expression)
  if (ts.isConditionalExpression(node)) return namesItsSubject(node.whenTrue) && namesItsSubject(node.whenFalse)
  return ts.isObjectLiteralExpression(node) && node.properties.some((property) =>
    ts.isSpreadAssignment(property) ? namesItsSubject(property.expression) : !!property.name && SUBJECTS.includes(property.name.getText()))
}

function census(source: string): { problems: string[]; deliveries: number } {
  const file = ts.createSourceFile('server.ts', source, ts.ScriptTarget.ES2022, true)
  const problems: string[] = []
  const found = PLACES.map(() => 0)
  let deliveries = 0
  let primitives = 0
  const report = (node: ts.Node, what: string): void => {
    problems.push(`server.ts:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${what}`)
  }
  const placeOf = (node: ts.Node): number => PLACES.findIndex((head) => node.getText().startsWith(head))
  const inPlace = (node: ts.Node): boolean => !!above(node, (at) => ts.isStatement(at) && placeOf(at) >= 0 && !(ts.isBlock(at) || ts.isFunctionDeclaration(at)))
  const isDeliverToSession = (node: ts.Node): boolean => calls(node, 'deliverToSession')
  let mainTransport: ts.Node | undefined

  /** `mcp.notification({ method: '...', ... })`, or the same past the holds, with that very method written down, and
   *  nothing that can replace it. */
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
    if (sendsOnly(node, PERMISSION) || (functionOf(node) === 'channelNotify' && sendsOnly(node, CARD))) return
    report(node, 'touches the way to Claude Code outside the named places')
  }

  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer?.getText() === 'new StdioServerTransport()') mainTransport = above(node, ts.isFunctionLike) ?? file
    ts.forEachChild(node, visit)
    if (ts.isStatement(node) && placeOf(node) >= 0 && !ts.isBlock(node)) found[placeOf(node)]!++
    // An index with the name written down is the same member.
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && DOOR_MEMBERS.includes(node.argumentExpression.text)) {
      return report(node, 'touches the way to Claude Code outside the named places')
    }
    // The method written down anywhere but in a comparison is a card about to be sent.
    if (ts.isStringLiteralLike(node) && node.text === CARD) {
      if (ts.isBinaryExpression(node.parent) && /^[!=]==$/.test(node.parent.operatorToken.getText())) return
      if (functionOf(node) !== 'channelNotify') return report(node, 'names the card method outside channelNotify')
      primitives++
      return
    }
    if (!ts.isIdentifier(node)) return
    const isMember = (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) || (ts.isBindingElement(node.parent) && (node.parent.propertyName ?? node.parent.name) === node)
    if (isMember ? DOOR_MEMBERS.includes(node.text) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.expression.getText() === 'mcp')
      : DOORS.includes(node.text) || (node.text === 'transport' && !!mainTransport && !!above(node, (at) => at === mainTransport))) return door(node)
    if (node.text === 'answers' && isMember) {
      const read = node.parent.parent
      const compared = ts.isElementAccessExpression(read) && ts.isBinaryExpression(read.parent) && read.parent.right.getText() === 'undefined'
      if (!compared && !calls(read, 'Object.keys')) report(node, "reads the owner's answers past the gate")
      return
    }
    if (ANSWERS.includes(node.text) && !ts.isImportSpecifier(node.parent)) {
      if (!above(node, (at) => calls(at, 'askAnswersResult') || isDeliverToSession(at))) report(node, "returns the owner's answers past the gate")
      return
    }
    if (node.text === 'channelNotify') {
      const direct = ts.isCallExpression(node.parent) && node.parent.expression === node && functionOf(node) === 'deliverToSession'
      if (!direct && !ts.isFunctionDeclaration(node.parent)) report(node, 'uses channelNotify past the gate')
      return
    }
    if (node.text === 'deliverToSession' && !ts.isFunctionDeclaration(node.parent)) {
      if (!ts.isCallExpression(node.parent) || node.parent.expression !== node) return report(node, 'passes the gate on as a value')
      deliveries++
      if (!node.parent.arguments[1] || !namesItsSubject(node.parent.arguments[1])) report(node, 'does not say whose words it carries')
    }
  }
  visit(file)
  if (primitives !== 1) problems.push(`the card method is written ${primitives} times in channelNotify, not once`)
  for (const [at, times] of found.entries()) if (times !== 1) problems.push(`"${PLACES[at]}" is there ${times} times, not once`)
  return { problems, deliveries }
}

test('nothing in server.ts reaches the session but through deliverToSession, and every delivery says whose words it carries', () => {
  const { problems, deliveries } = census(SERVER)
  assert.deepEqual(problems, [])
  assert.ok(deliveries >= 31,`found ${deliveries} deliveries`)
})

test('the census sees every way past the gate', () => {
  const touches = /outside the named places/
  const BUILT = "['notifications', 'claude', 'channel'].join('/')"
  for (const [planted, problem] of [
    ['channelNotify(() => null, {})', /past the gate/],
    ['const send = channelNotify', /past the gate/],
    ['const rail = { send: channelNotify }', /past the gate/],
    ['const send = deliverToSession', /as a value/],
    ['deliverToSession(() => null, {} as Delivery)', /does not say/],
    ['deliverToSession(() => null, { quiet: null } as unknown as Delivery)', /does not say/],
    ['deliverToSession(() => null, { ...(1 ? { only: "notice" } : {}) } as Delivery)', /does not say/],
    [`mcp.notification({ method: '${CARD}', params: { content: 'x' } })`, /outside channelNotify/],
    [`const METHOD = '${CARD}'; mcp.notification({ method: METHOD, params: {} })`, /outside channelNotify/],
    [`mcp.notification({ method: ${BUILT}, params: {} })`, touches],
    [`mcp.notification({ method: '${PERMISSION}', ...card })`, touches],
    [`mcp.notification({ method: '${PERMISSION}', ['method']: card.method })`, touches],
    ['sendMcpNotification(card)', touches],
    ['writeToClaudeCode(card)', touches],
    // The shapes the review of 52c16a98 got past the census that was here before.
    ['const send = mcp.notification.bind(mcp); await send({ method: card.method, params: {} } as any)', touches],
    ['const { notification: out } = mcp; await out({ method: card.method, params: {} } as any)', touches],
    [`(mcp as any)['notification']({ method: ${BUILT}, params: {} })`, touches],
    ['const forward = (notification: any) => mcp.notification(notification); await forward(card)', touches],
    [`const m = card.m || '${CARD}'; await (mcp as any).transport.send({ jsonrpc: '2.0', method: m })`, /outside channelNotify/],
    ["await (mcp as any).transport.send({ jsonrpc: '2.0', method: card.method, params: {} })", touches],
    ["return { content: [{ type: 'text', text: JSON.stringify(askResultRows(card), null, 2) }] }", /answers past the gate/],
    // And their neighbours.
    ['mcp?.notification?.({ method: card.method, params: {} } as any)', touches],
    [`(mcp as any)['notification']({ method: '${CARD}', params: {} })`, touches],
    [`await (mcp as any).transport.send({ jsonrpc: '2.0', method: '${CARD}', params: {} })`, touches],
    ['const server = mcp; server.notification(card)', touches],
    ['const server: any = { mcp }; server.mcp.request(card)', touches],
    ['card.server.notification(card)', touches],
    ['const { transport } = card.server; transport.send(card)', touches],
    ['card.extra.sendNotification(card)', touches],
    ['new StdioServerTransport().send(card)', touches],
    ['return askWithdrawnText({ ask: card, waitedSeconds: 1, withdrawn: 0 })', /answers past the gate/],
    ["return { content: [{ type: 'text', text: JSON.stringify(card.answers) }] }", /answers past the gate/],
    ["return card.answers['1'].freeText", /answers past the gate/],
  ] as const) {
    const { problems } = census(`${SERVER}\nasync function planted(card: any) { ${planted} }\n`)
    assert.ok(problems.some((line) => problem.test(line)), `${planted}\n${problems.join('\n')}`)
  }
  const besideTheTransport = SERVER.replace('await mcp.connect(transport)', '$&\n  helper(transport)')
  assert.match(census(besideTheTransport).problems.join('\n'), touches)
})

test('no other shipped file sends a card, except the lane of another person, which is its own process with no /new', () => {
  const senders: string[] = []
  const files = ['.', 'lib', 'bin', 'scripts'].flatMap((dir) => readdirSync(join(ROOT, dir))
    .filter((name) => /\.(ts|mjs|js)$/.test(name)).map((name) => join(dir, name)))
  assert.ok(files.includes('server.ts') && files.length > 100)
  for (const name of files) {
    const text = readFileSync(join(ROOT, name), 'utf8')
    if (/\.(notification|sendNotification)\??\.?\(|method:['"`]notifications\/claude\/channel['"`]/.test(text)) senders.push(name)
  }
  assert.deepEqual(senders.sort(), ['lane-server.ts', 'server.ts'])
  const lane = readFileSync(join(ROOT, 'lane-server.ts'), 'utf8')
  assert.equal(lane.match(/\.notification\(/g)?.length, 2, 'a message and a reaction')
  assert.doesNotMatch(lane, /owner-reset|ownerReset/)
})

// ── The gate, run out of server.ts ───────────────────────────────────────────

/** Top level functions of server.ts, by name, as they are written there. */
function cut(...names: string[]): string {
  const source = names.map((name) => {
    const start = SERVER.search(new RegExp(`^(async )?function ${name}\\(`, 'm'))
    assert.ok(start >= 0, name)
    return SERVER.slice(start, SERVER.indexOf('\n}\n', start) + 3)
  }).join('\n')
  return ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText
}

function rig() {
  const names = ['deliverToSession', 'channelNotify', 'turnAway', 'askAnswersResult']
  const world = { pending: false, provider: false, offline: false, settled: new Set<number>(), deleted: new Set<number>() }
  const sent: string[] = []
  const told: Array<[string, number | string]> = []
  /** The holds a card waits in behind the gate: a quiet turn, a scheduled run. */
  const chain: Array<() => void> = []
  const waitingCards = new Set<() => unknown>()
  let waits = false
  const bindings = {
    USER_ID: 'u1', STARTING_LINE, parsePermissionChoice, providerPeerIds: null, process: { env: {} }, log: () => {}, waitingCards,
    clearInbound: () => {}, pendingInbounds: new Map(), pendingPermissions: new Map([['abcde', {}]]),
    gateAnswer: (subject: GateSubject) => askGate(subject, { starting: world.pending, settled: (_chat, id) => world.settled.has(id) }),
    tellStarting: async ({ chatId, messageId }: { chatId: string; messageId: number }, { settle = true, peer = false } = {}) => {
      if (settle) world.settled.add(messageId)
      told.push([chatId, peer ? `peer ${messageId}` : messageId])
    },
    trackMessageOperation: (run: () => Promise<void>) => run(),
    otherProviderSender: (message: { guest?: boolean }) => (message.guest ? 'human' : null),
    isOtherProviderPeer: (id: string | null) => id === '99', hasProviderBridge: () => world.provider,
    humanMessageEdits: { isDeleted: ({ messageId }: { messageId: number }) => world.deleted.has(messageId) },
    settleMessage: (_chat: string, id: number) => { world.settled.add(id) },
    sendDaemonText: async (chat: string) => { told.push([chat, 'owner only']) },
    mcp: { notification: async ({ params }: { params: () => { content: string } | null }) => {
      if (waits) await new Promise<void>((resolve) => { chain.push(resolve) })
      if (world.offline) throw new Error('closed')
      const card = params()
      if (card) sent.push(card.content)
    } },
  }
  const run = new Function(...Object.keys(bindings), `${cut(...names)}\nreturn { ${names.join(', ')} }`)(...Object.values(bindings)) as {
    deliverToSession: (card: () => { content: string } | null, delivery: Record<string, unknown>) => Promise<void>
    askAnswersResult: (ask: unknown, answers: string) => { content: Array<{ text: string }> }
  }
  return { world, sent, told, chain, waitingCards, deliver: run.deliverToSession, askAnswersResult: run.askAnswersResult, wait: (on: boolean) => { waits = on } }
}
const message = (messageId: number, over = {}) => ({ message: { chatId: '501', messageId, payload: {}, fromHuman: true, ...over } })
const card = (content: string) => () => ({ content })
const unbuilt = () => assert.fail('a card that does not go must not be built') as never

test('one function applies the settled check, the deletion, the owner check and /new, for every kind of delivery', async () => {
  const { world, sent, told, waitingCards, deliver } = rig()
  world.settled.add(2)
  world.deleted.add(3)
  for (const id of [1, 2, 3]) await deliver(card(`message ${id}`), message(id))
  assert.deepEqual(sent, ['message 1'])
  assert.equal(waitingCards.size, 0)

  world.pending = true
  const answers: string[] = []
  await deliver(unbuilt, message(4))
  await deliver(unbuilt, message(1, { edit: true }))
  await deliver(unbuilt, { tap: { chatId: '501', messageId: 5 }, action: { chatId: '501', userId: 'u1' } })
  await deliver(unbuilt, message(7, { agentOrigin: { sourceAssistantId: 7 } }))
  await deliver(unbuilt, { asked: (line: string) => { answers.push(line) } })
  await assert.rejects(deliver(unbuilt, { only: 'notice' }), /fresh session/)
  assert.deepEqual(told, [['501', 4], ['501', 1], ['501', 5], ['501', 'peer 7']])
  assert.deepEqual(answers, [STARTING_LINE])
  await deliver(unbuilt, message(4))
  assert.equal(told.length, 4, 'the same message on another rail is not answered twice')
  await deliver(card('stop'), { only: 'stop' })
  assert.deepEqual(sent, ['message 1', 'stop'])

  for (const pending of [false, true]) {
    Object.assign(world, { pending, provider: true })
    told.length = 0
    await deliver(unbuilt, message(pending ? 8 : 6, { guest: true }))
    await deliver(unbuilt, { asked: () => assert.fail('a guest'), action: { chatId: '777', userId: 'guest' } })
    assert.deepEqual(told, [['501', 'owner only'], ['777', 'owner only']])
  }
  assert.ok(world.settled.has(6) && world.settled.has(8), 'a refused message is settled, so no restart hands it over')
  assert.equal(sent.length, 2)
})

test('two agents that are both starting do not answer each other, and a prompt is answered once', async () => {
  const { world, told, deliver } = rig()
  world.pending = true
  await deliver(unbuilt, message(1, { payload: { text: STARTING_LINE }, agentOrigin: { sourceAssistantId: 7 } }))
  await deliver(unbuilt, message(2, { payload: { text: 'yes abcde' } }))
  assert.deepEqual(told, [])
  assert.deepEqual([...world.settled], [1, 2])
  await deliver(unbuilt, message(3, { payload: { text: 'yes, please' } }))
  assert.deepEqual(told, [['501', 3]])
})

test('a card that waits behind the gate when /new comes in is answered at once, and never goes', async () => {
  for (const calledOff of [false, true]) {
    const { world, sent, told, chain, waitingCards, deliver, wait } = rig()
    wait(true)
    const going = deliver(unbuilt, message(1))
    const notice = deliver(unbuilt, { only: 'notice' })
    assert.equal(waitingCards.size, 1, 'nobody waits for an answer to a notice')
    world.pending = true
    for (const answer of [...waitingCards]) answer()
    assert.deepEqual(told, [['501', 1]], 'the hold can outlive this process, so nobody waits for it to end')
    world.pending = calledOff ? false : true
    if (calledOff) world.settled.clear()
    chain.shift()!()
    await going
    assert.deepEqual([sent, told.length, waitingCards.size], [[], 1, 0])
    if (!calledOff) {
      chain.shift()!()
      await assert.rejects(notice, /fresh session/)
    }
  }
})

test('a card that waits behind the gate while its message is settled never goes, and a failed send leaves nothing behind', async () => {
  const { world, sent, chain, waitingCards, deliver, wait } = rig()
  wait(true)
  const going = deliver(card('here is the code'), message(1))
  world.settled.add(1)
  chain.shift()!()
  await going
  assert.deepEqual(sent, [])
  wait(false)
  world.offline = true
  await assert.rejects(deliver(card('a question'), message(2)), /closed/)
  assert.equal(waitingCards.size, 0)
})

test('a /new put off at boot and decided by the next read turns nobody away once it is refused', () => {
  const world = { armed: false }
  const told: string[] = []
  const bindings = {
    ownerReset: { settled: () => false }, resetAuthority: () => world.armed, resetChatKind: () => 'main', judgeReset: () => 'stale',
    lockHeld: true, updateDrainMode: false, forwardedMessageIds: new Set(), watchReset: () => {}, log: () => {},
    trackMessageOperation: (run: () => void) => run(), postOwed: ({ outcome }: { outcome: string }) => { told.push(outcome) },
  }
  const { handleOwnerReset, ownerResetPending } = new Function(...Object.keys(bindings),
    `let deferredReset = null, resetHandoff = null\n${cut('handleOwnerReset', 'ownerResetPending')}\nreturn { handleOwnerReset, ownerResetPending }`,
  )(...Object.values(bindings)) as { handleOwnerReset: (chat: string, id: number, kind: string, sent: number) => void; ownerResetPending: () => boolean }
  assert.throws(() => handleOwnerReset('501', 1, 'owner_reset', 0), /not decided yet/)
  assert.equal(ownerResetPending(), true, 'nobody can tell yet which session gets the next message')
  world.armed = true
  handleOwnerReset('501', 1, 'owner_reset', 0)
  assert.equal(ownerResetPending(), false)
  assert.deepEqual(told, ['stale'])
})

test('the answers to a question card are a tool result only when the gate lets them go', () => {
  const { world, told, askAnswersResult } = rig()
  const ask = { chatId: '501', questions: [{ messageId: 11 }, { messageId: 12 }] }
  const text = () => askAnswersResult(ask, 'green').content[0]!.text
  assert.equal(text(), 'green')
  world.pending = true
  assert.match(text(), /fresh session is starting/)
  assert.match(text(), /fresh session is starting/)
  assert.deepEqual(told, [['501', 11]], 'the owner is told once')
})
