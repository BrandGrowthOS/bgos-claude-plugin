/**
 * Who may prepare or update a task: the owner's own verified turn and the
 * owner's scheduled turn, and nobody else's. It is the gate every tool that
 * writes for the owner passes (server.ts's admission block and
 * lib/private-turn.mjs requirePrivateTurn), run here as it is with the real
 * tracker and the real hook (test/helpers/private-turn-host.ts); a shared
 * person's verified turn passes that gate as theirs, and the tool itself then
 * refuses it (lib/agent-tasks.ts TASK_OWNER_ONLY). What server.ts hands the tool
 * (taskToolDeps), its route to it and a thread's own way in (threadTaskTool) are
 * server.ts's own statements, transpiled and run as they are: nothing else
 * checks that a shared person's turn is not taken for the owner's.
 *
 * Run: npx tsx --test test/agent-tasks-turn.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'

import { TASK_OWNER_ONLY, TaskRefusals, UPDATE_TASK, handleTaskTool, type TaskToolDeps, type TaskToolResult } from '../lib/agent-tasks.ts'
import { PRIVATE_TOOL_MATCHER, PRIVATE_TURN_REFUSAL } from '../lib/private-turn.mjs'
import { PRIVATE_TOOL_MATCHER as PRESEED_MATCHER } from '../lib/claude-preseed.mjs'
import { OWNER, OWN_CHAT, RECIPIENT, actsFor, admitCall, agentHost, emailFrame, outsideCards, ownerFrame, peerFrame, recipientFrame, roomAgentFrame, wakeFrame, type Host } from './helpers/private-turn-host.ts'

const TOOLS = ['prepare_task', 'update_task']
const ARGS: Record<string, Record<string, unknown>> = {
  prepare_task: { key: 'visit', title: 'Visit', line: 'A visit to book.', state: 'working' },
  update_task: { taskId: 41, state: 'done' },
}

const SERVER = readFileSync('server.ts', 'utf8').replace(/\r\n/g, '\n')
function slice(from: string, to: string): string {
  const at = SERVER.indexOf(from)
  const end = SERVER.indexOf(to, at)
  assert.ok(at > 0 && end > at, `server.ts holds ${from}`)
  return SERVER.slice(at, end)
}
const DEPS_SOURCE = slice('function taskToolDeps(', 'mcp.setRequestHandler(CallToolRequestSchema')
const ROUTE_SOURCE = `${slice("  if (req.params.name === 'prepare_task' || req.params.name === 'update_task') {", '\n  }\n')}\n  }`
const SHUTDOWN_SOURCE = slice('  let shuttingDown = false\n  const shutdown = (', '  // Sync backstop for any exit')
const DAEMON = ts.transpileModule(`
  let lockHeld = true, daemonStopping = false
  ${DEPS_SOURCE}
  async function route(req: any, rawArgs: any, privateCall: any) {
    ${ROUTE_SOURCE}
  }
  ${SHUTDOWN_SOURCE}
  return { taskToolDeps, threadTaskTool, route, shutdown, set: (state: any) => { lockHeld = state.lockHeld ?? lockHeld; daemonStopping = state.daemonStopping ?? daemonStopping } }
`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText

interface Sent { method: string; url: string; headers: Record<string, string> }
/** server.ts's own statements around the tool, with a stand in for the network. `onWait` runs where a 429 is waited out. */
function daemon(host: Host, answer: (n: number) => Response = () => Response.json({ ok: true, line: 'Saved.', offered: false, task: { id: 41 } }), onWait: () => void = () => {}, takesOwnStarts = false) {
  const sent: Sent[] = []
  const bindings: Record<string, unknown> = {
    ASSISTANT_ID: '900', USER_ID: OWNER, API_BASE: 'http://127.0.0.1:9/api/v1', AUTH: {}, HTTP_TIMEOUT_MS: 1_000, UPDATE_TASK, TaskRefusals, handleTaskTool,
    authHeaders: () => ({ 'X-BGOS-Pairing': 'TESTTOKEN' }), log: () => {}, taskRefusals: new TaskRefusals(),
    serverTasks: { selfStarted: () => takesOwnStarts },
    mainChatIds: [String(OWN_CHAT), '9003'], chatOwnership: { isOthers: (id: string) => id === '9003' },
    privateTurns: host.tracker, PRIVATE_MARKER_PATHS: host.markerPaths, trackMessageOperation: (run: () => unknown) => run(),
    setTimeout: (done: () => void) => { onWait(); done() },
    bgosCall: async (request: { url: string; init: { method: string; headers: Record<string, string> } }, consume: (response: Response) => unknown) => {
      sent.push({ method: request.init.method, url: request.url, headers: request.init.headers })
      return consume(answer(sent.length))
    },
    // What server.ts's shutdown touches besides: none of it is this test's.
    describeShutdownCause: String, isCleanEnd: () => true, selfUpdater: null, idleUpdate: null, browserHost: null, stopHookIntake: () => new Promise(() => {}),
    agentStatePublisher: { shutdown: () => {} }, flushChatCursors: () => {}, releasePairingLock: () => {}, PAIRING_LOCK_PATH: '', loginController: { dispose: () => {} },
    lockHeartbeat: null, stopThreadChildren: () => null, process: { pid: 0, exit: () => {} },
  }
  const made = new Function(...Object.keys(bindings), DAEMON)(...Object.values(bindings)) as {
    taskToolDeps(turn: unknown, stillRuns: () => boolean): TaskToolDeps
    threadTaskTool(args: Record<string, unknown>, stillRuns: () => boolean, turn: object): Promise<TaskToolResult>
    route(req: unknown, rawArgs: unknown, privateCall: unknown): Promise<TaskToolResult>
    shutdown(cause: string, code: number): void
    set(state: { lockHeld?: boolean; daemonStopping?: boolean }): void
  }
  return { ...made, sent }
}

