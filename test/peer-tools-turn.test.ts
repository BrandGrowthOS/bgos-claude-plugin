import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import ts from 'typescript'
import { PRIVATE_TOOL_MATCHER as preseedMatcher } from '../lib/claude-preseed.mjs'
import { messagesCallerHeaders } from '../lib/messages-caller-header.ts'
import { protectBackslashesForMarkdown } from '../lib/message-text.ts'
import { peerDeliveryOf } from '../lib/peer-closed-reply.ts'
import { rememberReturnedMessageId } from '../lib/poll-core.ts'
import { buildReachableChatsPath, summarizeReachableChats } from '../lib/reachable-chats.ts'
import { PRIVATE_TOOL_MATCHER, TURN_AWARE_REFUSAL, turnAwarePrivateTurn } from '../lib/private-turn.mjs'
import { AGENT, OWNER, OWN_CHAT, RECIPIENT, RECIPIENT_CHAT, SIDE_CHAT, agentHost, ownerFrame, peerFrame, recipientFrame, type Host } from './helpers/private-turn-host.ts'

const examples = {
  send_to_peer: { method: 'POST', path: 'peers/2/send', args: { target_assistant_id: 2, parent_message_id: 1, text: 'Hello' } },
  add_to_meeting: { method: 'POST', path: 'meetings/1/participants', args: { meeting_id: 1, assistant_id: 2 } },
  complete_peer_thread: { method: 'POST', path: 'peers/conversations/close', args: { peer_assistant_id: 2 } },
  peer_status: { method: 'GET', path: 'peers/2/status', args: { peer_assistant_id: 2 } },
  list_peers: { method: 'GET', path: 'peers', args: {} },
  list_chats: { method: 'GET', path: 'peers/reachable', args: {} },
  reply: { method: 'POST', path: 'send-message', args: { chat_id: String(SIDE_CHAT), text: 'Hello' } },
  meeting_reply: { method: 'POST', path: 'meetings/1/messages', args: { meeting_id: 1, text: 'Hello' } },
}
type Tool = keyof typeof examples

const source = ts.createSourceFile('server.ts', readFileSync('server.ts', 'utf8'), ts.ScriptTarget.Latest, true)
const registration = source.statements.find(s => s.getText(source).startsWith('mcp.setRequestHandler(CallToolRequestSchema,'))
assert.ok(registration && ts.isExpressionStatement(registration) && ts.isCallExpression(registration.expression))
const handler = registration.expression.arguments[1]!
const transports = source.statements.filter(s => ts.isFunctionDeclaration(s) && ['resolveAuthorizedChat', 'bgosPost', 'bgosPeerPost', 'bgosPeerGet'].includes(s.name?.text ?? ''))
const js = ts.transpileModule([...transports.map(s => s.getText(source)), `return ${handler.getText(source)}`].join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText

// Walk the installed code and scripts, including new, untracked helpers in a working copy.
function* sourceFiles(dir = '.'): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = dir === '.' ? entry.name : `${dir}/${entry.name}`
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && !['.git', 'docs', 'test'].includes(file)) yield* sourceFiles(file)
    } else if (entry.isFile() && (/\.(?:[cm]?[jt]sx?|sh|py|ps1|cmd|bat|vbs|tcl)$/.test(file) || (dir === 'bin' && !extname(file)))) {
      yield file
    }
  }
}

