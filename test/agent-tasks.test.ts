/**
 * prepare_task and update_task (Task Threads): the agent's two calls, against a
 * stand in that answers as the server's contract says
 * (test/helpers/task-thread-server.ts), over real HTTP on 127.0.0.1.
 *
 * Held here: the wire bodies are the contract's examples byte for byte; every
 * limit is checked before the network with one plain sentence per fault; the
 * answer is the server's line, then its link, then the id, and no link when
 * none was offered; a server without tasks is said plainly and never asked
 * again; a 429 is waited out once, for as long as the answer says; what the
 * server masked stays masked.
 *
 * Who may call them is test/agent-tasks-turn.test.ts; the thread's own session
 * is test/thread-task-tool.test.ts.
 *
 * Run: npx tsx --test test/agent-tasks.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  PREPARE_TASK_DECL,
  TASK_OWNER_ONLY,
  TASK_TOOL_DECLS,
  TASK_WAIT_MAX_SECONDS,
  UPDATE_TASK_DECL,
  handleTaskTool,
  type TaskToolDeps,
} from '../lib/agent-tasks.ts'
import { boundedFetch } from '../lib/bounded-fetch.ts'
import { CREATE_ANSWER, CREATE_REQUEST, startTaskThreadServer, type TaskReply, type TaskRequest } from './helpers/task-thread-server.ts'

const OWNER = 'user_owner'
const EXAMPLE = JSON.parse(CREATE_REQUEST) as Record<string, unknown>
const UNAVAILABLE =
  'Tasks are not available yet on this server, so nothing was saved. Offer your owner the suggestion in plain words instead, with no link, and do not call this tool again in this turn.'

async function rig(t: { after(fn: () => unknown): void }, answer: (request: TaskRequest, n: number) => TaskReply = () => ({ body: CREATE_ANSWER }), over: Partial<TaskToolDeps> = {}) {
  const server = await startTaskThreadServer(answer)
  t.after(() => server.close())
  const waits: number[] = []
  const logs: string[] = []
  const deps: TaskToolDeps = {
    assistantId: '7',
    ownerId: OWNER,
    actingUserId: OWNER,
    apiBase: server.base,
    authHeaders: { 'X-BGOS-Pairing': 'TESTTOKEN' },
    timeoutMs: 5_000,
    call: (request, consume) => boundedFetch(request, consume),
    sleep: async (ms) => { waits.push(ms) },
    log: (line) => { logs.push(line) },
    ...over,
  }
  const run = async (name: string, args: Record<string, unknown>) => {
    const result = await handleTaskTool(name, args, deps)
    return { text: result.content.map((c) => c.text).join('\n'), isError: result.isError === true }
  }
  return { server, waits, logs, run }
}

// ── the wire ─────────────────────────────────────────────────────────────────

test('prepare_task sends the contract example byte for byte, with the pairing credential', async (t) => {
  const r = await rig(t)
  const { isError } = await r.run('prepare_task', EXAMPLE)
  assert.equal(isError, false)
  assert.equal(r.server.requests.length, 1)
  const [sent] = r.server.requests
  assert.equal(sent!.method, 'POST')
  assert.equal(sent!.path, '/api/v1/integrations/assistants/7/tasks')
  assert.equal(sent!.raw, JSON.stringify(EXAMPLE))
  assert.equal(sent!.headers['x-bgos-pairing'], 'TESTTOKEN')
  assert.equal(sent!.headers['x-bgos-acting-user'], undefined)
})

test('the order the model gives the fields in does not change the bytes', async (t) => {
  const r = await rig(t)
  await r.run('prepare_task', Object.fromEntries(Object.entries(EXAMPLE).reverse()))
  assert.equal(r.server.requests[0]!.raw, JSON.stringify(EXAMPLE))
})

test('the contract example of the answer reads as its line, then its link, then the id', async (t) => {
  const r = await rig(t)
  assert.deepEqual(await r.run('prepare_task', EXAMPLE), {
    text: "Task 41 is ready. Put the link in your message.\n[Nadia's visit](bgos://task/1048/41)\nTask id: 41",
    isError: false,
  })
})

test('update_task sends only the fields it was given, in one PATCH, and null clears a field', async (t) => {
  const r = await rig(t, () => ({ body: { ok: true, line: 'Task 41 is updated.', offered: true, link: '[Visit](bgos://task/1048/41)', task: { id: 41, state: 'working', revision: 4 } } }))
  const answer = await r.run('update_task', { taskId: 41, boardRow: null, statusWord: 'Waits for Thursday', steps: [{ title: 'Pick a time', done: true }, { title: 'Book it', goalId: 2 }], state: 'working' })
  assert.equal(answer.isError, false)
  const [sent] = r.server.requests
  assert.equal(sent!.method, 'PATCH')
  assert.equal(sent!.path, '/api/v1/integrations/assistants/7/tasks/41')
  assert.equal(sent!.raw, '{"state":"working","statusWord":"Waits for Thursday","steps":[{"title":"Pick a time","done":true},{"title":"Book it","goalId":2}],"boardRow":null}')
})

test('every other field of the contract goes out under its own name', async (t) => {
  const r = await rig(t)
  const row = { board: 'board-a', row: 'ROW-7', doneStatus: 'Done' }
  await r.run('prepare_task', { key: 'k', title: 'T', line: 'L.', state: 'working', statusWord: 'On hold', boardRow: row, missionId: 12 })
  await r.run('update_task', { taskId: '41', closedNote: 'Done. The banner prints as proofed.', offer: true, question: { text: 'Q?', context: 'c', more: 'm', note: 'n', options: [{ title: 'A', recommended: true }, { title: 'B', description: null }] } })
  assert.equal(r.server.requests[0]!.raw, JSON.stringify({ key: 'k', title: 'T', line: 'L.', state: 'working', statusWord: 'On hold', boardRow: row, missionId: 12 }))
  assert.equal(r.server.requests[1]!.raw, '{"question":{"text":"Q?","context":"c","more":"m","note":"n","options":[{"title":"A","recommended":true},{"title":"B","description":null}]},"closedNote":"Done. The banner prints as proofed.","offer":true}')
})

// ── faults, before the network ───────────────────────────────────────────────

const options = (n: number, recommended = 1) => Array.from({ length: n }, (_, i) => ({ title: `Option ${i + 1}`, ...(i < recommended ? { recommended: true } : {}) }))
const question = (over: Record<string, unknown> = {}) => ({ text: 'Book it?', options: options(2), ...over })
const make = (over: Record<string, unknown>) => ({ ...EXAMPLE, ...over })
const without = (field: string) => Object.fromEntries(Object.entries(EXAMPLE).filter(([key]) => key !== field))

const CREATE_FAULTS: Array<[string, Record<string, unknown>, string]> = [
  ['no key', without('key'), 'key must be 1 to 64 characters.'],
  ['a blank key', make({ key: '   ' }), 'key must be 1 to 64 characters.'],
  ['a long key', make({ key: 'k'.repeat(65) }), 'key must be 1 to 64 characters.'],
  ['no title', without('title'), 'title must be 1 to 80 characters.'],
  ['a long title', make({ title: 't'.repeat(81) }), 'title must be 1 to 80 characters.'],
  ['a title on two lines', make({ title: 'One\ntwo' }), 'title must be one line.'],
  ['no line', without('line'), 'line must be 1 to 200 characters.'],
  ['a long line', make({ line: 'l'.repeat(201) }), 'line must be 1 to 200 characters.'],
  ['a state a new task cannot have', make({ state: 'done' }), 'state must be needs_you or working.'],
  ['needs_you with nothing to answer', without('question'), 'needs_you needs a question for your owner.'],
  ['a long status word', make({ statusWord: 's'.repeat(41) }), 'statusWord must be at most 40 characters, or null.'],
  ['a date with no time zone', make({ dueAt: '2026-12-18T12:00:00' }), 'dueAt must be a date and time with its time zone, such as 2026-12-18T12:00:00+04:00, or null.'],
  ['a date that does not exist', make({ dueAt: '2026-02-30T12:00:00Z' }), 'dueAt must be a date and time with its time zone, such as 2026-12-18T12:00:00+04:00, or null.'],
  ['13 steps', make({ steps: Array.from({ length: 13 }, () => ({ title: 's' })) }), 'steps must be a list of at most 12 steps.'],
  ['steps that are no list', make({ steps: null }), 'steps must be a list of at most 12 steps.'],
  ['a step with no title', make({ steps: [{ title: 'ok' }, {}] }), 'step 2: title must be 1 to 80 characters.'],
  ['a step done in words', make({ steps: [{ title: 'ok', done: 'yes' }] }), 'step 1: done must be true or false.'],
  ['a step with a bad goal', make({ steps: [{ title: 'ok', goalId: 'two' }] }), 'step 1: goalId must be a whole number, or null.'],
  ['a question with no text', make({ question: question({ text: '' }) }), 'question: text must be 1 to 200 characters.'],
  ['a long context', make({ question: question({ context: 'c'.repeat(301) }) }), 'question: context must be at most 300 characters, or null.'],
  ['a long more', make({ question: question({ more: 'm'.repeat(1501) }) }), 'question: more must be at most 1,500 characters, or null.'],
  ['a long note', make({ question: question({ note: 'n'.repeat(201) }) }), 'question: note must be at most 200 characters, or null.'],
  ['one option', make({ question: question({ options: options(1) }) }), 'question: options must be a list of 2 to 4 options.'],
  ['five options', make({ question: question({ options: options(5) }) }), 'question: options must be a list of 2 to 4 options.'],
  ['no recommended option', make({ question: question({ options: options(3, 0) }) }), 'question: exactly one option must be recommended.'],
  ['two recommended options', make({ question: question({ options: options(3, 2) }) }), 'question: exactly one option must be recommended.'],
  ['an option with no title', make({ question: question({ options: [{ recommended: true }, { title: 'B' }] }) }), 'option 1: title must be 1 to 80 characters.'],
  ['a long option description', make({ question: question({ options: [{ title: 'A', recommended: true, description: 'd'.repeat(201) }, { title: 'B' }] }) }), 'option 1: description must be at most 200 characters, or null.'],
  ['recommended in words', make({ question: question({ options: [{ title: 'A', recommended: true }, { title: 'B', recommended: 'no' }] }) }), 'option 2: recommended must be true or false.'],
  ['a long reasoning', make({ reasoning: 'r'.repeat(4001) }), 'reasoning must be at most 4,000 characters, or null.'],
  ['half a board row', make({ boardRow: { board: 'b', row: 'r' } }), 'boardRow must name board, row and doneStatus, or be null.'],
  ['a mission that is no number', make({ missionId: 0 }), 'missionId must be a whole number, or null.'],
  ['a field that is not one', make({ remindAt: 'noon' }), 'There is no field named remindAt.'],
  ['a field of update_task', make({ offer: true }), 'There is no field named offer.'],
  ['an option id of its own', make({ question: question({ options: [{ id: 'a', title: 'A', recommended: true }, { title: 'B' }] }) }), 'option 1: there is no field named id.'],
]

for (const [name, args, sentence] of CREATE_FAULTS) {
  test(`prepare_task refuses ${name} before the network`, async (t) => {
    const r = await rig(t)
    assert.deepEqual(await r.run('prepare_task', args), { text: `Nothing was sent. ${sentence}`, isError: true })
    assert.equal(r.server.requests.length, 0)
  })
}

const UPDATE_FAULTS: Array<[string, Record<string, unknown>, string]> = [
  ['no task id', { state: 'done' }, 'taskId must be the id of the task, a whole number.'],
  ['a task id that would change the path', { taskId: '41/../9', state: 'done' }, 'taskId must be the id of the task, a whole number.'],
  ['nothing to change', { taskId: 41 }, 'Give at least one field to change.'],
  ['a state that is not one', { taskId: 41, state: 'finished' }, 'state must be needs_you, working, done, done_elsewhere or out_of_date.'],
  ['needs_you with its question taken away', { taskId: 41, state: 'needs_you', question: null }, 'needs_you needs a question for your owner.'],
  ['a title cleared', { taskId: 41, title: null }, 'title must be 1 to 80 characters.'],
  ['a long closing note', { taskId: 41, closedNote: 'n'.repeat(201) }, 'closedNote must be at most 200 characters, or null.'],
  ['offer in words', { taskId: 41, offer: 'yes' }, 'offer must be true or false.'],
  ['a key, which only a new task has', { taskId: 41, key: 'k' }, 'There is no field named key.'],
]

for (const [name, args, sentence] of UPDATE_FAULTS) {
  test(`update_task refuses ${name} before the network`, async (t) => {
    const r = await rig(t)
    assert.deepEqual(await r.run('update_task', args), { text: `Nothing was sent. ${sentence}`, isError: true })
    assert.equal(r.server.requests.length, 0)
  })
}

test('every fault gets its own sentence, and no refusal repeats what the model wrote', async (t) => {
  const r = await rig(t)
  const secret = 'sk-test-made-up-value-0000000000'
  const { text } = await r.run('prepare_task', { ...EXAMPLE, key: '', title: `${secret}${'x'.repeat(80)}`, dueAt: secret })
  assert.equal(text, 'Nothing was sent. key must be 1 to 64 characters. title must be 1 to 80 characters. dueAt must be a date and time with its time zone, such as 2026-12-18T12:00:00+04:00, or null.')
})

test('limits count characters after trimming, and an emoji is one character', async (t) => {
  const r = await rig(t)
  const title = '\u{1F3E0}'.repeat(80)
  assert.equal((await r.run('prepare_task', { ...EXAMPLE, title: `  ${title}  ` })).isError, false)
  assert.equal(JSON.parse(r.server.requests[0]!.raw).title, title)
})

// ── answers ──────────────────────────────────────────────────────────────────

test('no place left today: the line and the id, and no link even when one is in the answer', async (t) => {
  const line = 'Task 44 waits in your owner\'s list. Say so in words, for example "I added one more to your list".'
  const r = await rig(t, (_, n) => ({ body: { ok: true, line, offered: false, ...(n === 2 ? { link: '[x](bgos://task/1048/44)' } : {}), task: { id: 44, state: 'needs_you', revision: 1 } } }))
  for (let i = 0; i < 2; i++) assert.deepEqual(await r.run('prepare_task', EXAMPLE), { text: `${line}\nTask id: 44`, isError: false })
})

test('an offered task with no link in the answer gets none made up', async (t) => {
  const r = await rig(t, () => ({ body: { ok: true, line: 'Task 41 is ready.', offered: true, task: { id: 41 } } }))
  const { text } = await r.run('prepare_task', EXAMPLE)
  assert.equal(text, 'Task 41 is ready.\nTask id: 41')
  assert.equal(text.includes('bgos://'), false)
})

test('a secret the server masked stays masked: the answer is the server\'s own words, never the model\'s', async (t) => {
  const secret = 'sk-test-made-up-value-0000000000'
  const r = await rig(t, () => ({ body: { ok: true, line: 'Task 41 is ready. Put the link in your message.', offered: true, link: '[Rotate sk-****](bgos://task/1048/41)', task: { id: 41, title: 'Rotate sk-****' } } }))
  const { text } = await r.run('prepare_task', { ...EXAMPLE, title: `Rotate ${secret}` })
  assert.equal(text, 'Task 41 is ready. Put the link in your message.\n[Rotate sk-****](bgos://task/1048/41)\nTask id: 41')
  assert.equal(text.includes(secret), false)
  assert.equal(r.logs.join('\n').includes(secret), false, 'the log names no words of a task')
})

test('an option the owner picked is read from the answer, so a missed turn is not lost', async (t) => {
  const r = await rig(t, () => ({ body: { ok: true, line: 'Task 41 is updated.', offered: false, task: { id: 41, state: 'working', answer: { optionId: 'a', title: 'Book Thursday', at: '2026-12-18T07:00:00Z' } } } }))
  assert.equal((await r.run('update_task', { taskId: 41, statusWord: null })).text, 'Task 41 is updated.\nTask id: 41\nYour owner picked: Book Thursday')
})

test('a refusal is the server\'s own sentence, with no second try', async (t) => {
  const r = await rig(t, () => ({ body: { ok: false, line: 'Your owner marked this done.' } }))
  assert.deepEqual(await r.run('update_task', { taskId: 41, state: 'working' }), {
    text: 'Your owner marked this done. Do not send the same update again.', isError: true,
  })
  assert.deepEqual(await r.run('prepare_task', EXAMPLE), {
    text: 'Your owner marked this done. Nothing was prepared: if it matters, offer it to your owner in plain words instead, with no link, and do not call this tool again in this turn.', isError: true,
  })
  assert.equal(r.server.requests.length, 2, 'one request for each call')
})

// ── an old server, a busy one, a lost answer ─────────────────────────────────

test('a server with no such route: tasks are not available yet, said once, never asked again', async (t) => {
  const r = await rig(t, (req) => ({ status: 404, body: { statusCode: 404, message: `Cannot ${req.method} ${req.path}`, error: 'Not Found' } }))
  assert.deepEqual(await r.run('prepare_task', EXAMPLE), { text: UNAVAILABLE, isError: true })
  assert.deepEqual(await r.run('update_task', { taskId: 41, state: 'done' }), { text: UNAVAILABLE, isError: true })
  assert.equal(r.server.requests.length, 2)
  assert.deepEqual(r.waits, [])
})

test('a 429 is waited out as the answer says, then sent once more with the same bytes', async (t) => {
  const r = await rig(t, (_, n) => (n === 1 ? { status: 429, headers: { 'Retry-After': '7' }, body: { statusCode: 429, message: 'Too many requests' } } : { body: CREATE_ANSWER }))
  const { text, isError } = await r.run('prepare_task', EXAMPLE)
  assert.equal(isError, false)
  assert.match(text, /^Task 41 is ready/)
  assert.deepEqual(r.waits, [7_000])
  assert.equal(r.server.requests.length, 2)
  assert.equal(r.server.requests[1]!.raw, r.server.requests[0]!.raw, 'the same key')
})

test('the wait may also stand in the body', async (t) => {
  const r = await rig(t, (_, n) => (n === 1 ? { status: 429, body: { retryAfterSeconds: 3 } } : { body: CREATE_ANSWER }))
  assert.equal((await r.run('prepare_task', EXAMPLE)).isError, false)
  assert.deepEqual(r.waits, [3_000])
})

test('a second 429 ends it, and one that names no wait or a long one is not waited for', async (t) => {
  const busy = 'The server is taking no more task calls from you right now, so nothing was saved. Go on with your work and do not call this tool again in this turn.'
  const twice = await rig(t, () => ({ status: 429, headers: { 'Retry-After': '1' }, body: {} }))
  assert.deepEqual(await twice.run('prepare_task', EXAMPLE), { text: busy, isError: true })
  assert.equal(twice.server.requests.length, 2)
  const noWait: Array<Record<string, string>> = [{}, { 'Retry-After': String(TASK_WAIT_MAX_SECONDS + 1) }]
  for (const headers of noWait) {
    const r = await rig(t, () => ({ status: 429, headers, body: {} }))
    assert.deepEqual(await r.run('prepare_task', EXAMPLE), { text: busy, isError: true })
    assert.equal(r.server.requests.length, 1)
    assert.deepEqual(r.waits, [])
  }
})

test('a lost answer: the same key on the next call, and no retry by itself', async (t) => {
  const r = await rig(t, () => ({ body: '', drop: true }))
  assert.deepEqual(await r.run('prepare_task', EXAMPLE), {
    text: 'The server\'s answer did not arrive, so the task may exist already. Call prepare_task once more with the same key: the same key never makes a second task.', isError: true,
  })
  assert.deepEqual(await r.run('update_task', { taskId: 41, state: 'done' }), {
    text: 'The server\'s answer did not arrive, so the update may be saved already. Send the same update once more.', isError: true,
  })
  assert.ok(r.server.requests.every((q) => q.raw !== ''))
  assert.equal(r.server.requests.filter((q) => q.method === 'POST').length, 1)
})

test('a refused credential, a broken server and an answer that is none each read plainly', async (t) => {
  const cases: Array<[TaskReply, string]> = [
    [{ status: 401, body: { message: 'Unauthorized' } }, 'The server did not accept this agent\'s connection for tasks, so nothing was saved. Do not call this tool again in this turn.'],
    [{ status: 403, body: { message: 'Forbidden' } }, 'The server did not accept this agent\'s connection for tasks, so nothing was saved. Do not call this tool again in this turn.'],
    [{ status: 500, body: 'oops' }, 'The server\'s answer did not arrive, so the task may exist already. Call prepare_task once more with the same key: the same key never makes a second task.'],
    [{ body: '<html>' }, 'The server\'s answer did not arrive, so the task may exist already. Call prepare_task once more with the same key: the same key never makes a second task.'],
    [{ status: 400, body: { message: ['title is too long'] } }, 'The server refused this and nothing was saved: title is too long'],
  ]
  for (const [reply, text] of cases) {
    const r = await rig(t, () => reply)
    assert.deepEqual(await r.run('prepare_task', EXAMPLE), { text, isError: true })
    assert.equal(r.server.requests.length, 1)
  }
})

test('a turn that acts for anyone but the owner is refused before the network', async (t) => {
  const r = await rig(t, undefined, { actingUserId: 'user_guest' })
  for (const [name, args] of [['prepare_task', EXAMPLE], ['update_task', { taskId: 41, state: 'done' }]] as const) {
    assert.deepEqual(await r.run(name, args), { text: TASK_OWNER_ONLY, isError: true })
  }
  assert.equal(r.server.requests.length, 0)
  assert.equal(TASK_OWNER_ONLY, 'Only your owner has tasks, and this turn is not your owner\'s, so nothing was sent. Answer the person in words instead.')
})

// ── what the model is told ───────────────────────────────────────────────────

test('the two descriptions, word for word', () => {
  assert.deepEqual(TASK_TOOL_DECLS, [PREPARE_TASK_DECL, UPDATE_TASK_DECL])
  assert.equal(
    PREPARE_TASK_DECL.description,
    'Prepare one task for your owner: a real decision, or a piece of work you already did the groundwork for. Never a list item and never a reminder. ' +
      'At most three in a morning. The answer gives the task\'s link: put it in your message as it is, or change only the words between the brackets, which are yours. ' +
      'Never build a link yourself. When the answer gives no link, write none and say it in words. ' +
      'You name the task with key: if an answer is lost, call again with the same key and no second task is made.',
  )
  assert.equal(
    UPDATE_TASK_DECL.description,
    'Update a task you prepared. After you did the work, finish with this: mark the step done, set a statusWord such as "Waits for Thursday", or set state done with a closedNote. ' +
      'Fields you leave out stay as they are, and null clears one. steps and question are replaced whole, and a new question asks your owner again. ' +
      'It posts nothing in the chat. To offer a task from an earlier day again, send offer true. When the answer gives no link, write none.',
  )
  for (const decl of TASK_TOOL_DECLS) assert.equal(/[\u2013\u2014]/.test(JSON.stringify(decl)), false, 'no long dashes')
})

test('the schemas are closed and carry the contract\'s limits', () => {
  const create = PREPARE_TASK_DECL.inputSchema as any
  const update = UPDATE_TASK_DECL.inputSchema as any
  assert.deepEqual(Object.keys(create.properties), ['key', 'title', 'line', 'state', 'dueAt', 'steps', 'question', 'reasoning', 'statusWord', 'boardRow', 'missionId'])
  assert.deepEqual(create.required, ['key', 'title', 'line'])
  assert.deepEqual(Object.keys(update.properties), ['taskId', 'title', 'line', 'state', 'statusWord', 'dueAt', 'steps', 'question', 'reasoning', 'boardRow', 'missionId', 'closedNote', 'offer'])
  assert.deepEqual(update.required, ['taskId'])
  for (const schema of [create, update]) {
    const { steps, question: asked, title, line, reasoning } = schema.properties
    assert.equal(schema.additionalProperties, false)
    assert.deepEqual([title.maxLength, line.maxLength, reasoning.maxLength, steps.maxItems, steps.items.properties.title.maxLength], [80, 200, 4000, 12, 80])
    assert.deepEqual([asked.properties.options.minItems, asked.properties.options.maxItems, asked.properties.text.maxLength], [2, 4, 200])
    assert.equal(JSON.stringify(schema).includes('selfStarted'), false, 'no server says it takes it yet')
  }
})