/** The call as server.ts makes it: admitted or refused by the gate, then routed to the tool with whoever the gate named. */
async function call(host: Host, name: string, on = daemon(host)): Promise<{ text: string; sent: number }> {
  const admitted = await admitCall(host, name, ARGS[name])
  if ('refused' in admitted) return { text: admitted.refused, sent: 0 }
  assert.ok(admitted.privateCall, `${name} passes the private gate`)
  const result = await on.route({ params: { name } }, ARGS[name], admitted.privateCall)
  return { text: result.content[0]!.text, sent: on.sent.length }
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

/** The server's quiet look (checkInEventMeta in BGOS backend/src/proactive/proactive-check-in.ts): a system row that acts for `actingUserId`. */
function lookFrame(actingUserId: string): ReturnType<typeof wakeFrame> {
  const frame = wakeFrame(OWN_CHAT, 77)
  return {
    ...frame,
    text: 'Proactive check in. It is 08:00 for your owner (Asia/Dubai). This is your owner\'s morning turn.',
    eventMeta: { source: 'scheduler', title: 'Proactive check in', payload: { kind: 'proactive_check_in', checkInId: 5, actingUserId, ownerTime: '08:00', timeZone: 'Asia/Dubai' } },
  }
}

test('a morning look nobody typed may prepare a task', async (t) => {
  const host = agentHost(t)
  host.submit(host.card(lookFrame(OWNER)))
  const on = daemon(host)
  assert.deepEqual(await call(host, 'prepare_task', on), { text: 'Saved.\nTask id: 41', sent: 1 })
  assert.deepEqual(on.sent.map((s) => [s.method, s.url]), [['POST', 'http://127.0.0.1:9/api/v1/integrations/assistants/900/tasks']])
})

test('a look may start a task of the agent\'s own only while the server says it takes one', async (t) => {
  const host = agentHost(t)
  host.submit(host.card(lookFrame(OWNER)))
  const args = { ...ARGS.prepare_task, selfStarted: true }
  const { privateCall } = await admitCall(host, 'prepare_task', args) as { privateCall: unknown }
  for (const [takes, text] of [[true, 'Saved.\nTask id: 41'], [false, 'Nothing was sent. There is no field named selfStarted.']] as const) {
    const on = daemon(host, undefined, undefined, takes)
    assert.equal((await on.route({ params: { name: 'prepare_task' } }, args, privateCall)).content[0]!.text, text)
    assert.equal(on.sent.length, takes ? 1 : 0)
  }
})

test('the same look for another person sends nothing', async (t) => {
  const host = agentHost(t)
  host.submit(host.card(lookFrame(RECIPIENT)))
  assert.deepEqual(await call(host, 'prepare_task'), { text: TASK_OWNER_ONLY, sent: 0 })
})

test('a shared person\'s turn is refused by the tool, before any request', async (t) => {
  const host = agentHost(t)
  host.submit(host.card(recipientFrame('Make me a task')))
  for (const name of TOOLS) {
    assert.equal(await actsFor(host, name), RECIPIENT, 'the gate names the person')
    assert.deepEqual(await call(host, name), { text: TASK_OWNER_ONLY, sent: 0 }, name)
  }
})

test('the calls name who the turn acts for as the mission tools do: nobody on the owner\'s turn, the person on theirs', async (t) => {
  const host = agentHost(t)
  host.submit(host.card(ownerFrame('Prepare my morning')))
  const on = daemon(host)
  for (const name of TOOLS) await call(host, name, on)
  assert.deepEqual(on.sent.map((s) => [s.method, s.headers['X-BGOS-Pairing'], 'X-BGOS-Acting-User' in s.headers]), [['POST', 'TESTTOKEN', false], ['PATCH', 'TESTTOKEN', false]])

  const shared = agentHost(t)
  shared.submit(shared.card(recipientFrame('Make me a task')))
  const admitted = await admitCall(shared, 'prepare_task', ARGS.prepare_task) as { privateCall: unknown }
  const deps = daemon(shared).taskToolDeps(admitted.privateCall, () => true)
  assert.deepEqual([deps.ownerId, deps.actingUserId, deps.authHeaders['X-BGOS-Acting-User']], [OWNER, RECIPIENT, RECIPIENT], 'so the server refuses it too')
  assert.deepEqual([String(OWN_CHAT), '9003', '77'].map((id) => deps.isOwnChat(id)), [true, false, false], 'a link leads to the owner\'s own chat only')
})

test('a call that waits on a 429 goes out again only while its own turn runs, the lock is held and the daemon is not stopping', async (t) => {
  const busy = (n: number) => (n % 2 === 1 ? new Response('{}', { status: 429, headers: { 'Retry-After': '60' } }) : Response.json({ ok: true, line: 'Saved.', offered: false, task: { id: 41 } }))
  const ended = 'The turn this call belonged to ended while the server made it wait, so nothing was saved.'
  for (const [what, change, outcome] of [
    ['the turn still runs', () => {}, { text: 'Saved.\nTask id: 41', sent: 2 }],
    ['the turn ended', (host: Host) => host.stop(), { text: ended, sent: 1 }],
    ['the turn ended and the owner\'s next one began', (host: Host) => { host.stop(); host.submit(host.card(ownerFrame('Now something else'))) }, { text: ended, sent: 1 }],
    ['another connection took over', (_: Host, on: ReturnType<typeof daemon>) => on.set({ lockHeld: false }), { text: ended, sent: 1 }],
    ['the daemon is stopping', (_: Host, on: ReturnType<typeof daemon>) => on.set({ daemonStopping: true }), { text: ended, sent: 1 }],
    ['Claude Code closed, so server.ts shuts down', (_: Host, on: ReturnType<typeof daemon>) => on.shutdown('stdin-end', 0), { text: ended, sent: 1 }],
  ] as const) {
    for (const name of TOOLS) {
      const host = agentHost(t)
      host.submit(host.card(ownerFrame('Prepare my morning')))
      const on: ReturnType<typeof daemon> = daemon(host, busy, () => change(host, on))
      assert.deepEqual(await call(host, name, on), outcome, `${what}, ${name}`)
    }
  }
})

test('a thread\'s call goes out as the owner\'s, and not at all while this daemon does not hold the agent\'s connection', async (t) => {
  const host = agentHost(t)
  const on = daemon(host)
  const said = async (stillRuns = () => true) => (await on.threadTaskTool({ taskId: 41, state: 'done' }, stillRuns, {})).content[0]!.text
  assert.equal(await said(), 'Saved.\nTask id: 41')
  assert.deepEqual(on.sent.map((s) => [s.method, s.url, 'X-BGOS-Acting-User' in s.headers]), [['PATCH', 'http://127.0.0.1:9/api/v1/integrations/assistants/900/tasks/41', false]])
  on.set({ lockHeld: false })
  assert.equal(await said(), 'This private action did not start because this daemon does not hold the active agent connection.')
  assert.equal(on.sent.length, 1, 'nothing more was sent')

  let runs = true
  const waits = daemon(host, () => new Response('{}', { status: 429, headers: { 'Retry-After': '60' } }), () => { runs = false })
  assert.match((await waits.threadTaskTool({ taskId: 41, state: 'done' }, () => runs, {})).content[0]!.text, /^The turn this call belonged to ended/)
  assert.equal(waits.sent.length, 1)
})

const off = () => Response.json({ ok: false, code: 'tasks_off', line: 'Not now.' })

test('the server\'s stop holds to the end of the owner\'s turn, also when a card of this daemon runs in the middle of it, and no longer', async (t) => {
  const host = agentHost(t)
  host.submit(host.card(ownerFrame('Prepare my morning')))
  const on = daemon(host, off)
  const turnId = async () => ((await admitCall(host, 'prepare_task', ARGS.prepare_task)) as { privateCall: { turnId: string } }).privateCall.turnId
  assert.match((await call(host, 'prepare_task', on)).text, /^Not now\./)
  const before = await turnId()
  host.submit(host.replyOverdue())
  assert.notEqual(await turnId(), before, 'the same turn goes on under another name')
  for (const name of TOOLS) {
    const { text, sent } = await call(host, name, on)
    assert.match(text, /^Nothing was sent: the server takes no tasks from you in this turn\./, name)
    assert.equal(sent, 1, name)
  }
  host.stop()
  host.submit(host.card(ownerFrame('And now?')))
  assert.equal((await call(host, 'update_task', on)).sent, 2, 'the next turn asks again')
})

test('a stop a thread hears holds in that turn of that thread, and stops neither its next turn, another thread nor the main session', async (t) => {
  const host = agentHost(t)
  host.submit(host.card(ownerFrame('Prepare my morning')))
  const on = daemon(host, off)
  const [one, next, other] = [{}, {}, {}]
  const update = async (turn: object) => (await on.threadTaskTool(ARGS.update_task!, () => true, turn)).content[0]!.text
  const counts: number[] = []
  for (const turn of [one, one, next, other, one, next]) {
    await update(turn)
    counts.push(on.sent.length)
  }
  assert.deepEqual(counts, [1, 1, 2, 3, 3, 3])
  assert.match(await update(one), /^Nothing was sent: the server takes no tasks from you in this turn\./)
  assert.equal((await call(host, 'update_task', on)).sent, 4)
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

test('server.ts routes both tools after the gate, with the turn the gate froze', () => {
  assert.ok(SERVER.indexOf(ROUTE_SOURCE) > SERVER.indexOf('  return trackMessageOperation(async () => {', SERVER.indexOf('mcp.setRequestHandler(CallToolRequestSchema')), 'after the gate')
  assert.match(ROUTE_SOURCE, /const turn = privateCall!\n/)
  assert.match(SERVER, /\n  taskTool: threadTaskTool,\n  taskToolOn: \(\) => serverTasks\.on\(\),\n/, 'a thread goes through the function run above')
})
