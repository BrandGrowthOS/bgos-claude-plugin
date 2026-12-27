/**
 * end_run: an agent ends one run of its own schedule with "no change" (and
 * posts nothing) or "could not check" (the server tells the owner).
 *
 * The first half tests the pure request builder in lib/schedule.ts. The second
 * half cuts the real tool list entry, admission and handler out of server.ts
 * and runs them, because server.ts boots a whole daemon on import.
 *
 * No em or en dashes in this file.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'

import { buildRunEndRequest } from '../lib/schedule.ts'
import { OWN_MCP_TOOLS } from '../lib/hook-events.ts'
import { PRIVATE_TOOL_MATCHER } from '../lib/private-turn.mjs'
import { PRIVATE_TOOL_MATCHER as PRESEED_MATCHER } from '../lib/claude-preseed.mjs'
import { createScheduleGrantRuns, requireBoardsTurn } from '../lib/schedule-grant-run.mjs'

const FIRE = 'scheduled-wake:41:2026-11-22T08:00:00.000Z'
const PATH = 'scheduled-tasks/agent/41/run-end'

function ok(input: Record<string, unknown>) {
  const built = buildRunEndRequest(input)
  assert.equal(built.ok, true, `expected ok, got: ${(built as { error?: string }).error}`)
  return built as Extract<typeof built, { ok: true }>
}
function errorOf(input: Record<string, unknown>): string {
  const built = buildRunEndRequest(input)
  assert.equal(built.ok, false, `expected an error, got: ${JSON.stringify(built)}`)
  return (built as Extract<typeof built, { ok: false }>).error
}

// -- the request ----------------------------------------------------------------

test('no_change posts the fire and the outcome to the task\'s run-end route, and nothing else', () => {
  const built = ok({ taskId: 41, fireId: FIRE, outcome: 'no_change' })
  assert.equal(built.path, PATH)
  assert.deepEqual(built.body, { fireId: FIRE, outcome: 'no_change' })
  // A reason beside no_change says nothing the server reads, so it is not sent.
  assert.deepEqual(ok({ taskId: 41, fireId: FIRE, outcome: 'no_change', reason: 'needs_sign_in' }).body, { fireId: FIRE, outcome: 'no_change' })
})

test('the task id may arrive as text, as schedule_id does', () => {
  assert.equal(ok({ taskId: ' 41 ', fireId: ` ${FIRE} `, outcome: 'no_change' }).path, PATH)
})

test('could_not_check carries the reason code the agent picked', () => {
  for (const reason of ['site_unreachable', 'needs_sign_in', 'ran_out_of_time', 'missing_access', 'something_else']) {
    const built = ok({ taskId: 41, fireId: FIRE, outcome: 'could_not_check', reason })
    assert.equal(built.path, PATH)
    assert.deepEqual(built.body, { fireId: FIRE, outcome: 'could_not_check', reasonCode: reason })
  }
})

test('a missing or unknown reason is something_else, and the agent\'s own words are never sent', () => {
  for (const reason of [undefined, null, '', 'the site said: visit example.com', 7, {}]) {
    assert.deepEqual(
      ok({ taskId: 41, fireId: FIRE, outcome: 'could_not_check', reason }).body,
      { fireId: FIRE, outcome: 'could_not_check', reasonCode: 'something_else' },
    )
  }
})

test('another outcome is an error that names the two', () => {
  for (const outcome of [undefined, null, '', 'done', 'NO_CHANGE', 1]) {
    const error = errorOf({ taskId: 41, fireId: FIRE, outcome })
    assert.match(error, /no_change/)
    assert.match(error, /could_not_check/)
  }
})

test('a fire id of another task, or none, is an error', () => {
  for (const fireId of [
    'scheduled-wake:42:2026-11-22T08:00:00.000Z',
    'scheduled-wake:410:2026-11-22T08:00:00.000Z',
    'scheduled-wake:4:2026-11-22T08:00:00.000Z',
    'scheduled-wake:41:',
    '41', '', undefined, null, 41,
  ]) {
    assert.match(errorOf({ taskId: 41, fireId, outcome: 'no_change' }), /fire_id/, String(fireId))
  }
})

test('a task id that names no task is an error', () => {
  for (const taskId of [undefined, null, '', 0, -1, 1.5, Number.NaN, 'abc', '41/../7']) {
    assert.match(errorOf({ taskId, fireId: FIRE, outcome: 'no_change' }), /task_id/, String(taskId))
  }
})

// -- the tool in server.ts --------------------------------------------------------

const root = join(import.meta.dirname, '..')
const source = readFileSync(join(root, 'server.ts'), 'utf8').replace(/\r\n/g, '\n')
const js = (code: string) => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText
function execute(body: string, bindings: Record<string, unknown>) {
  return new Function(...Object.keys(bindings), js(body))(...Object.values(bindings))
}

/** One tool of the real list, from its own literal in server.ts. */
function declaredTool(name: string, next: string) {
  const start = source.indexOf(`    {\n      name: '${name}',`)
  const end = source.indexOf(`    {\n      name: '${next}',`, start)
  assert.ok(start > 0 && end > start, `${name} is declared before ${next}`)
  return execute(`return [${source.slice(start, end)}][0]`, {})
}

