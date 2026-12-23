/**
 * Claude takes the agent back from Codex: the real daemon against a stand in
 * backend. What the other engine finished is not delivered again, what it did
 * not is, and the first message of a chat carries what Claude missed there.
 *
 * Run with: npx tsx --test test/engine-swap-history.daemon.test.ts
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { appendEvent } from '../bin/hoai-hook.mjs'
import { SessionTranscriptBinder } from '../lib/session-binding.ts'
import { agentRow, assistantId, fixture, message, oldPin, opts, type Row } from './helpers/reset-daemon.ts'

type Boot = {
  cursors: Record<number, number>
  marker?: { handledUpTo: number | null; awaySince: number | null }
  /** Ids in chat 7, or whole rows. */
  rows: Array<number | Row>
  env?: Record<string, string>
}
const on = { AGENT_ENGINE_SWAP: 'true' }
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const said = (id: number, chatId = 7, fields: Record<string, unknown> = {}) => message(id, 'message ' + id, { chatId, ...fields })
const missed = (text: string) => [...text.split('\n\n').slice(0, -1).join('\n\n').matchAll(/message (\d+)/g)].map(m => Number(m[1]))

async function boot(t: TestContext, { cursors, marker, rows, env = on }: Boot, chats = [7]) {
  const f = await fixture(t)
  const dir = dirname(f.pin)
  const cursorFile = join(f.home, '.bgos-plugin-state', '42', 'chat-cursors.json')
  mkdirSync(dirname(cursorFile), { recursive: true })
  writeFileSync(cursorFile, JSON.stringify({ v: 1, cursors }))
  f.chats.splice(0, f.chats.length, ...chats.map(id => ({ id, assistantId, kind: 'main', userId: 'u1' })))
  f.rows.push(...rows.map(one => typeof one === 'number' ? said(one) : one))
  const pending = join(dir, 'engine-swap-pending.json')
  if (marker) writeFileSync(pending, JSON.stringify({ swapId: randomUUID(), assistantId, engine: 'claude-code', sessionId: oldPin, launchId: randomUUID(), ...marker }))
  const seen = await f.start({ env })
  // Whatever the boot reads brought has been handed over by now, and nothing more is on its way.
  await sleep(500)
  return { ...f, seen, dir, pending, facts: () => read(join(dir, 'engine-swap-facts.json')) }
}
const bootClaude = async (t: TestContext, one: Boot) => (await boot(t, one)).seen

test('back on Claude: old messages are not delivered again', opts, async t => {
  const seen = await bootClaude(t, { cursors: { 7: 100 }, marker: { handledUpTo: 200, awaySince: 100 }, rows: [150, 200, 201] })
  assert.deepEqual(seen, [201])
})

