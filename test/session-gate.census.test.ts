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
  // Notes that Claude Code is there, and sends nothing.
  'mcp.oninitialized = () => { sessionConnected = true }',
]
const DOORS = ['mcp', 'sendMcpNotification', 'writeToClaudeCode', 'StdioServerTransport']
const DOOR_MEMBERS = ['notification', 'transport', 'sendNotification', 'sendRequest']
/** What turns the answers of a question card into words for the session. */
const ANSWERS = ['askResultRows', 'askWithdrawnText']
const PAST = "returns the owner's answers past the gate"
const TYPES = 'types into the terminal past the gate, or starts a process that can'
const STOPS = 'calls it a Stop, which only lib/session-gate.ts may'
const WHOLE = 'hands a whole question card on, answers and all'
const OUTPUT = 'writes to standard output, which is the way to Claude Code'
/** Names that only these functions may use (a const of the file is named by itself): the other ways in, which the gate
 *  does not stand in front of by itself. Each was read. A new one here is a new way into the session. */
const USED_BY: Record<string, [string, ...string[]]> = {
  // The terminal. typeIntoSession asks the gate; what it is given to type is built here and nowhere else.
  typeIntoSession: [TYPES, 'pressSteerEscape', 'compactAsOwner', 'runGoalInjection'],
  runGoalInjection: [TYPES, 'clearNativeGoal', 'armNativeGoal'],
  armNativeGoal: [TYPES, 'applyMissionFrameToGoalLane'],
  pressSteerEscape: [TYPES, 'steerGate'],
  buildInterruptSteps: [TYPES, 'pressSteerEscape'],
  buildInjectionSteps: [TYPES, 'compactAsOwner', 'clearNativeGoal'],
  buildGoalSetInjectionSteps: [TYPES, 'armNativeGoal'],
  // Every process that is started: the sign-in, git, the lanes, the updater, the service. tmux is typeIntoSession,
  // tmuxTargetAlive, which only asks, and the model control, which asks otherInjectionBusy before each key.
  execFile: [TYPES, 'execFileAsync'],
  execFileAsync: [TYPES, 'typeIntoSession', 'tmuxTargetAlive', 'modelEffortControl', 'readClaudeAuthStatus', 'claudeHelpText',
    'threadLanes', 'groupSandboxWorksHere', 'isAlwaysOnInstalled', 'reconcileAlwaysOn'],
  spawnProcess: [TYPES, 'spawnLoginChild', 'updateRpc', 'actOnBrainFrame', 'startLaneSupervisor', 'onAssistantUnbound', 'main'],
  // What goes through while a fresh session starts: a goal that is cleared, a mission that is stopped, a Stop on a call.
  OWNER_STOP: [STOPS, 'clearNativeGoal', 'missionWords'],
  ownWords: [STOPS, 'voiceRpc'],
  missionWords: [STOPS, 'handleMissionEvent'],
  // The answers of a question card. The notes on a tool result wait themselves while a fresh session starts.
  buildAskAnsweredEvent: [PAST, 'announceCompleteAsks'],
  buildAskWithdrawnEvent: [PAST, 'askWithdrawnContent'],
  askWithdrawnContent: [PAST, 'withRetiredOwnAskNotes', 'sendAskWithdrawn'],
  retiredOwnNotes: [PAST, 'withRetiredOwnAskNotes'],
}
/** Tracker calls that give a whole card, and the functions a card may be given to. */
const CARDS = ['get', 'pending', 'completeUndelivered', 'retirable', 'register', 'retire', 'withdraw', 'takeRetiredOwn']
const CARD_READERS = ['readAskGroup', 'askCompleteResult', 'askAnswersResult', 'askResultRows', 'askReadIntervalMs', 'buildAskAnsweredEvent',
  'buildAskWithdrawnEvent', 'askWithdrawnContent', 'sendAskWithdrawn', 'askTracker.isOurs', 'askTracker.retiredBecause']
const STDOUT_PLACE = 'for (const pipe of [process.stdout, process.stderr]) {'