test('every peer and meeting request has a turn example or a named exception', () => {
  const expected = Object.entries(examples).map(([tool, { path }]) =>
    `server.ts ${tool} ${path.replace(/\/\d+/g, '/:id')}`)
  expected.push(
    // The builder returns the route used by list_chats above.
    'lib/reachable-chats.ts buildReachableChatsPath peers/reachable',
    // Finish the legacy parent-message thread.
    'server.ts complete_side_thread peers/threads/:id/complete',
    // reply also reaches an existing meeting by its chat.
    'server.ts reply meetings/:id/messages',
    // Background discovery refreshes the inbox, active meetings and seats.
    'server.ts discoverChats peers/inbox', 'server.ts discoverChats meetings', 'server.ts discoverSeatChats peers/seats',
    // Provider checks read the owner's directory without a turn's acting user.
    'server.ts discoverProviderPeers peers',
    // The lane notifier looks up the chat where it delivers its notice.
    'server.ts drainLaneEventsOnce.notifyPerson peers/inbox',
    // The separate person and group sessions reply to their delivered chat.
    'lane-server.ts callTool send-message', 'server.ts groupLanes.reply send-message',
    // The daemon sends its connection, login, settings and plan notices.
    'server.ts sendDaemonText send-message', 'server.ts sendConnectionNotice send-message',
    'server.ts sendLoginText send-message', 'server.ts modelEffortPicker.sendNote send-message',
    'server.ts postPlanVerifierLine send-message',
    // The voice session posts its own confirmation. Lane notices go to the associated person's chat.
    'server.ts voiceRpc.sendChatMessage send-message', 'server.ts drainLaneEventsOnce.notifyPerson send-message',
    'server.ts drainLaneEventsOnce.notifyOwner send-message', 'server.ts drainLaneEventsOnce.notify send-message',
  )
  const found: string[] = []
  const route = /(?:^|\/)((?:peers|meetings|peer-conversations?|send-message)(?:\/[^\s`'"?#]*)?)(?:[?#].*)?$/
  for (const file of sourceFiles()) {
    const text = readFileSync(file, 'utf8')
    if (!/peers|meetings|peer-conversation|send-message|buildReachableChatsPath/.test(text)) continue
    if (!/\.[cm]?[jt]sx?$/.test(file)) {
      for (const line of text.split('\n')) {
        if (!line.trimStart().startsWith('#') && /\b(?:(?:peers|meetings|peer-conversations?)\/|send-message\b)/.test(line)) found.push(`${file} ${line.trim()}`)
      }
      continue
    }
    const tree = file === 'server.ts' ? source : ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
    function visit(node: ts.Node, caller = '') {
      if (ts.isCaseClause(node) && ts.isStringLiteral(node.expression)) caller = node.expression.text
      if (ts.isFunctionDeclaration(node) && node.name) caller = node.name.text
      if (ts.isVariableDeclaration(node) && node.parent.parent.parent === tree) caller = node.name.getText(tree)
      if (ts.isPropertyAssignment(node) && ts.isArrowFunction(node.initializer)) caller += '.' + node.name.getText(tree)
      if (ts.isCallExpression(node) && node.arguments[0]?.getText(tree) === 'CallToolRequestSchema') caller = 'callTool'
      if (ts.isIdentifier(node) && node.text === 'buildReachableChatsPath' &&
          !ts.isFunctionDeclaration(node.parent) && !(ts.isImportSpecifier(node.parent) && !node.parent.propertyName)) {
        found.push(`${file} ${caller} peers/reachable`)
      }
      if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
        const value = ts.isTemplateExpression(node)
          ? node.head.text + node.templateSpans.map(span => ':id' + span.literal.text).join('')
          : node.text
        const match = !/\s/.test(value) && value.match(route)
        // Bare collection names can also be object fields and tool schema values.
        if (match && (value.includes('/') || ts.isCallExpression(node.parent) || ts.isReturnStatement(node.parent))) {
          if (value === 'peers' && ts.isCallExpression(node.parent)) {
            assert.ok(node.parent.arguments.length > 1, 'the peer directory request must pass its turn headers')
          }
          found.push(`${file} ${caller} ${match[1]}`)
        }
      }
      ts.forEachChild(node, child => visit(child, caller))
    }
    visit(tree)
  }
  assert.deepEqual(found.sort(), expected.sort())
})

type Request = { url: string; init: { method?: string; headers: Record<string, string>; body?: string } }
const sentDate = '2000-01-01T00:00:00.000Z'

type ChatOptions = { chat?: string; meeting?: boolean; group?: boolean; input?: Record<string, unknown> }

async function request(host: Host, name: Tool, afterAdmission?: () => void, options: ChatOptions = {}) {
  const { chat = String(SIDE_CHAT), meeting, group, input } = options
  const sent: Request[] = []
  // With no input of its own, a reply is the main agent's: it goes through the hook as the CLI runs it (no agent_id).
  const args = input ?? (name === 'reply' ? helperHook(host, 'PreToolUse', { ...examples.reply.args, chat_id: chat }, '') : examples[name].args)
  const bindings = {
    lockHeld: false,
    privateTurns: host.tracker, PRIVATE_MARKER_PATHS: host.markerPaths, USER_ID: OWNER, ASSISTANT_ID: AGENT,
    turnAwarePrivateTurn, channelLiveness: { live: true, markToolCall() {} },
    // make_assigned_image's switch is off by default, so its tool is null here.
    MAKE_ASSIGNED_IMAGE: 'make_assigned_image', assignedImageTool: null,
    decideToolAdmission: () => 'admit', restartDrainSnapshot() {}, updateDrainMode: false,
    trackMessageOperation: (run: () => Promise<unknown>) => { afterAdmission?.(); return run() },
    withRetiredOwnAskNotes: (result: unknown) => result,
    API_BASE: 'https://example.invalid', AUTH: {}, authHeaders: () => ({ 'X-BGOS-Pairing': 'fixture' }), messagesCallerHeaders,
    HTTP_TIMEOUT_MS: 1000, PEER_HTTP_TIMEOUT_MS: 1000,
    bgosCall: async (request: Request) => {
      sent.push(request)
      return { message: { id: 1 }, ...(chat === String(SIDE_CHAT) && { peerDelivery: { state: 'forwarded' } }) }
    },
    Date: class extends Date { constructor() { super(sentDate) } },
    protectBackslashesForMarkdown, peerDeliveryOf, mainChatIds: [String(OWN_CHAT), String(RECIPIENT_CHAT)],
    monitoredChatSet: new Set([chat]), knownSessionHandles: new Set(), sessionHandleByChat: new Map(),
    peerSideThreadChats: new Set([String(SIDE_CHAT)]), peerConvByChat: new Map(), closedPeerChats: new Set(),
    groupChatIds: new Set(group ? [chat] : []), meetingChatIds: new Set(meeting ? [chat] : []), meetingIdByChatId: new Map(meeting ? [[chat, 1]] : []),
    meetingContexts: new Map(), peerReplyRefusedChats: new Set(), pendingInbounds: new Map(), chatLastSeen: new Map(),
    usageTracker: { collect: () => null }, sessionBinder: { recordReplyMessageId() {} }, clearInbound() {}, reportContextPct() {},
    replyCardNudges: { forReply: () => null }, discoverChats() {}, peerReplyUnconfirmedResult: () => ({ isError: true }),
    buildReachableChatsPath, summarizeReachableChats,
    rememberReturnedMessageId, rememberForwarded() {}, deliveryProof: { noteSettled() {} }, log() {},
  }
  const call = new Function(...Object.keys(bindings), js)(...Object.values(bindings))
  const result = await call({ params: { name, arguments: args } }, { signal: new AbortController().signal })
  return { sent, result }
}

function expectRequest(name: Tool, { sent, result }: Awaited<ReturnType<typeof request>>, person?: string) {
  assert.ok(!result.isError, result.content[0].text)
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.url, `https://example.invalid/${examples[name].path}`)
  assert.equal(sent[0]!.init.method ?? 'GET', examples[name].method)
  assert.deepEqual(sent[0]!.init.headers, {
    ...(examples[name].method === 'POST' && { 'Content-Type': 'application/json' }),
    'X-BGOS-Pairing': 'fixture',
    ...(!['reply', 'meeting_reply'].includes(name) && { 'X-Caller-Assistant-Id': AGENT }),
    ...(person && { 'X-BGOS-Acting-User': person }),
  })
}

for (const name of Object.keys(examples) as Tool[]) {
  test(`${name} sends the person from the admitted turn`, async t => {
    const host = agentHost(t)
    host.submit(host.card(recipientFrame('Send an update')))
    const answer = await request(host, name, () => {
      host.stop()
      host.submit(host.card(ownerFrame('New request')))
    })
    expectRequest(name, answer, RECIPIENT)
  })

  for (const turn of ['owner', 'peer', 'no delivery'] as const) {
    test(`${name} sends no person header for ${turn}`, async t => {
      const host = agentHost(t)
      if (turn === 'owner') host.submit(host.card(ownerFrame('Send an update')))
      if (turn === 'peer') host.submit(host.card(peerFrame('Send an update')))
      if (turn === 'no delivery') host.submit('Send an update')
      expectRequest(name, await request(host, name))
    })
  }

  test(`${name} returns the mixed-turn refusal before sending`, async t => {
    const host = agentHost(t)
    host.submit(host.card(ownerFrame('Send an update')))
    host.card(recipientFrame('Another request'))
    const { sent, result } = await request(host, name)
    assert.equal(result.isError, true)
    assert.ok(String(result.content[0].text).startsWith(`${TURN_AWARE_REFUSAL} This turn counts as user_`), result.content[0].text)
    assert.deepEqual(sent, [])
  })

  test(`${name} matches both installed tool names`, () => {
    for (const matcher of [PRIVATE_TOOL_MATCHER, preseedMatcher]) {
      for (const prefix of ['mcp__bgos__', 'mcp__plugin_hoai_bgos__']) {
        assert.match(prefix + name, new RegExp(matcher))
        assert.doesNotMatch(prefix + name + '_more', new RegExp(matcher))
      }
    }
  })

  if (name === 'reply') continue
  for (const start of [ownerFrame, recipientFrame]) {
    test(`${name} checks a helper from ${start === ownerFrame ? 'the owner' : 'the recipient'} across turns`, t => {
      const host = agentHost(t)
      host.submit(host.card(start('Send an update')))
      const hook = (event: string) => spawnSync(process.execPath, ['bin/hoai-private-turn-hook.mjs'], {
        env: { ...process.env, BGOS_PLUGIN_STATE_DIR: host.root, CLAUDE_PROJECT_DIR: host.folder },
        input: JSON.stringify({
          hook_event_name: event, agent_id: 'helper', tool_name: `mcp__bgos__${name}`,
          session_id: host.session, cwd: host.folder, transcript_path: join(host.projectDir, `${host.session}.jsonl`),
        }),
        encoding: 'utf8',
      })
      assert.equal(hook('SubagentStart').status, 0)
      assert.equal(hook('PreToolUse').status, 0)
      host.stop()
      host.submit(host.card(ownerFrame('New request')))
      const refused = hook('PreToolUse')
      assert.equal(refused.status, 2, refused.stderr)
      assert.match(refused.stderr, /started in an earlier turn/)
    })
  }
}

for (const [label, frame, chat] of [
  ['owner to own chat', ownerFrame, OWN_CHAT],
  ['recipient to own chat', recipientFrame, RECIPIENT_CHAT],
  ['recipient to owner chat', recipientFrame, OWN_CHAT],
] as const) {
  test(`reply keeps the main chat request bytes for ${label}`, async t => {
    const host = agentHost(t)
    host.submit(host.card(frame('Send an update')))
    const answer = await request(host, 'reply', undefined, { chat: String(chat) })
    expectRequest('reply', answer)
    assert.equal(JSON.stringify(answer.sent[0]!.init.headers), '{"Content-Type":"application/json","X-BGOS-Pairing":"fixture"}')
    assert.equal(answer.sent[0]!.init.body, JSON.stringify({
      chatId: chat, assistantId: Number(AGENT), text: 'Hello', sender: 'assistant', sentDate,
      hasAttachment: false, isMixedAttachments: null, files: [], options: [],
    }))
  })
}

test('reply names the recipient for an unclassified chat and for a meeting chat', async t => {
  const host = agentHost(t)
  host.submit(host.card(recipientFrame('Send an update')))
  for (const meeting of [false, true]) {
    const { sent } = await request(host, 'reply', undefined, { chat: '3', meeting })
    assert.equal(sent.length, 1)
    assert.equal(sent[0]!.url, `https://example.invalid/${meeting ? 'meetings/1/messages' : 'send-message'}`)
    assert.equal(sent[0]!.init.headers['X-BGOS-Acting-User'], RECIPIENT)
  }
})

function helperHook(host: Host, event: 'SubagentStart' | 'PreToolUse', input: Record<string, unknown>, agentId = 'helper') {
  const hook = spawnSync(process.execPath, ['bin/hoai-private-turn-hook.mjs'], {
    env: { ...process.env, BGOS_PLUGIN_STATE_DIR: host.root, CLAUDE_PROJECT_DIR: host.folder },
    input: JSON.stringify({
      hook_event_name: event, agent_id: agentId, tool_name: 'mcp__bgos__reply', tool_input: input,
      session_id: host.session, cwd: host.folder, transcript_path: join(host.projectDir, `${host.session}.jsonl`),
    }),
    encoding: 'utf8',
  })
  assert.equal(hook.status, 0, hook.stderr)
  if (!hook.stdout.trim()) return input
  const { hookSpecificOutput } = JSON.parse(hook.stdout)
  assert.equal(hookSpecificOutput.hookEventName, 'PreToolUse')
  assert.equal(hookSpecificOutput.permissionDecision, undefined)
  return hookSpecificOutput.updatedInput ?? input
}

for (const [kind, chat, ordinary] of [
  ['peer', String(SIDE_CHAT), false], ['meeting', '3', false], ['unclassified', '4', false],
  ['main', String(OWN_CHAT), true], ['group', '5', true], ['group with a peer record', String(SIDE_CHAT), false],
] as const) {
  test(`an earlier helper replies in a ${kind} chat only if it is ordinary`, async t => {
    const host = agentHost(t)
    host.submit(host.card(recipientFrame('Send an update')))
    const args = { ...examples.reply.args, chat_id: chat }
    helperHook(host, 'SubagentStart', args)
    host.stop()
    host.submit('Continue')
    const input = helperHook(host, 'PreToolUse', args)
    const answer = await request(host, 'reply', undefined, { chat, input, meeting: kind === 'meeting', group: kind.startsWith('group') })
    if (ordinary) {
      expectRequest('reply', answer)
      assert.equal(answer.sent[0]!.init.body, JSON.stringify({
        chatId: Number(chat), assistantId: Number(AGENT), text: 'Hello', sender: 'assistant', sentDate,
        hasAttachment: false, isMixedAttachments: null, files: [], options: [],
      }))
    } else {
      assert.deepEqual(answer.sent, [])
      assert.equal(answer.result.isError, true)
      assert.match(answer.result.content[0].text, /started in an earlier turn/)
    }
  })
}

test('a side reply checks the helper turn at admission, including a Stop after the hook', async t => {
  const host = agentHost(t)
  host.submit(host.card(recipientFrame('Send an update')))
  const args = examples.reply.args
  helperHook(host, 'SubagentStart', args)
  const input = helperHook(host, 'PreToolUse', args)
  expectRequest('reply', await request(host, 'reply', undefined, { input }), RECIPIENT)
  const pending = helperHook(host, 'PreToolUse', args)
  host.stop()
  const { sent, result } = await request(host, 'reply', undefined, { input: pending })
  assert.deepEqual(sent, [])
  assert.match(result.content[0].text, /started in an earlier turn/)
})

async function expectHelperReplyRefused(host: Host, input: Record<string, unknown>) {
  const { sent, result } = await request(host, 'reply', undefined, { input })
  assert.equal(result.isError, true, 'the side reply must be refused')
  assert.match(result.content[0].text, /started in an earlier turn/)
  assert.deepEqual(sent, [])
}

test('an earlier helper is refused even when its reply input names the current helper', async t => {
  const host = agentHost(t)
  const args = examples.reply.args
  host.submit(host.card(recipientFrame('First request')))
  helperHook(host, 'SubagentStart', args, 'first')
  host.stop()
  host.submit(host.card(ownerFrame('Next request')))
  helperHook(host, 'SubagentStart', args, 'second')
  const current = helperHook(host, 'PreToolUse', args, 'second')
  expectRequest('reply', await request(host, 'reply', undefined, { input: current }))
  await expectHelperReplyRefused(host, helperHook(host, 'PreToolUse', current, 'first'))
})

test('a Stop line ends helper replies even when the turn marker stays live', async t => {
  const host = agentHost(t)
  host.submit(host.card(recipientFrame('Send an update')))
  helperHook(host, 'SubagentStart', examples.reply.args)
  const input = helperHook(host, 'PreToolUse', examples.reply.args)
  expectRequest('reply', await request(host, 'reply', undefined, { input }), RECIPIENT)

  const stop = host.stopping({ hook: false })
  stop.mark()
  stop.spool()
  host.pump()
  assert.equal(JSON.parse(readFileSync(host.markerPaths[0]!, 'utf8')).live, true)
  await expectHelperReplyRefused(host, input)
})

// The CLI runs a tool whose hook timed out, was killed or never started, with the input the model wrote: no mark.
for (const [kind, chat, ordinary] of [
  ['peer', String(SIDE_CHAT), false], ['meeting', '3', false], ['unclassified', '4', false],
  ['main', String(OWN_CHAT), true], ['group', '5', true],
] as const) {
  test(`a reply with no mark in a ${kind} chat is ${ordinary ? 'sent as before' : "refused, never read as the agent's own"}`, async t => {
    const host = agentHost(t)
    const args = { ...examples.reply.args, chat_id: chat }
    host.submit(host.card(recipientFrame('First request')))
    helperHook(host, 'SubagentStart', args)
    host.stop()
    host.submit(host.card(ownerFrame('Next request')))
    const { sent, result } = await request(host, 'reply', undefined, { chat, input: args, meeting: kind === 'meeting', group: kind === 'group' })
    if (ordinary) {
      assert.ok(!result.isError, result.content[0].text)
      assert.equal(sent.length, 1)
      return
    }
    assert.deepEqual(sent, [], "an earlier helper's reply went out as the agent's own")
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /could not tell whether you or one of your helpers sent it/)
  })
}

test("a helper that writes the main agent's mark itself still gets its own from the hook", async t => {
  const host = agentHost(t)
  const args = examples.reply.args
  host.submit(host.card(recipientFrame('First request')))
  helperHook(host, 'SubagentStart', args)
  host.stop()
  host.submit(host.card(ownerFrame('Next request')))
  const main = helperHook(host, 'PreToolUse', args, '')
  assert.notDeepEqual(main, args, "the hook marks the main agent's reply too")
  expectRequest('reply', await request(host, 'reply', undefined, { input: main }))
  await expectHelperReplyRefused(host, helperHook(host, 'PreToolUse', main))
})

test('a reply with no mark is still refused after the turn marker is closed', async t => {
  const host = agentHost(t)
  host.submit(host.card(recipientFrame('Send an update')))
  host.stop()
  const { sent, result } = await request(host, 'reply', undefined, { input: examples.reply.args })
  assert.deepEqual(sent, [])
  assert.equal(result.isError, true)
})

test('a session whose hook marks no reply sends side replies as before', async t => {
  const host = agentHost(t)
  expectRequest('reply', await request(host, 'reply', undefined, { input: examples.reply.args }))
})

test('a helper reply from another session is refused even with the same helper id', async t => {
  const local = agentHost(t)
  const other = agentHost(t)
  assert.notEqual(local.session, other.session)
  for (const host of [local, other]) {
    host.submit(host.card(recipientFrame('Send an update')))
    helperHook(host, 'SubagentStart', examples.reply.args)
  }
  const input = helperHook(other, 'PreToolUse', examples.reply.args)
  expectRequest('reply', await request(other, 'reply', undefined, { input }), RECIPIENT)
  await expectHelperReplyRefused(local, input)
})