test('the first message of a chat carries what Claude missed there, once', opts, async t => {
  const f = await boot(t, {
    cursors: { 7: 100 }, marker: { handledUpTo: 200, awaySince: 100 },
    rows: [90, 150, said(151, 7, agentRow), said(152, 7, { senderUserId: 'guest' }), 201],
  })
  assert.deepEqual(f.seen, [201])
  const first = f.handed().find(card => card.id === 201)!.content
  assert.deepEqual(missed(first), [150, 151])
  assert.match(first, /^These are the last messages of this chat, from before your owner moved you here from Codex\./)
  assert.match(first, /\nOwner: message 150\nYou: message 151\n\n(?:\[backlog[^\n]*\n)?message 201\n<hoai-private-turn [^\n]*$/)
  f.live(said(202))
  await f.until(() => f.handed().some(card => card.id === 202))
  assert.doesNotMatch(f.handed().find(card => card.id === 202)!.content, /last messages of this chat/)
  assert.deepEqual(read(join(f.dir, 'engine-swap-history.json')).primed, [7])
})

test('a new chat starts at the mark, and a cursor past it stays where it is', opts, async t => {
  const f = await boot(t, {
    cursors: { 7: 100, 9: 300 }, marker: { handledUpTo: 200, awaySince: 100 },
    // Claude answered 250 itself. An unanswered row under its own cursor would come back whatever the mark is.
    rows: [150, said(151, 8), said(202, 8), said(250, 9), said(251, 9, agentRow), said(301, 9)],
  }, [7, 8, 9])
  assert.deepEqual([...f.seen].sort(), [202, 301])
})

test('without a place in the chat Claude reads on from its own, with nothing added', opts, async t => {
  const f = await boot(t, { cursors: { 7: 100 }, marker: { handledUpTo: null, awaySince: null }, rows: [150, 201] })
  assert.deepEqual(f.seen, [150, 201])
  assert.ok(f.handed().every(card => !/last messages of this chat/.test(card.content)))
})

test('switched off, a marker changes nothing and no facts are written', opts, async t => {
  const f = await boot(t, { cursors: { 7: 100 }, marker: { handledUpTo: 200, awaySince: 100 }, rows: [150, 201], env: {} })
  assert.deepEqual(f.seen, [150, 201])
  for (const name of ['facts', 'history']) assert.equal(existsSync(join(f.dir, 'engine-swap-' + name + '.json')), false)
})

test('a chat that cannot be read is answered without its history, and gets it with the next message', opts, async t => {
  const f = await boot(t, { cursors: { 7: 100 }, marker: { handledUpTo: 200, awaySince: 100 }, rows: [150] })
  assert.deepEqual(f.seen, [])
  f.net.read = () => 500
  f.live(said(202))
  await f.until(() => f.handed().some(card => card.id === 202))
  assert.doesNotMatch(f.handed().find(card => card.id === 202)!.content, /last messages of this chat/)
  f.net.read = () => 200
  f.live(said(203))
  await f.until(() => f.handed().some(card => card.id === 203))
  assert.deepEqual(missed(f.handed().find(card => card.id === 203)!.content), [150])
})

test('a message deleted while the history is read is not delivered, and the next one carries it', opts, async t => {
  const f = await boot(t, { cursors: { 7: 100 }, marker: { handledUpTo: 200, awaySince: 100 }, rows: [150] })
  let reading = false
  let finish = () => {}
  const held = new Promise<number>(resolve => { finish = () => resolve(200) })
  // Only the read of what was missed ends right above the mark.
  f.net.read = (_chat, _named, before) => { reading ||= before === 201; return before === 201 ? held : 200 }
  f.live(said(202))
  await f.until(() => reading)
  f.rows.splice(f.rows.findIndex(row => row.id === 202), 1)
  f.io.emit('message_deleted', { chatId: 7, messageId: 202, assistantId })
  await sleep(200)
  finish()
  f.live(said(203))
  await f.until(() => f.handed().some(card => card.id === 203))
  assert.ok(!f.handed().some(card => card.id === 202))
  assert.deepEqual(missed(f.handed().find(card => card.id === 203)!.content), [150])
})

test('an edited message does not take what Claude missed, and the next new one carries it', opts, async t => {
  const f = await boot(t, { cursors: { 7: 100 }, marker: { handledUpTo: 200, awaySince: 100 }, rows: [150] })
  f.net.read = () => 500
  f.live(said(202))
  await f.until(() => f.handed().some(card => card.id === 202))
  f.net.read = () => 200
  const edited = { ...said(202), text: 'new words', editedAt: new Date().toISOString() }
  f.rows.splice(f.rows.findIndex(row => row.id === 202), 1, edited)
  f.io.emit('message_edited', { ...edited, messageId: 202, assistantId })
  await f.until(() => f.handed().some(card => card.event === 'message_edited'))
  const edit = f.handed().find(card => card.event === 'message_edited')!.content
  assert.match(edit, /^\[Message edited: message 202\./)
  assert.doesNotMatch(edit, /last messages of this chat/)
  f.live(said(203))
  await f.until(() => f.handed().some(card => card.id === 203))
  assert.deepEqual(missed(f.handed().find(card => card.id === 203)!.content), [150])
})

/** The end of the turn, as Claude's own hook tells it. */
function endTurn(home: string) {
  const folder = realpathSync(join(home, 'agent'))
  const project = new SessionTranscriptBinder(folder, { claudeHome: join(home, '.claude') }).projectDirectory
  mkdirSync(project, { recursive: true })
  const transcript = join(project, oldPin + '.jsonl')
  writeFileSync(transcript, '')
  appendEvent({ hook_event_name: 'Stop', session_id: oldPin, cwd: folder, transcript_path: transcript, prompt_id: randomUUID() },
    { env: { BGOS_PLUGIN_STATE_DIR: join(home, '.bgos-plugin-state'), CLAUDE_PROJECT_DIR: folder }, startedAt: Date.now() })
}

test('the mark stays below the older of two messages still waiting for an answer', opts, async t => {
  const f = await boot(t, { cursors: { 7: 100 }, marker: { handledUpTo: 200, awaySince: 100 }, rows: [],
    env: { ...on, CLAUDE_CODE_SESSION_ID: oldPin } })
  f.net.mission = { id: 5, title: 'Fix the parser', status: 'open' }
  f.live(said(202))
  await f.until(() => f.handed().some(card => card.id === 202))
  f.live(said(203))
  await f.until(() => f.handed().some(card => card.id === 203))
  endTurn(f.home)
  await f.until(() => f.facts().taskTitle === 'Fix the parser')
  assert.equal(f.facts().handledUpTo, 201)
})

test('deleting the newest waiting message leaves the older one waiting', opts, async t => {
  const f = await boot(t, { cursors: { 7: 100 }, marker: { handledUpTo: 200, awaySince: 100 }, rows: [],
    env: { ...on, CLAUDE_CODE_SESSION_ID: oldPin } }, [7, 8])
  f.net.mission = { id: 5, title: 'Fix the parser', status: 'open' }
  for (const id of [202, 203]) {
    f.live(said(id))
    await f.until(() => f.handed().some(card => card.id === id))
  }
  const remove = (id: number) => {
    f.rows.splice(f.rows.findIndex(row => row.id === id), 1)
    f.io.emit('message_deleted', { chatId: 7, messageId: id, assistantId })
  }
  remove(203)
  // On the same socket after the deletion, so once it is handed over the deletion was dealt with.
  f.live(said(204, 8))
  await f.until(() => f.handed().some(card => card.id === 204))
  endTurn(f.home)
  await f.until(() => f.facts().taskTitle === 'Fix the parser')
  assert.equal(f.facts().handledUpTo, 201)
  // With 202 deleted too, chat 7 waits for nothing and only 204 holds the mark.
  remove(202)
  f.live(said(205, 8))
  await f.until(() => f.handed().some(card => card.id === 205))
  endTurn(f.home)
  await f.until(() => f.facts().handledUpTo === 203)
})

test('a paused agent leaves its work and a mark below the message it never got', opts, async t => {
  const f = await boot(t, { cursors: { 7: 100 }, marker: { handledUpTo: 200, awaySince: 100 }, rows: [],
    env: { ...on, CLAUDE_CODE_SESSION_ID: oldPin } })
  f.net.mission = { id: 5, title: 'Fix the parser', status: 'open' }
  await f.until(() => existsSync(join(f.dir, 'engine-swap-facts.json')))
  assert.deepEqual([f.facts().engine, f.facts().assistantId, f.facts().handledUpTo], ['claude-code', assistantId, 200])
  f.live(said(202))
  await f.until(() => f.handed().some(card => card.id === 202))
  await f.call('reply', { chat_id: '7', text: 'Done.' })
  // 204 is in the chat and was never sent to this daemon, and the next message is. Its own reads of the chat fail, so
  // only the pause can find it, which names no agent: a named read counts as a handoff.
  f.net.read = (_chat, named) => named ? 500 : 200
  f.rows.push(said(204))
  f.live(said(205))
  await f.until(() => f.handed().some(card => card.id === 205))
  await f.call('reply', { chat_id: '7', text: 'Done too.' })
  assert.ok(!f.handed().some(card => card.id === 204))
  endTurn(f.home)
  await f.until(() => f.facts().taskTitle === 'Fix the parser')
  assert.ok(f.facts().handledUpTo >= 205, 'the turn is over, and its message with it')
  const { generation } = read(join(f.dir, 'engine-swap-launch.json'))
  const nonce = randomUUID(), epoch = randomUUID()
  const put = (name: string, value: object) => writeFileSync(join(f.dir, 'engine-swap-' + name), JSON.stringify(value))
  put('turn.json', { sessionId: oldPin, pid: generation.pid, at: Date.now(), epoch, active: [] })
  put('admission.lock', { pid: process.pid })
  put('pause.json', { nonce, swapId: randomUUID(), sessionId: oldPin, generation, epoch, watcherPid: process.pid })
  const ack = join(f.dir, 'engine-swap-pause-ack.json')
  await f.until(() => existsSync(ack))
  assert.deepEqual([read(ack).nonce, read(ack).idle], [nonce, true])
  assert.deepEqual(f.facts(), { assistantId, engine: 'claude-code', sessionId: oldPin, taskTitle: 'Fix the parser',
    branch: '', files: [], openQuestions: [], handledUpTo: 203 })
})