function above(node: ts.Node, match: (at: ts.Node) => boolean): ts.Node | undefined {
  let at: ts.Node | undefined = node.parent
  while (at && !match(at)) at = at.parent
  return at
}
/** The function a node is in, or else the const of the file it belongs to. */
const functionOf = (node: ts.Node): string => {
  const at = above(node, (up) => (ts.isFunctionDeclaration(up) && !!up.name) || (ts.isVariableStatement(up) && ts.isSourceFile(up.parent)))
  return !at ? '' : ts.isVariableStatement(at) ? at.declarationList.declarations[0]!.name.getText() : (at as ts.FunctionDeclaration).name!.text
}
const calls = (node: ts.Node | undefined, name: string): boolean => !!node && ts.isCallExpression(node) && node.expression.getText() === name
/** The name of a property, also one that is computed from a word. */
const nameOf = (name: ts.PropertyName | undefined): string =>
  !name ? '' : ts.isComputedPropertyName(name) ? (ts.isStringLiteralLike(name.expression) ? name.expression.text : '') : name.getText()

/** Does every shape this options object can take say whose words the card carries? A name for it has to be a const of
 *  the same function that does. */
function namesItsSubject(node: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return namesItsSubject(node.expression)
  if (ts.isConditionalExpression(node)) return namesItsSubject(node.whenTrue) && namesItsSubject(node.whenFalse)
  if (calls(node, 'ownWords') || calls(node, 'missionWords')) return true
  if (ts.isIdentifier(node)) {
    let found: ts.Expression | undefined
    const seek = (at: ts.Node): void => {
      if (ts.isVariableDeclaration(at) && at.name.getText() === node.text && at.initializer && (at.parent.flags & ts.NodeFlags.Const)) found = at.initializer
      else ts.forEachChild(at, seek)
    }
    const inside = above(node, ts.isFunctionDeclaration)
    if (inside) seek(inside)
    return !!found && !ts.isIdentifier(found) && namesItsSubject(found)
  }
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

  /** A card that has a name: read by its parts, asked whether it is there, or given to a function that is listed. */
  const followCard = (name: string, scope: ts.Node | undefined): void => {
    const seek = (at: ts.Node): void => {
      ts.forEachChild(at, seek)
      if (!ts.isIdentifier(at) || at.text !== name) return
      const up = at.parent
      if ((ts.isVariableDeclaration(up) || ts.isParameter(up)) && up.name === at) return
      if (ts.isPropertyAccessExpression(up) || ts.isQualifiedName(up) || ts.isPrefixUnaryExpression(up)) return
      if (ts.isCallExpression(up) && up.expression !== at && CARD_READERS.includes(up.expression.getText())) return
      if (ts.isShorthandPropertyAssignment(up) && calls(up.parent.parent, 'askWithdrawnText')) return
      report(at, WHOLE)
    }
    if (scope) seek(scope)
  }
  const card = (node: ts.Identifier): void => {
    const member = node.parent
    if (!ts.isPropertyAccessExpression(member) || member.expression !== node) {
      // Two places take the tracker itself, for the cards of this session that another one retired.
      if (!(ts.isPropertyAssignment(member) && ['tellRetiredOwnAsks', 'withRetiredOwnAskNotes'].includes(functionOf(node)))) report(node, WHOLE)
      return
    }
    if (!CARDS.includes(member.name.text)) return
    const call = member.parent
    const up = call.parent
    if (ts.isVariableDeclaration(up) && ts.isIdentifier(up.name)) return followCard(up.name.text, above(up, (at) => ts.isBlock(at) || ts.isCaseClause(at)))
    if (ts.isForOfStatement(up) && ts.isVariableDeclarationList(up.initializer)) return followCard(up.initializer.declarations[0]!.name.getText(), up.statement)
    const counted = ts.isPropertyAccessExpression(up) && (up.name.text === 'length' ||
      (up.name.text === 'filter' && ts.isPropertyAccessExpression(up.parent.parent) && up.parent.parent.name.text === 'length'))
    if (!counted && !ts.isExpressionStatement(up) && !ts.isPrefixUnaryExpression(up)) report(node, WHOLE)
  }

  /** The ways in that are no card: the terminal, a Stop that is none, a whole question card, standard output. */
  const otherWays = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      if (node.text === 'tmux' || node.text.includes('send-keys')) report(node, TYPES)
      if (/child_process$/.test(node.text) && node.parent.getText() !== "import { execFile, spawn as spawnProcess } from 'node:child_process'") report(node, TYPES)
      if (/^\/(dev\/(stdout|tty|fd\/1)|proc\/self\/fd\/1)$/.test(node.text)) report(node, OUTPUT)
      return
    }
    if (ts.isCallExpression(node) && node.arguments[0] && ts.isNumericLiteral(node.arguments[0]) && /(^|\.)(write|append)\w*$/.test(node.expression.getText())) report(node, OUTPUT)
    if (ts.isPropertyAssignment(node) && nameOf(node.name) === 'only' && node.initializer.getText() !== "'notice'") report(node, STOPS)
    if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'only') report(node, STOPS)
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && /([.]only|\[['"]only['"]\])$/.test(node.left.getText())) report(node, STOPS)
    if (ts.isParameter(node) && node.type?.getText() === 'PendingAsk' && ts.isFunctionLike(node.parent)) followCard(node.name.getText(), (node.parent as ts.FunctionDeclaration).body)
    if (!ts.isIdentifier(node) || above(node, (at) => ts.isImportDeclaration(at) || ts.isTypeNode(at))) return
    const up = node.parent
    if ((ts.isPropertyAccessExpression(up) && up.name === node) || (ts.isPropertyAssignment(up) && up.name === node)) return
    if (['console', 'globalThis', 'Bun', 'writeSync', 'createWriteStream', 'WriteStream'].includes(node.text)) report(node, OUTPUT)
    if (node.text === 'process') {
      const read = ts.isPropertyAccessExpression(up) && up.expression === node ? up.name.text
        : ts.isElementAccessExpression(up) && up.expression === node && ts.isStringLiteralLike(up.argumentExpression) ? up.argumentExpression.text : 'all of it'
      if (['stdout', 'all of it'].includes(read) && !above(node, (at) => ts.isForOfStatement(at) && at.getText().startsWith(STDOUT_PLACE))) report(node, OUTPUT)
    }
    if ((ts.isFunctionDeclaration(up) || ts.isVariableDeclaration(up)) && up.name === node) return
    if (node.text === 'askTracker') card(node)
    const [what, ...users] = Object.hasOwn(USED_BY, node.text) ? USED_BY[node.text]! : ['']
    if (what && !users.includes(functionOf(node))) report(node, what)
  }

  const visit = (node: ts.Node): void => {
    otherWays(node)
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
  const typing = /types into the terminal/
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
    // The six ways the review of 0bc24f1b got past it. Typed into the terminal:
    ["await runGoalInjection(buildGoalSetInjectionSteps(compactTarget!, card.text)!, 'set the goal')", typing],
    ["await execFileAsync('tmux', ['send-keys', '-t', compactTarget!.target, '-l', card.text])", typing],
    // called the owner's Stop:
    ["await deliverToSession(() => ({ content: card.text }), { only: 'stop' })", /calls it a Stop/],
    // the answers of a card, as a tool result:
    ["return { content: [{ type: 'text', text: JSON.stringify(askTracker.get(card.askId)) }] }", /whole question card/],
    ["return { content: [{ type: 'text', text: buildAskAnsweredEvent(card, { assistantId: '1' }).content }] }", /answers past the gate/],
    // and written to standard output, which is the transport.
    ["process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: card.method, params: card.params }) + '\\n')", /standard output/],
    // And theirs.
    ['await typeIntoSession(card.steps, card.whose)', typing],
    ["const type = runGoalInjection; await type(card.steps, 'x', card.whose)", typing],
    ['await armNativeGoal(card.command, card.chatId, true, card.whose)', typing],
    ['for (const step of buildInjectionSteps(compactTarget!, card.key)) await execFileAsync(step.argv[0]!, step.argv.slice(1))', typing],
    ['await execFileAsync(card.file, card.args)', typing],
    ['const run = execFileAsync; await run(card.file, card.args)', typing],
    ['spawnProcess(card.file, card.args)', typing],
    ["const { spawn } = await import('node:child_process'); spawn(card.file, card.args)", typing],
    ["await deliverToSession(() => ({ content: card.text }), { only: card.kind })", /calls it a Stop/],
    ["const only = 'stop'; await deliverToSession(() => ({ content: card.text }), { only })", /calls it a Stop/],
    ["await deliverToSession(() => ({ content: card.text }), { only: 'notice', ['only']: 'stop' })", /calls it a Stop/],
    ["await deliverToSession(() => ({ content: card.text }), ownWords({ event_type: 'stop_turn' }))", /calls it a Stop/],
    ['await deliverToSession(() => ({ content: card.text }), OWNER_STOP)', /calls it a Stop|does not say/],
    ['const ask = askTracker.get(card.askId); return { content: [{ type: "text", text: JSON.stringify(ask) }] }', /whole question card/],
    ['const kept = askTracker.get(card.askId); return { ...kept }', /whole question card/],
    ['return JSON.stringify(askTracker.pending())', /whole question card/],
    ['for (const ask of askTracker.completeUndelivered()) return JSON.stringify([ask])', /whole question card/],
    ['const tracker = askTracker; return JSON.stringify(tracker.get(card.askId))', /whole question card/],
    ["return { content: [{ type: 'text', text: askWithdrawnContent(card, 0, { toAsker: true })!.content }] }", /answers past the gate/],
    ['console.log(JSON.stringify(card))', /standard output/],
    ["process['stdout'].write(JSON.stringify(card))", /standard output/],
    ['const { stdout } = process; stdout.write(JSON.stringify(card))', /standard output/],
    ['const out = process; out.stdout.write(JSON.stringify(card))', /standard output/],
    ["writeFileSync('/dev/stdout', JSON.stringify(card))", /standard output/],
    ['writeFileSync(1, JSON.stringify(card))', /standard output/],
  ] as const) {
    const { problems } = census(`${SERVER}\nasync function planted(card: any) { ${planted} }\n`)
    assert.ok(problems.some((line) => problem.test(line)), `${planted}\n${problems.join('\n')}`)
  }
  // In the middle of the code that is allowed the most.
  for (const [there, planted, problem] of [
    ['await mcp.connect(transport)', '$&\n  helper(transport)', touches],
    ["return askCompleteResult(ask, ' within the wait')", "return { content: [{ type: 'text', text: JSON.stringify(ask) }] }", /whole question card/],
    [': ownWords(meta)),', ": { only: 'stop' }),", /calls it a Stop/],
    ['ownWords(meta)', 'OWNER_STOP', /calls it a Stop/],
    ["{ only: 'notice' }", "{ only: 'stop' }", /calls it a Stop/],
    ['for (const pipe of [process.stdout, process.stderr]) {', 'process.stdout.write(JSON.stringify(meta))\n  $&', /standard output/],
  ] as const) {
    assert.ok(SERVER.includes(there), there)
    assert.match(census(SERVER.replace(there, planted)).problems.join('\n'), problem, planted)
  }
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
  const names = ['deliverToSession', 'channelNotify', 'turnAway', 'askAnswersResult', 'typeIntoSession', 'mayType']
  /** What tmux was given, one entry for each key or line. */
  const typed: string[] = []
  const world = { pending: false, provider: false, offline: false, others: 0, settled: new Set<number>(), deleted: new Set<number>() }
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
    sleepMs: async () => {}, terminalIsOthers: () => world.others-- > 0, execFileAsync: async (_file: string, args: string[]) => { typed.push(args.join(' ')) },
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
    typeIntoSession: (steps: Array<{ argv: string[]; delayMsBefore: number }>, whose: Record<string, unknown>) => Promise<boolean>
  }
  return { ...run, world, sent, typed, told, chain, waitingCards, deliver: run.deliverToSession, wait: (on: boolean) => { waits = on } }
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

