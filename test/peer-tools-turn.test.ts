import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { PRIVATE_TOOL_MATCHER as preseedMatcher } from '../lib/claude-preseed.mjs'
import { messagesCallerHeaders } from '../lib/messages-caller-header.ts'
import { rememberReturnedMessageId } from '../lib/poll-core.ts'
import { PRIVATE_TOOL_MATCHER, TURN_AWARE_REFUSAL, turnAwarePrivateTurn } from '../lib/private-turn.mjs'
import { AGENT, OWNER, RECIPIENT, agentHost, ownerFrame, peerFrame, recipientFrame, type Host } from './helpers/private-turn-host.ts'

const examples = {
  send_to_peer: { path: 'peers/2/send', args: { target_assistant_id: 2, parent_message_id: 1, text: 'Hello' } },
  add_to_meeting: { path: 'meetings/1/participants', args: { meeting_id: 1, assistant_id: 2 } },
}
type Tool = keyof typeof examples

const source = ts.createSourceFile('server.ts', readFileSync('server.ts', 'utf8'), ts.ScriptTarget.Latest, true)
const registration = source.statements.find(s => s.getText(source).startsWith('mcp.setRequestHandler(CallToolRequestSchema,'))
assert.ok(registration && ts.isExpressionStatement(registration) && ts.isCallExpression(registration.expression))
const handler = registration.expression.arguments[1]!
const posts = source.statements.filter(s => ts.isFunctionDeclaration(s) && ['bgosPost', 'bgosPeerPost'].includes(s.name?.text ?? ''))
const js = ts.transpileModule([...posts.map(s => s.getText(source)), `return ${handler.getText(source)}`].join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText

test('each tool that sends to a peer or invites a participant has a request example', () => {
  const listReplyAndCloseRoutes = new Set([
    'peers', 'peers/:id/status', 'peers/conversations/close', 'peers/threads/:id/complete', 'meetings/:id/messages',
  ])
  const routes: string[] = []
  function visit(node: ts.Node, tool = '') {
    if (ts.isCaseClause(node) && ts.isStringLiteral(node.expression)) tool = node.expression.text
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      const path = (ts.isTemplateExpression(node)
        ? node.head.text + node.templateSpans.map(span => ':id' + span.literal.text).join('')
        : node.text).replace(/^\//, '')
      if (/^(peers|meetings)(\/[\w:/-]+)?$/.test(path) && !listReplyAndCloseRoutes.has(path)) {
        routes.push(`${tool} ${path}`)
      }
    }
    ts.forEachChild(node, child => visit(child, tool))
  }
  visit(handler)
  const expected = Object.entries(examples).map(([tool, { path }]) => `${tool} ${path.replace(/\/\d+/g, '/:id')}`)
  assert.deepEqual(routes.sort(), expected.sort())
})

type Post = { url: string; init: { method: string; headers: Record<string, string> } }

async function request(host: Host, name: Tool, afterAdmission?: () => void) {
  const sent: Post[] = []
  const bindings = {
    privateTurns: host.tracker, PRIVATE_MARKER_PATHS: host.markerPaths, USER_ID: OWNER, ASSISTANT_ID: AGENT,
    turnAwarePrivateTurn, channelLiveness: { live: true, markToolCall() {} },
    decideToolAdmission: () => 'admit', restartDrainSnapshot() {}, updateDrainMode: false,
    trackMessageOperation: (run: () => Promise<unknown>) => { afterAdmission?.(); return run() },
    withRetiredOwnAskNotes: (result: unknown) => result,
    API_BASE: 'https://example.invalid', AUTH: {}, authHeaders: () => ({}), messagesCallerHeaders,
    HTTP_TIMEOUT_MS: 1000, PEER_HTTP_TIMEOUT_MS: 1000,
    bgosCall: async (post: Post) => { sent.push(post); return {} },
    rememberReturnedMessageId, rememberForwarded() {}, deliveryProof: { noteSettled() {} }, log() {},
  }
  const call = new Function(...Object.keys(bindings), js)(...Object.values(bindings))
  const result = await call({ params: { name, arguments: examples[name].args } }, { signal: new AbortController().signal })
  return { sent, result }
}

function expectPost(name: Tool, { sent, result }: Awaited<ReturnType<typeof request>>, person?: string) {
  assert.ok(!result.isError, result.content[0].text)
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.url, `https://example.invalid/${examples[name].path}`)
  assert.equal(sent[0]!.init.method, 'POST')
  assert.deepEqual(sent[0]!.init.headers, {
    'Content-Type': 'application/json', 'X-Caller-Assistant-Id': AGENT,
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
    expectPost(name, answer, RECIPIENT)
  })

  for (const turn of ['owner', 'peer', 'no delivery'] as const) {
    test(`${name} sends no person header for ${turn}`, async t => {
      const host = agentHost(t)
      if (turn === 'owner') host.submit(host.card(ownerFrame('Send an update')))
      if (turn === 'peer') host.submit(host.card(peerFrame('Send an update')))
      if (turn === 'no delivery') host.submit('Send an update')
      expectPost(name, await request(host, name))
    })
  }

  test(`${name} returns the mixed-turn refusal before posting`, async t => {
    const host = agentHost(t)
    host.submit(host.card(ownerFrame('Send an update')))
    host.card(recipientFrame('Another request'))
    const { sent, result } = await request(host, name)
    assert.equal(result.isError, true)
    assert.equal(result.content[0].text, TURN_AWARE_REFUSAL)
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
