/**
 * What the running engine leaves for the other one (lib/engine-swap-facts.mjs):
 * its work in hand, and the last message it finished.
 *
 * Run with: npx tsx --test test/engine-swap-facts.test.ts
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { buildFacts, factsMark, gitWork, handledUpTo, readFacts, writeFacts } from '../lib/engine-swap-facts.mjs'
import { handoverNote } from '../lib/engine-swap-workspace.mjs'
import { serveClaudePause } from '../lib/engine-swap-pause.mjs'
import { createNodeRunGit } from '../lib/git-changes.ts'

const fakeKey = 'sk-ant-' + 'a'.repeat(25)
const sessionId = '11111111-1111-4111-8111-111111111111'
const base = {
  assistantId: 31, engine: 'claude-code' as const, sessionId, taskTitle: 'Fix the parser', branch: 'fix/parser',
  files: ['src/a.ts'], openQuestions: ['Which lines may be empty?'], handledUpTo: 95,
}
function folder(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'swap-facts-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('a name that looks like a key is dropped and the rest is kept', () => {
  const facts = buildFacts({ ...base, branch: 'fix/' + fakeKey, files: ['src/a.ts', fakeKey + '.txt'] })
  assert.equal(facts.branch, '')
  assert.deepEqual(facts.files, ['src/a.ts'])
  const words = buildFacts({ ...base, taskTitle: 'Use ' + fakeKey, openQuestions: ['Is it ' + fakeKey + '?', 'Which one?'] })
  assert.equal(words.taskTitle, '')
  assert.deepEqual(words.openQuestions, ['Which one?'])
  assert.equal(words.branch, base.branch)
})

test('a held message keeps the mark below it', () => {
  assert.equal(handledUpTo({ finished: [90, 95], held: [97, 99] }), 96)
  assert.equal(handledUpTo({ finished: [90, 95], held: [] }), 95)
  assert.equal(handledUpTo({ finished: [90, 95], held: [93] }), 92, 'a held message under a finished one still waits')
  assert.equal(handledUpTo({ finished: [], held: [] }), null, 'no message at all is no mark')
  assert.equal(handledUpTo({ finished: [Number.NaN, 0, -4, 1.5, 40], held: [Number.NaN, 0] }), 40)
  assert.equal(handledUpTo({ finished: [], held: [1] }), null, 'nothing is below the first message')
})

test('only paths inside the folder are kept, and the note stays in its limits', () => {
  const facts = buildFacts({ ...base, taskTitle: ' x'.repeat(9000), files: ['/etc/hosts', '../up.ts', 'a//b', 'C:\\x', 'ok/b.ts', 'ok/b.ts', '',
    'z'.repeat(501), 'line\nbreak', ...Array.from({ length: 300 }, (_, i) => 'many/' + i)],
    openQuestions: ['q'.repeat(7990), 'this one no longer fits', ''] })
  assert.equal(facts.files.length, 200)
  assert.deepEqual(facts.files.slice(0, 2), ['ok/b.ts', 'many/0'])
  assert.ok(facts.taskTitle.length <= 8000)
  assert.deepEqual(facts.openQuestions, ['q'.repeat(7990)])
})

test('facts are private, whole, and read back only for this agent and engine', t => {
  const dir = folder(t)
  assert.equal(readFacts(dir, base), null)
  assert.equal(factsMark(dir, base), null)
  writeFacts(dir, buildFacts(base))
  const path = join(dir, 'engine-swap-facts.json')
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), base)
  assert.deepEqual(readFacts(dir, base), base)
  assert.equal(factsMark(dir, base), 95)
  assert.equal(factsMark(dir, { ...base, engine: 'codex' }), null)
  assert.equal(factsMark(dir, { ...base, assistantId: 32 }), null)
  // The message ids are the same in every session of this engine, so the mark outlives its session.
  assert.equal(factsMark(dir, { ...base, sessionId: randomUUID() }), 95)
  for (const wrong of ['{', '[]', 'null', JSON.stringify({ ...base, handledUpTo: '95' })]) {
    writeFileSync(path, wrong)
    assert.equal(factsMark(dir, base), null, wrong)
  }
})

test('the note keeps what may travel and is empty when the facts cannot be read', t => {
  const dir = folder(t)
  const agent = { assistantId: 31, stateDir: dir, codexHome: join(dir, 'codex'), sessionId }
  const path = join(dir, 'engine-swap-facts.json')
  const empty = { asked: '', done: '', open: '', files: [] }
  assert.deepEqual(handoverNote(agent, 'claude-code'), empty)
  writeFileSync(path, JSON.stringify({ ...base, branch: 'fix/' + fakeKey, files: [fakeKey, 'src/a.ts', '../x'] }))
  assert.deepEqual(handoverNote(agent, 'claude-code'),
    { asked: 'Fix the parser', done: '', open: 'Which lines may be empty?', files: ['src/a.ts'] })
  writeFileSync(path, JSON.stringify({ ...base, sessionId: randomUUID() }))
  assert.deepEqual(handoverNote(agent, 'claude-code'), empty, 'the work of another session is not this one')
  writeFileSync(path, '{')
  assert.deepEqual(handoverNote(agent, 'claude-code'), empty)
})

test('git gives the branch and the changed files of this folder, and never holds the agent up', async t => {
  const dir = folder(t)
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: dir, stdio: 'pipe' })
  const run = createNodeRunGit()
  assert.deepEqual(await gitWork({ cwd: dir, run }), { branch: '', files: [] }, 'not a repository')
  git('init', '-q', '-b', 'fix/parser')
  mkdirSync(join(dir, 'agent'))
  writeFileSync(join(dir, 'agent', 'a.ts'), '1')
  writeFileSync(join(dir, 'above.ts'), '1')
  git('add', '.')
  git('commit', '-q', '-m', 'first')
  writeFileSync(join(dir, 'agent', 'a.ts'), '2')
  writeFileSync(join(dir, 'above.ts'), '2')
  writeFileSync(join(dir, 'agent', 'new file.ts'), '1')
  assert.deepEqual(await gitWork({ cwd: join(dir, 'agent'), run }), { branch: 'fix/parser', files: ['a.ts', 'new file.ts'] })
  const started = Date.now()
  const hung = await gitWork({ cwd: dir, timeoutMs: 50, run: () => new Promise(() => {}) })
  assert.deepEqual(hung, { branch: '', files: [] })
  assert.ok(Date.now() - started < 2_000)
  assert.deepEqual(await gitWork({ cwd: dir, run: async () => { throw Error('no git') } }), { branch: '', files: [] })
})

test('a pause is answered only once the facts are written', async t => {
  const dir = folder(t)
  const generation = { pid: process.pid, bootId: randomUUID() }, nonce = randomUUID(), epoch = randomUUID()
  const put = (name: string, value: object) => writeFileSync(join(dir, 'engine-swap-' + name), JSON.stringify(value))
  put('admission.lock', { pid: process.pid })
  put('turn.json', { sessionId, pid: process.pid, at: Date.now(), epoch, active: [] })
  put('pause.json', { nonce, swapId: randomUUID(), sessionId, generation, epoch, watcherPid: process.pid })
  const acknowledged = () => { try { return JSON.parse(readFileSync(join(dir, 'engine-swap-pause-ack.json'), 'utf8')) } catch { return null } }
  let done = () => {}, busy = false, wrote = 0
  const drains: boolean[] = []
  const serve = serveClaudePause({ dir, generation, bootAt: 1, session: () => sessionId, active: () => true, busy: () => busy,
    drain: (on: boolean) => drains.push(on), alive: () => true, facts: () => { wrote++; return new Promise<void>(resolve => { done = resolve }) } })
  serve(); serve()
  assert.deepEqual([wrote, drains, acknowledged()], [1, [true], null], 'nothing new comes in, and the Helper still waits')
  // A turn that starts meanwhile takes the pause back, and the late facts must not answer for it.
  busy = true
  serve()
  done()
  await new Promise(resolve => setImmediate(resolve))
  assert.notEqual(acknowledged()?.idle, true)
  assert.deepEqual(drains, [true, false])
  const again = randomUUID()
  busy = false
  put('pause.json', { nonce: again, swapId: randomUUID(), sessionId, generation, epoch, watcherPid: process.pid })
  serve()
  done()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual([wrote, acknowledged()?.nonce, acknowledged()?.idle], [2, again, true])
})
