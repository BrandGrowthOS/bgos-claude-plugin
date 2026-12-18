/**
 * update_task inside a thread's own session.
 *
 * A thread runs as its own `claude -p` with no copy of this plugin, so it has
 * none of its tools. It gets exactly one: the daemon serves update_task over
 * the stream json pipe it already holds to that process (an MCP server of type
 * `sdk`, spoken in control_request and control_response lines), so no second
 * plugin, no port and no credential reaches the thread. Measured with the real
 * CLI 2.1.301 and 2.1.352; test/thread-live.e2e.test.ts runs it for real.
 *
 * Held here: the tool is listed and nothing else; a call runs only while that
 * thread's own turn runs; without the dependency a lane is what it was.
 *
 * Run: npx tsx --test test/thread-task-tool.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dirname, join, resolve } from 'node:path'

import { UPDATE_TASK_DECL } from '../lib/agent-tasks.ts'
import { LANE_TASK_MCP_CONFIG, LANE_TASK_TOOL, answerLaneMcp } from '../lib/lane-task-tool.ts'
import { THREAD_TASK_SENTENCE, threadLaneArgs, threadLaneSettings, threadTurnPrompt } from '../lib/thread-lane-args.ts'
import { THREAD_TASK_NO_TURN, ThreadLaneManager, type ThreadLaneDeps } from '../lib/thread-lanes.ts'
import type { StreamJsonChild } from '../lib/stream-json-child.ts'
import { PRIVATE_TOOL_MATCHER } from '../lib/private-turn.mjs'
import { sessionTranscriptPath } from '../bin/hoai-core.mjs'

const MAIN = '435f1f18-2716-4c27-bfd8-e2c48f28b3ac'
const FORK = 'dbd3b62b-f099-4f95-be1d-4687b4af9042'
const HOME = resolve('/home/u')
const AGENT = resolve('/work/atlas')
const STATE = join(HOME, '.bgos-agent', '7', 'threads')
const MCP = join(STATE, 'empty-mcp.json')
const after = (args: readonly string[], flag: string) => args[args.indexOf(flag) + 1]!

class FakeChild implements StreamJsonChild {
  pid = 4001
  stdin: string[] = []
  private out: Array<(c: string) => void> = []
  private exits: Array<(code: number | null, signal: string | null) => void> = []
  write(c: string) { this.stdin.push(c) }
  end() {}
  kill() {}
  onStdout(cb: (c: string) => void) { this.out.push(cb) }
  onExit(cb: (code: number | null, signal: string | null) => void) { this.exits.push(cb) }
  frame(f: Record<string, unknown>) { for (const cb of this.out) cb(`${JSON.stringify(f)}\n`) }
  ask(id: string, message: Record<string, unknown>, server = 'bgos') {
    this.frame({ type: 'control_request', request_id: id, request: { subtype: 'mcp_message', server_name: server, message } })
  }
  answer(id: string): any {
    return this.stdin.map((line) => JSON.parse(line)).find((f) => f.type === 'control_response' && f.response.request_id === id)?.response
  }
}

type TaskCall = NonNullable<ThreadLaneDeps['taskTool']>

function rig(taskTool?: TaskCall) {
  const files = new Map([[sessionTranscriptPath(HOME, AGENT, MAIN, ''), '{"main":true}\n']])
  const dirs = new Set<string>()
  const spawned: Array<{ args: string[]; child: FakeChild }> = []
  const deps: ThreadLaneDeps = {
    spawn: (_command, args) => { const child = new FakeChild(); spawned.push({ args, child }); return child },
    processes: { stamp: async () => 'S', runsIn: async () => false, kill: () => {} },
    claudeBin: () => '/bin/claude', cliProblem: () => null, mainSessionId: () => MAIN,
    agentFolder: AGENT, stateDir: STATE, home: HOME, configDir: '', emptyMcpConfigPath: () => MCP,
    shellSandbox: () => false, platform: 'darwin',
    // No repository: a read only lane in a plain folder, the stricter of the two.
    git: async () => ({ ok: false, stdout: '' }),
    fs: {
      exists: (p) => files.has(p) || dirs.has(p), mkdir: (p) => { dirs.add(p) },
      readFile: (p) => { const v = files.get(p); if (v === undefined) throw new Error('ENOENT'); return v },
      writeFile: (p, s) => { files.set(p, s) }, appendFile: () => {}, copyFile: () => {}, unlink: (p) => { files.delete(p) },
      rmrf: () => {}, createExclusive: () => {}, rename: () => {}, list: (d) => [...files.keys()].filter((k) => dirname(k) === d),
    },
    post: async () => {}, now: () => 1, setTimer: () => 0, clearTimer: () => {}, log: () => {},
    ...(taskTool ? { taskTool } : {}),
  }
  return { manager: new ThreadLaneManager(deps), spawned }
}
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((done) => setImmediate(done)) }
const turn = (mode: 'start' | 'reply' | 'summary' = 'start', replyId = 'p1') => ({ chatId: '55', rootId: '101', replyId, mode, text: 'Book it', title: 'Visit', rootText: 'A visit to book.' })
const CALL = { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'update_task', arguments: { taskId: 41, state: 'done' } } }

test('a thread session is given the one tool server and may run its one tool unasked, read only or not', () => {
  for (const readOnly of [true, false]) {
    const confinement = { root: '/work/atlas/.hoai/threads/101', readOnly, shellSandbox: false, platform: 'darwin' as const }
    const args = threadLaneArgs({ mainSessionId: MAIN, forkSessionId: null, emptyMcpConfigPath: MCP, confinement: { ...confinement, taskTool: true } })
    assert.deepEqual(args.slice(-3), ['--strict-mcp-config', '--mcp-config', LANE_TASK_MCP_CONFIG])
    const allow = (c: object) => (threadLaneSettings({ ...confinement, ...c }) as { permissions: { allow: string[] } }).permissions.allow
    assert.deepEqual(allow({ taskTool: true }).filter((rule) => !allow({}).includes(rule)), [LANE_TASK_TOOL], 'one more rule, for one tool')
    const before = threadLaneArgs({ mainSessionId: MAIN, forkSessionId: null, emptyMcpConfigPath: MCP, confinement })
    assert.deepEqual(before.slice(-3), ['--strict-mcp-config', '--mcp-config', MCP], 'without it, the empty config as before')
  }
  assert.deepEqual(JSON.parse(LANE_TASK_MCP_CONFIG), { mcpServers: { bgos: { type: 'sdk', name: 'bgos' } } }, 'no command to start, no address, no credential')
  assert.equal(LANE_TASK_TOOL, 'mcp__bgos__update_task')
  assert.equal(new RegExp(PRIVATE_TOOL_MATCHER).test(LANE_TASK_TOOL), true, 'the helper guard covers it in a thread too')
})

test('a thread\'s first turn is told, in one line, to finish by updating the task; a reply and a summary are as before', () => {
  assert.equal(THREAD_TASK_SENTENCE, 'If this thread is about a task you prepared, finish by updating it with update_task.')
  const start = { mode: 'start' as const, text: 'Go', title: 'Visit', rootText: 'A visit' }
  const told = threadTurnPrompt({ ...start, taskTool: true })
  assert.equal(told.split(THREAD_TASK_SENTENCE).length, 2)
  assert.equal(told.replace(`${THREAD_TASK_SENTENCE} `, ''), threadTurnPrompt(start))
  assert.equal(threadTurnPrompt({ ...start, mode: 'reply', taskTool: true }), 'Go')
  assert.equal(threadTurnPrompt({ ...start, mode: 'summary', taskTool: true }).includes('update_task'), false)
})

test('the lane lists update_task and nothing else, and cannot prepare a task', async () => {
  const call = async () => ({ content: [{ type: 'text' as const, text: 'ran' }] })
  const listed = await answerLaneMcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, call) as any
  assert.deepEqual(listed, { jsonrpc: '2.0', id: 2, result: { tools: [JSON.parse(JSON.stringify(UPDATE_TASK_DECL))] } })
  const hello = await answerLaneMcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, call) as any
  assert.deepEqual([hello.id, hello.result.protocolVersion, hello.result.capabilities], [1, '2025-06-18', { tools: {} }])
  const other = await answerLaneMcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'prepare_task', arguments: {} } }, call) as any
  assert.equal(other.error.code, -32602)
  assert.equal((await answerLaneMcp({ jsonrpc: '2.0', id: 4, method: 'resources/list' }, call) as any).error.code, -32601)
})

test('a call in the thread\'s own running turn reaches the tool, and its answer goes back on the same pipe', async () => {
  const calls: unknown[] = []
  const r = rig(async (args) => { calls.push(args); return { content: [{ type: 'text', text: 'Task 41 is updated.\nTask id: 41' }] } })
  r.manager.turn(turn())
  await flush()
  const { args, child } = r.spawned[0]!
  assert.equal(after(args, '--mcp-config'), LANE_TASK_MCP_CONFIG)
  assert.ok(child.stdin[0]!.includes(THREAD_TASK_SENTENCE))
  child.ask('r0', { jsonrpc: '2.0', method: 'notifications/initialized' })
  child.ask('r1', { jsonrpc: '2.0', id: 1, method: 'tools/list' })
  child.frame({ type: 'system', subtype: 'init', session_id: FORK })
  child.ask('r2', CALL)
  await flush()
  assert.equal(child.answer('r0').subtype, 'success', 'a notification is acknowledged, or the CLI waits for it')
  assert.deepEqual(child.answer('r1').response.mcp_response.result.tools.map((x: { name: string }) => x.name), ['update_task'])
  assert.deepEqual(calls, [{ taskId: 41, state: 'done' }])
  assert.deepEqual(child.answer('r2'), {
    subtype: 'success', request_id: 'r2',
    response: { mcp_response: { jsonrpc: '2.0', id: 9, result: { content: [{ type: 'text', text: 'Task 41 is updated.\nTask id: 41' }] } } },
  })
})

test('outside the thread\'s own turn, and in a summary, the call is refused and nothing runs', async () => {
  let ran = 0
  const r = rig(async () => { ran++; return { content: [{ type: 'text', text: 'ran' }] } })
  r.manager.turn(turn())
  await flush()
  const { child } = r.spawned[0]!
  child.frame({ type: 'system', subtype: 'init', session_id: FORK })
  child.frame({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Booked.' }] } })
  child.frame({ type: 'result', subtype: 'success', is_error: false, result: 'Booked.' })
  child.ask('late', CALL)
  r.manager.turn(turn('summary', 'p2'))
  await flush()
  child.ask('summary', CALL)
  await flush()
  for (const id of ['late', 'summary']) {
    assert.deepEqual(child.answer(id).response.mcp_response.result, { content: [{ type: 'text', text: THREAD_TASK_NO_TURN }], isError: true }, id)
  }
  assert.equal(ran, 0)
  assert.equal(THREAD_TASK_NO_TURN, 'The task was not updated: no turn of your owner is running in this thread.')
})

test('a call that throws, another server\'s message and an unknown request are answered, never left waiting', async () => {
  const r = rig(async () => { throw new Error('boom with words') })
  r.manager.turn(turn())
  await flush()
  const { child } = r.spawned[0]!
  child.ask('throws', CALL)
  child.ask('other', CALL, 'someone-else')
  child.frame({ type: 'control_request', request_id: 'perm', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: {} } })
  await flush()
  assert.deepEqual(child.answer('throws').response.mcp_response.result, { content: [{ type: 'text', text: 'The task was not updated: something went wrong on this computer.' }], isError: true })
  for (const id of ['other', 'perm']) assert.deepEqual(child.answer(id), { subtype: 'error', request_id: id, error: 'not supported by this host' }, id)
})