test('a line the daemon types asks the gate before its first key: none goes to a session that has let go, but for a Stop', async () => {
  const { world, typed, told, sent, typeIntoSession } = rig()
  const line = (words: string) => [{ argv: ['tmux', 'send-keys', words], delayMsBefore: 0 }, { argv: ['tmux', 'send-keys', 'Enter'], delayMsBefore: 1 }]
  const answers: string[] = []
  const asked = { asked: (words: string) => { answers.push(words) } }
  for (const whose of [asked, { only: 'notice' }, { only: 'stop' }]) assert.equal(await typeIntoSession(line('/goal Tidy'), whose), true)
  assert.equal(typed.length, 6, 'with no fresh session starting all of it is typed')
  assert.deepEqual(answers, [])

  world.pending = true
  typed.length = 0
  assert.equal(await typeIntoSession(line('/goal Tidy'), asked), false)
  assert.equal(await typeIntoSession(line('/compact'), { tap: { chatId: '501', messageId: 5 } }), false)
  assert.equal(await typeIntoSession(line('Escape'), { only: 'notice' }), false)
  assert.deepEqual(typed, [], 'the session that let go was typed into')
  assert.deepEqual([answers, told], [[STARTING_LINE], [['501', 5]]], 'whoever asked is told once, and the daemon tells nobody of its own')
  assert.equal(await typeIntoSession(line('/goal clear'), { only: 'stop' }), true)
  assert.deepEqual(typed, ['send-keys /goal clear', 'send-keys Enter'])
  assert.deepEqual(sent, [])

  Object.assign(world, { pending: false, others: 3 })
  typed.length = 0
  const typing = typeIntoSession(line('/goal Tidy'), asked)
  assert.deepEqual(typed, [], 'the old session still has the terminal')
  assert.equal(await typing, true)
  assert.equal(typed.length, 2)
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
  await deliver(unbuilt, message(4, { payload: { text: 'I will take the first part.' }, fromHuman: false, overheard: true }))
  assert.deepEqual([told.length, world.settled.has(4)], [1, true], 'what another agent only says to the room is dealt with and not answered')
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

test('a /new that nobody has decided turns nobody away, and only what is behind it in its own chat waits until it is answered', async () => {
  const world = { armed: false }
  const told: string[] = []
  const behindReset = [{ chatId: '501', deliver: () => { told.push('what came behind it') } }]
  const bindings = {
    ownerReset: { settled: () => false }, resetAuthority: () => world.armed, resetChatKind: () => 'main', judgeReset: () => 'stale',
    lockHeld: true, updateDrainMode: false, forwardedMessageIds: new Set(), watchReset: () => {}, log: () => {}, behindReset,
    trackMessageOperation: (run: () => void) => run(), postOwed: async ({ outcome }: { outcome: string }) => { told.push(outcome) },
  }
  const names = ['handleOwnerReset', 'ownerResetPending', 'waitsForReset', 'releaseBehindReset']
  const run = new Function(...Object.keys(bindings),
    `let deferredReset = null, resetHandoff = null, resetLetGo = false\n${cut(...names)}\nreturn { ${names.join(', ')} }`,
  )(...Object.values(bindings)) as {
    handleOwnerReset: (chat: string, id: number, kind: string, sent: number) => void
    ownerResetPending: () => boolean
    waitsForReset: (chat: string, id: number) => boolean
  }
  const waits = () => ([['501', 1], ['501', 5], ['501', 6], ['777', 6]] as const).map(([chat, id]) => run.waitsForReset(chat, id))
  assert.throws(() => run.handleOwnerReset('501', 4, 'reset_refused', 0), /not decided yet/)
  assert.deepEqual(waits(), [false, false, false, false], 'a guest holds nobody up')
  assert.throws(() => run.handleOwnerReset('501', 5, 'owner_reset', 0), /not decided yet/)
  assert.equal(run.ownerResetPending(), false, 'it may never start a session')
  assert.deepEqual(waits(), [false, false, true, false])
  world.armed = true
  run.handleOwnerReset('501', 5, 'owner_reset', 0)
  assert.deepEqual([run.ownerResetPending(), ...waits()], [false, false, false, false, false])
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(told, ['stale', 'what came behind it'])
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