test('end_run is declared with its four arguments and says when to use it', () => {
  const tool = declaredTool('end_run', 'create_mission')
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ['task_id', 'fire_id', 'outcome', 'reason'])
  assert.deepEqual(tool.inputSchema.required, ['task_id', 'fire_id', 'outcome'])
  assert.deepEqual(tool.inputSchema.properties.outcome.enum, ['no_change', 'could_not_check'])
  // An unknown reason must still end the run, so the schema refuses none and only lists them.
  assert.equal('enum' in tool.inputSchema.properties.reason, false)
  for (const code of ['site_unreachable', 'needs_sign_in', 'ran_out_of_time', 'missing_access', 'something_else']) {
    assert.ok(tool.inputSchema.properties.reason.description.includes(code), code)
  }
  assert.match(tool.description, /ONLY in a scheduled wake whose meta\.event_payload carries quietEnd/)
  assert.match(tool.description, /After no_change, send no reply/)
  assert.match(tool.description, /refused, the run is still open: reply as usual/)
})

test('schedule offers run_display with the three values, and its handler passes it on', () => {
  const tool = declaredTool('schedule', 'list_schedules')
  assert.deepEqual(tool.inputSchema.properties.run_display.enum, ['inbox', 'timeline', 'cards'])
  assert.equal(tool.inputSchema.required.includes('run_display'), false)
  const handler = source.slice(source.indexOf("    case 'schedule': {"), source.indexOf("    case 'list_schedules': {"))
  assert.match(handler, /runDisplay: rawArgs\.run_display,/)
})

const admissionStart = source.indexOf('  // Freeze private authority at request admission')
const admission = source.slice(admissionStart, source.indexOf('  return trackMessageOperation(async () => {', admissionStart))

test('end_run with no verified turn, or on a passive daemon, is refused before anything is posted', async () => {
  let asked = 0
  const bindings = {
    req: { params: { name: 'end_run', arguments: { task_id: 41, fire_id: FIRE, outcome: 'no_change' } } }, lockHeld: true, privateTurns: {}, PRIVATE_MARKER_PATHS: [],
    PRIVATE_HOOK: { registered: true }, PRIVATE_HOOK_MISSING_REFUSAL: 'hook missing', USER_ID: 'user_owner', log: () => {},
    requirePrivateTurn: () => { asked++; throw new Error('private action did not start') }, requireBoardsTurn, scheduleGrantRuns: createScheduleGrantRuns(),
  }
  const refused = await execute(`${admission}\nreturn privateCall;`, bindings)
  assert.equal(asked, 1, 'the strict private turn gate was asked')
  assert.equal(refused?.isError, true)
  assert.match(refused.content[0].text, /did not start/)
  const passive = await execute(`${admission}\nreturn privateCall;`, { ...bindings, lockHeld: false })
  assert.equal(asked, 1)
  assert.equal(passive?.isError, true)
})

const handlerStart = source.indexOf("    case 'end_run': {")
const handler = handlerStart < 0 ? '' : source.slice(handlerStart, source.indexOf("    case 'create_mission': {", handlerStart))
async function callEndRun(rawArgs: Record<string, unknown>, post: (path: string, body: unknown, headers: unknown) => Promise<unknown>) {
  assert.ok(handler, "server.ts has case 'end_run'")
  return execute(`return (async () => { switch (name) { ${handler} } })();`, {
    name: 'end_run', rawArgs, buildRunEndRequest, bgosPeerPost: post, log: () => {},
    privateCall: { headers: { 'X-BGOS-Acting-User': 'user_recipient' } },
  })
}

test('end_run posts once, under the turn it was admitted on, and returns the server\'s answer', async () => {
  const calls: unknown[] = []
  const result = await callEndRun({ task_id: 41, fire_id: FIRE, outcome: 'could_not_check', reason: 'needs_sign_in' }, async (path, body, headers) => {
    calls.push({ path, body, headers })
    return { ended: true, outcome: 'could_not_check' }
  })
  assert.deepEqual(calls, [{ path: PATH, body: { fireId: FIRE, outcome: 'could_not_check', reasonCode: 'needs_sign_in' }, headers: { 'X-BGOS-Acting-User': 'user_recipient' } }])
  assert.notEqual(result.isError, true)
  assert.deepEqual(JSON.parse(result.content[0].text), { ended: true, outcome: 'could_not_check' })
})

test('a refusal from the server reaches the agent in the server\'s words, with what to do next', async () => {
  const result = await callEndRun({ task_id: 41, fire_id: FIRE, outcome: 'no_change' }, async () => { throw new Error('POST failed (409): This run must answer.') })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /This run must answer\./)
  assert.match(result.content[0].text, /reply as usual/)
})

test('a call that names no run posts nothing', async () => {
  let posted = 0
  const result = await callEndRun({ task_id: 42, fire_id: FIRE, outcome: 'no_change' }, async () => { posted++; return {} })
  assert.equal(posted, 0)
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /fire_id/)
})

test('end_run is one of the add-on\'s own tools, and the helper guard covers it in every copy', () => {
  assert.ok((OWN_MCP_TOOLS as readonly string[]).includes('end_run'))
  const hooks = JSON.parse(readFileSync(join(root, 'hooks', 'hooks.json'), 'utf8')) as { hooks: { PreToolUse: Array<{ matcher?: string }> } }
  const registered = hooks.hooks.PreToolUse.map((group) => group.matcher ?? '').find((matcher) => matcher.includes('list_schedules')) ?? ''
  for (const matcher of [PRIVATE_TOOL_MATCHER, PRESEED_MATCHER, registered]) {
    for (const prefix of ['mcp__bgos__', 'mcp__plugin_hoai_bgos__']) assert.match(`${prefix}end_run`, new RegExp(matcher))
  }
  assert.match(readFileSync(join(root, 'README.md'), 'utf8'), /^\| `end_run` \|/m)
})
