/**
 * Who may prepare or update a task: the owner's own verified turn and the
 * owner's scheduled turn, and nobody else's. It is the gate every tool that
 * writes for the owner passes (server.ts's admission block and
 * lib/private-turn.mjs requirePrivateTurn), run here as it is with the real
 * tracker and the real hook (test/helpers/private-turn-host.ts); a shared
 * person's verified turn passes that gate as theirs, and the tool itself then
 * refuses it (lib/agent-tasks.ts TASK_OWNER_ONLY).
 *
 * Run: npx tsx --test test/agent-tasks-turn.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { TASK_OWNER_ONLY, handleTaskTool, type TaskToolDeps } from '../lib/agent-tasks.ts'
import { PRIVATE_TOOL_MATCHER, PRIVATE_TURN_REFUSAL } from '../lib/private-turn.mjs'
import { PRIVATE_TOOL_MATCHER as PRESEED_MATCHER } from '../lib/claude-preseed.mjs'
import { OWNER, OWN_CHAT, RECIPIENT, actsFor, admitCall, agentHost, emailFrame, outsideCards, ownerFrame, peerFrame, recipientFrame, roomAgentFrame, wakeFrame, type Host } from './helpers/private-turn-host.ts'

const TOOLS = ['prepare_task', 'update_task']
const ARGS: Record<string, Record<string, unknown>> = {
  prepare_task: { key: 'visit', title: 'Visit', line: 'A visit to book.', state: 'working' },
  update_task: { taskId: 41, state: 'done' },
}

/** The call as server.ts makes it: admitted or refused by the gate, then the tool with whoever the gate named. */
async function call(host: Host, name: string): Promise<{ text: string; sent: number }> {
  const admitted = await admitCall(host, name, ARGS[name])
  if ('refused' in admitted) return { text: admitted.refused, sent: 0 }
  assert.ok(admitted.privateCall, `${name} passes the private gate`)
  let sent = 0
  const deps: TaskToolDeps = {
    assistantId: '900', ownerId: OWNER, actingUserId: (admitted.privateCall as { actingUserId: string }).actingUserId,
    apiBase: 'http://127.0.0.1:9/api/v1', authHeaders: {}, timeoutMs: 1_000, sleep: async () => {},
    call: async (_request, consume) => { sent++; return consume(Response.json({ ok: true, line: 'Saved.', offered: false, task: { id: 41 } })) },
  }
  const result = await handleTaskTool(name, ARGS[name]!, deps)
  return { text: result.content[0]!.text, sent }
}

test('the owner\'s own message turn may prepare and update a task', async (t) => {
  const host = agentHost(t)
  host.submit(host.card(ownerFrame('Prepare my morning')))
  for (const name of TOOLS) assert.deepEqual(await call(host, name), { text: 'Saved.\nTask id: 41', sent: 1 }, name)
})

test('the owner\'s scheduled morning turn may prepare and update a task', async (t) => {
  const host = agentHost(t)
  host.submit(host.card(wakeFrame(OWN_CHAT, 77)))
  for (const name of TOOLS) assert.deepEqual(await call(host, name), { text: 'Saved.\nTask id: 41', sent: 1 }, name)
})

test('a shared person\'s turn is refused by the tool, before any request', async (t) => {
  const host = agentHost(t)
  host.submit(host.card(recipientFrame('Make me a task')))
  for (const name of TOOLS) {
    assert.equal(await actsFor(host, name), RECIPIENT, 'the gate names the person')
    assert.deepEqual(await call(host, name), { text: TASK_OWNER_ONLY, sent: 0 }, name)
  }
})

const REFUSED: Record<string, (host: Host) => string> = {
  'a peer agent\'s turn': (host) => host.card(peerFrame('Make a task')),
  'another agent in a group': (host) => host.card(roomAgentFrame('Make a task')),
  'a stranger\'s email': (host) => host.card(emailFrame('Make a task')),
  'a meeting': (host) => outsideCards['meeting line']!(host),
}
for (const [name, card] of Object.entries(REFUSED)) {
  test(`${name} is refused by the gate`, async (t) => {
    const host = agentHost(t)
    host.submit(card(host))
    for (const tool of TOOLS) assert.deepEqual(await call(host, tool), { text: PRIVATE_TURN_REFUSAL, sent: 0 }, tool)
  })
}

test('after the turn ended, and before any, both are refused: no turn is nobody\'s', async (t) => {
  const host = agentHost(t)
  for (const tool of TOOLS) assert.equal((await call(host, tool)).text, PRIVATE_TURN_REFUSAL, 'before')
  host.submit(host.card(ownerFrame('Hello')))
  host.stop()
  for (const tool of TOOLS) assert.equal((await call(host, tool)).text, PRIVATE_TURN_REFUSAL, 'after')
})

test('a helper of an earlier turn is stopped by the same hook, in every install', () => {
  const marketplace = JSON.parse(readFileSync('hooks/hooks.json', 'utf8'))
  const guard = marketplace.hooks.PreToolUse.find((entry: any) => entry.hooks.some((h: any) => String(h.args?.[0]).endsWith('hoai-private-turn-hook.mjs')))
  for (const matcher of [PRIVATE_TOOL_MATCHER, PRESEED_MATCHER, guard.matcher]) {
    for (const tool of TOOLS) {
      for (const name of [`mcp__bgos__${tool}`, `mcp__plugin_hoai_bgos__${tool}`]) assert.equal(new RegExp(matcher).test(name), true, name)
    }
    assert.equal(new RegExp(matcher).test('mcp__bgos__update_tasks'), false)
  }
})

test('server.ts lists both tools and routes both through the tool with the turn the gate froze', () => {
  const source = readFileSync('server.ts', 'utf8')
  assert.equal(source.split('    ...TASK_TOOL_DECLS,').length, 2, 'in tools/list once')
  const at = source.indexOf("  if (req.params.name === 'prepare_task' || req.params.name === 'update_task') {")
  assert.ok(at > source.indexOf('  return trackMessageOperation(async () => {'), 'after the gate')
  assert.match(source.slice(at, at + 400), /handleTaskTool\(req\.params\.name, rawArgs \?\? \{\}, taskToolDeps\(privateCall!\.actingUserId\)\)/)
})
