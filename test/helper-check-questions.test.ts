/**
 * scripts/helper-check-questions.mjs and what scripts/helper-check.mjs makes of it: the questions only a signed in
 * Claude Code asks at a start (the dev channels warning, the account question and its copy, the question about an old
 * chat, the usage limit menu), shown for real with logins the check makes up and answered by the Helper's own rules.
 *
 * The weekly run starts a real Claude Code for them. Here nothing does: the walk, the terminal model, the stand in,
 * the folders and the verdicts are pinned on fakes and on starts recorded from a real Claude Code
 * (test/fixtures/helper-check-questions.json), and the gate block's own Tcl runs on those recordings where expect
 * or tclsh is installed.
 *
 * Run: npx tsx --test test/helper-check-questions.test.ts
 */
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as claudeRunModule from '../scripts/helper-check-claude.mjs'
import * as questionsModule from '../scripts/helper-check-questions.mjs'
import * as checkModule from '../scripts/helper-check.mjs'
import { scratchDir } from './helpers/scratch-dirs'
// The scripts are plain JavaScript, and the compiler would guess each parameter's type from its default value, so the
// tests take them untyped (as test/helper-check.test.ts does).
const { scriptArgv, posixProc, runWalk, standIn, findTcl, runTcl, throwaway }: any = claudeRunModule
const { screenRows, standing, takenRow, choices, paintedBy, bringUp, answerFor, START_SIZES, FIRST_LOGIN, SECOND_LOGIN, MADE_UP_LOGIN }: any = questionsModule
const { QUESTIONS, walkReplay, parseWalkOutput, questionVerdict, runCheck, summaryLine, nodeTooOld, main, claudeDeps, JOBS }: any = checkModule

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel: string) => readFileSync(join(repoRoot, rel), 'utf8')
const block = read('lib/gate-block.tcl')
/** Real starts of Claude Code 2.1.354, answered by the gate block of the day they were recorded, as runWalk kept them. */
const recorded: Record<string, { size: number[]; keys: string[]; parts: { t: number; text: string }[][]; login: string }> = JSON.parse(read('test/fixtures/helper-check-questions.json')).starts
const question = (job: string, start = job) => QUESTIONS.find((q: { job: string; start: string }) => q.job === job && q.start === start)
/** A start as claudeDeps' ask gives it, from a recording: the Helper took what stood at the end for a session. */
const asked = (name: string, more: Record<string, unknown> = {}) => ({ ...recorded[name], unready: null, stop: null, started: { pid: 77 }, left: null, live: true, saw: 'the gate block ended live', ...more })
/** The recorded start up to the account question, which the gate block leaves to the owner: no key at it, and it is named.
 *  (The recording goes on: the owner's own answers to it and to the question that confirms the copy.) */
const leftToOwner = (more: Record<string, unknown> = {}) =>
  asked('account', { parts: recorded.account.parts.slice(0, 2), keys: recorded.account.keys.slice(0, 1), live: false, outcome: 'gate-refused:account', saw: 'the gate block ended gate-refused:account after it answered channels', ...more })
/** What the check's replays of the two recorded screens say of a gate block that leaves both to the owner. */
const refusedReplays = ['account', 'copy'].flatMap((id) => [id, `${id}-under-old-chat`].map((replay) => ({ replay, outcome: `gate-refused:${id}`, keys: [] as string[], answered: [] as string[], words: '' })))

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const always = async () => {}

// -- one start, answered key by key ----------------------------------------------------------------------------

/** A started `script` on fakes, with what was written to it. */
function fakeScript() {
  const child = new EventEmitter() as EventEmitter & Record<string, any>
  child.pid = 4242
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdin = new EventEmitter()
  child.writes = [] as string[]
  child.stdin.write = (s: string, cb?: (e?: Error | null) => void) => (child.writes.push(s), cb?.(null), true)
  child.kill = (sig: string) => (process.nextTick(() => child.emit('exit', null, sig)), true)
  return child
}
function onFakes(quietMs = 40) {
  const child = fakeScript()
  const started: unknown[][] = []
  const sys = { spawn: (...a: unknown[]) => (started.push(a), child), spawnSync: () => ({ stdout: '' }), kill: () => { throw new Error('ESRCH') } }
  const proc = posixProc({ platform: 'linux', command: '/opt/claude', args: [], t: { project: '/t/project' }, env: {}, size: [100, 16], sys, quietMs, stopWaitMs: 100 })
  return { child, proc, started, paints: (s: string) => child.stdout.emit('data', Buffer.from(s)) }
}

test('a start can ask for a terminal of another size, and gets 120 by 45 when it does not', () => {
  assert.match(scriptArgv({ platform: 'linux', claude: '/c', args: [], size: [100, 16] })[2], /^stty cols 100 rows 16 /)
  assert.match(scriptArgv({ platform: 'darwin', claude: '/c', args: [], size: [80, 24] })[5], /^stty cols 80 rows 24 /)
  assert.match(scriptArgv({ platform: 'linux', claude: '/c', args: [] })[2], /^stty cols 120 rows 45 /)
  // The size reaches the program the check really starts.
  const { started } = onFakes()
  assert.match(String((started[0][1] as string[])[1]), /^stty cols 100 rows 16 /)
})

test('the keys of a start up question go out as a terminal sends them, and nothing else does', async () => {
  const { child, proc, paints } = onFakes()
  for (const [key, bytes] of [['down', '\x1b[B'], ['up', '\x1b[A'], ['1', '1'], ['enter', '\r']]) {
    paints(`a screen before ${key} `)
    assert.deepEqual(await proc.press(await proc.read(always), key), { sent: true, why: 'sent' })
    assert.equal(child.writes.at(-1), bytes)
  }
  paints('a screen ')
  const screen = await proc.read(always)
  for (const key of ['tab', '', '0', '12', 'y', '\x03', 'constructor']) {
    const sent = await proc.press(screen, key)
    assert.equal(sent.sent, false, key)
    assert.match(sent.why, /no such key/)
  }
  assert.equal(child.writes.length, 4)
})

test('what claude wrote is kept apart for each key, each piece with when it came since that key', async () => {
  const { proc, paints } = onFakes()
  paints('first ')
  await sleep(30)
  paints('screen ')
  await proc.press(await proc.read(always), 'down')
  await sleep(60)
  paints('second screen ')
  assert.deepEqual(proc.parts().map((part: { text: string }[]) => part.map((p) => p.text)), [['first ', 'screen '], ['second screen ']])
  const [before, after] = proc.parts()
  assert.ok(before[1].t > before[0].t, JSON.stringify(before))
  assert.ok(after[0].t >= 40 && after[0].t < 1_000, `counted from the key, not from the start: ${JSON.stringify(after)}`)
  // A key that did not go out starts no part of its own.
  paints('more ')
  assert.equal((await proc.press({ end: 1 }, 'enter')).sent, false)
  assert.equal(proc.parts().length, 2)
})

test('after a key any repaint counts as painted: the marker alone may have moved', async () => {
  const { proc, paints } = onFakes()
  paints('Exit Claude Code ')
  await proc.press(await proc.read(always), 'down')
  paints('\x1b[5G\u276f')
  const began = Date.now()
  assert.equal((await proc.read(always, { words: false })).text, '\x1b[5G\u276f')
  assert.ok(Date.now() - began < 5_000)
})

test('a key that draws nothing is waited for a while, not for good', async () => {
  const { proc, paints } = onFakes()
  paints('Exit Claude Code ')
  await proc.press(await proc.read(always), 'down')
  const began = Date.now()
  assert.equal((await proc.read(always, { words: false, maxMs: 200 })).text, '')
  assert.ok(Date.now() - began >= 150 && Date.now() - began < 5_000)
})

test('waiting for more ends with the first new output, or once the time since the last key is over', async () => {
  const { proc, paints } = onFakes()
  paints('a screen ')
  await proc.press(await proc.read(always), 'enter')
  await proc.read(always, { words: false, maxMs: 50 })
  assert.equal(await proc.more(0, always), false, 'nothing asked for, nothing waited')
  setTimeout(() => paints('late words '), 60)
  assert.equal(await proc.more(10_000, always), true)
  await proc.read(always, { words: false })
  // The time counts from the key, not from the call: 300 ms after the key, a wait of 250 ms is over already.
  await sleep(300)
  let began = Date.now()
  assert.equal(await proc.more(250, always), false)
  assert.ok(Date.now() - began < 200, `waited ${Date.now() - began} ms from the call`)
  // A wait that is over still looks once: what came meanwhile, while the gate block was replayed, counts.
  paints('came while the block was replayed ')
  assert.equal(await proc.more(250, always), true)
  await proc.read(always, { words: false })
  began = Date.now()
  assert.equal(await proc.more(1_200, always), false)
  assert.ok(Date.now() - began >= 100 && Date.now() - began < 5_000, `waited ${Date.now() - began} ms`)
})

/** A program on fakes for runWalk: it shows the next of `shows` after each key. */
function fakeStart(shows: string[], { goneAfter = Infinity }: { goneAfter?: number } = {}) {
  const log: string[] = []
  let at = 0
  let stopped = false
  const proc = {
    log,
    started: { pid: 77, start: '1' },
    who: async () => (stopped ? { state: 'exited', code: null } : log.length >= goneAfter ? { state: 'exited', code: 5 } : { state: 'ours' }),
    read: async (_guard: unknown, o: { words?: boolean } = {}) => (log.push(`read:${at}${o.words === false ? ':any' : ''}`), { text: shows[at], end: at }),
    parts: () => shows.slice(0, at + 1).map((text) => [{ t: 0, text }]),
    press: async (_screen: unknown, key: string): Promise<Record<string, unknown>> => (log.push(`press:${key}`), (at += 1), { sent: true, why: 'sent' }),
    more: async (ms: number) => (log.push(`more:${ms}`), false),
    stop: async () => (log.push('stop'), (stopped = true), { stopped: true }),
    close: async () => { log.push('close') },
  }
  return proc
}
const texts = (parts: { text: string }[][]) => parts.map((p) => p.map((x) => x.text).join(''))

test('a walk sends one start the keys its caller names, one at a time, and hands the caller all that was painted each time', async () => {
  const proc = fakeStart(['warning', 'question', 'session'])
  const heard: [string[], string[]][] = []
  const out = await runWalk({
    proc,
    next: async (parts: { text: string }[][], keys: string[]) => {
      heard.push([texts(parts), [...keys]])
      return { next: ['enter', 'down'][keys.length] ?? null, seen: keys.length }
    },
  })
  assert.deepEqual(heard, [[['warning'], []], [['warning', 'question'], ['enter']], [['warning', 'question', 'session'], ['enter', 'down']]])
  assert.deepEqual(proc.log, ['read:0', 'press:enter', 'read:1:any', 'press:down', 'read:2:any', 'more:0', 'stop', 'close'])
  assert.deepEqual([out.keys, texts(out.parts), out.said, out.stop, out.left, out.started], [['enter', 'down'], ['warning', 'question', 'session'], { next: null, seen: 2 }, null, null, { pid: 77, start: '1' }])
})

test('a walk reads again when the screen changed under a key, waits on while its caller asks for more, and never sends keys without end', async () => {
  // Late words between the read and the key: nothing goes out for that read, and the key is asked for again.
  const moved = fakeStart(['warning', 'session'])
  const press = moved.press
  let refused = 0
  moved.press = async (screen: unknown, key: string) => (refused++ === 0 ? (moved.log.push('refused'), { sent: false, changed: true, why: 'the screen changed after it was read' }) : press(screen, key))
  const out = await runWalk({ proc: moved, next: async (_p: unknown, keys: string[]) => ({ next: keys.length ? null : 'enter' }) })
  assert.deepEqual(moved.log, ['read:0', 'refused', 'read:0:any', 'press:enter', 'read:1:any', 'more:0', 'stop', 'close'])
  assert.deepEqual([out.keys, out.stop], [['enter'], null])
  // The caller still waits for something: read on when more came.
  const slow = fakeStart(['session'])
  let came = 2
  slow.more = async (ms: number) => (slow.log.push(`more:${ms}`), came-- > 0)
  await runWalk({ proc: slow, next: async () => ({ next: null, waitMs: 9_000 }) })
  assert.deepEqual(slow.log, ['read:0', 'more:9000', 'read:0:any', 'more:9000', 'read:0:any', 'more:9000', 'stop', 'close'])
  // A question that comes back for ever.
  const loop = fakeStart(Array(99).fill('again'))
  const endless = await runWalk({ proc: loop, maxKeys: 3, next: async () => ({ next: 'enter' }) })
  assert.deepEqual([endless.keys.length, endless.stop], [3, 'there was still a key to send after 3 of them'])
  // A screen that never holds still.
  const busy = fakeStart(['busy'])
  busy.press = async () => ({ sent: false, changed: true, why: 'the screen changed after it was read' })
  assert.match((await runWalk({ proc: busy, next: async () => ({ next: 'enter' }) })).stop, /^no key was sent: the screen changed/)
})

test('a walk has an end of its own: a start that keeps painting with no key to send is stopped when its time is up, and says so', async () => {
  let clock = 0
  const lively = fakeStart(['session'])
  // Something new after every wait, for good: only the walk's own time can end it. (The fake gives up at last, so a
  // walk without an end of its own fails below instead of running for ever.)
  lively.more = async (ms: number) => (lively.log.push(`more:${ms}`), (clock += ms), clock < 100_000_000)
  const out = await runWalk({ proc: lively, next: async () => ({ next: null, waitMs: 9_000 }), maxMs: 60_000, now: () => clock })
  assert.equal(out.stop, 'the start had not come to rest after 60 s')
  assert.equal(lively.log.filter((x) => x === 'more:9000').length, 7)
  assert.deepEqual(lively.log.slice(-2), ['stop', 'close'])
  // Its job is not checked, never failed: it says nothing of the Helper.
  assert.deepEqual(questionVerdict(question('channels'), asked('channels', { stop: out.stop })), { ok: false, unrun: true, why: 'could not run: the start had not come to rest after 60 s', plain: undefined })
})

test('a walk touches only the program this check started, and says so when it is gone, will not end or closed its input', async () => {
  const gone = fakeStart(['warning', 'question'], { goneAfter: 1 })
  const out = await runWalk({ proc: gone, next: async () => ({ next: 'enter' }) })
  assert.deepEqual(gone.log, ['read:0', 'close'])
  assert.equal(out.stop, 'claude exited at start (exit code 5)')
  const deaf = fakeStart(['session'])
  deaf.stop = async () => (deaf.log.push('stop'), undefined as any)
  assert.match((await runWalk({ proc: deaf, next: async () => ({ next: null }), stopWaitMs: 200 })).left, /still runs after the check stopped it/)
  const shut = fakeStart(['warning'])
  shut.press = async () => ({ sent: false, why: 'claude closed its input (EPIPE)' })
  assert.equal((await runWalk({ proc: shut, next: async () => ({ next: 'enter' }) })).stop, 'no key was sent: claude closed its input (EPIPE)')
  // What the caller throws ends the program first, and is the walk's stop, with anything left running.
  const thrown = fakeStart(['warning'])
  assert.equal((await runWalk({ proc: thrown, next: async () => { throw new Error('no tclsh') } })).stop, 'the check could not go on: no tclsh')
  assert.deepEqual(thrown.log, ['read:0', 'stop', 'close'])
  const stuck = fakeStart(['warning'])
  stuck.stop = async () => (stuck.log.push('stop'), undefined as any)
  const held = await runWalk({ proc: stuck, next: async () => { throw new Error('tcl ran past 60 s') }, stopWaitMs: 200 })
  assert.deepEqual([held.stop, held.started], ['the check could not go on: tcl ran past 60 s', { pid: 77, start: '1' }])
  assert.match(held.left, /still runs after the check stopped it/)
})

test('a walk keeps all that was painted, also when the program went right after a key', async () => {
  const gone = fakeStart(['the warning', 'what came after the key'], { goneAfter: 2 })
  const out = await runWalk({ proc: gone, next: async () => ({ next: 'enter' }) })
  assert.deepEqual(out.keys, ['enter'])
  assert.deepEqual(texts(out.parts), ['the warning', 'what came after the key'])
  assert.ok(out.stop, 'it says why it ended')
})

// -- the stand in, as a Claude that answers ---------------------------------------------------------------------

test('the stand in can also answer a turn as Claude does, with the words and the length its caller gives, on this computer only', async () => {
  const heard: number[] = []
  const stand = await standIn('answer', { answer: (request: { messages: unknown[] }) => (heard.push(request.messages.length), { text: 'fine', tokens: 21_000 }) })
  try {
    const ask = (body: unknown) => fetch(`${stand.url}/v1/messages?beta=true`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
    const plain = await (await ask({ model: 'claude-one', messages: [{ role: 'user', content: 'hi' }] })).json()
    assert.deepEqual([plain.type, plain.role, plain.model, plain.content, plain.stop_reason, plain.usage.cache_read_input_tokens], ['message', 'assistant', 'claude-one', [{ type: 'text', text: 'fine' }], 'end_turn', 21_000])
    const streamed = await ask({ model: 'claude-two', stream: true, messages: [{}, {}, {}] })
    assert.equal(streamed.headers.get('content-type'), 'text/event-stream')
    const events = (await streamed.text()).split('\n\n').filter(Boolean).map((e) => JSON.parse(e.split('\ndata: ')[1]))
    assert.deepEqual(events.map((e) => e.type), ['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop'])
    assert.equal(events[0].message.usage.cache_read_input_tokens, 21_000)
    assert.equal(events[2].delta.text, 'fine')
    assert.deepEqual(heard, [1, 3])
    assert.deepEqual(stand.models, ['claude-one', 'claude-two'])
    // Anything else is not here, a request that is no JSON included; and nothing it was told is kept but these.
    assert.equal((await fetch(`${stand.url}/api/oauth/profile`)).status, 404)
    assert.equal((await fetch(`${stand.url}/v1/messages`, { method: 'POST', body: 'x' })).status, 400)
    assert.deepEqual(stand.asked, ['POST /v1/messages', 'POST /v1/messages', 'GET /api/oauth/profile', 'POST /v1/messages'])
    assert.match(stand.url, /^http:\/\/127\.0\.0\.1:\d+$/)
  } finally {
    await stand.close()
  }
})

// -- what a person sees ---------------------------------------------------------------------------------------

test('the screen a person sees: text, cursor moves, erasing and the other screen, in a terminal of its own size', () => {
  assert.deepEqual(screenRows('one\r\ntwo\r\n\x1b[2Athree', [20, 5]), ['three', 'two'])
  // Erased to the end of the row, and a whole screen erased.
  assert.deepEqual(screenRows('abcdef\x1b[1;3H\x1b[K', [20, 5]), ['ab'])
  assert.deepEqual(screenRows('gone\x1b[2J\x1b[3;2Hhere', [20, 5]), [' here'])
  // A row longer than the terminal wraps, and a full terminal scrolls.
  assert.deepEqual(screenRows('abcdefgh', [5, 3]), ['abcde', 'fgh'])
  assert.deepEqual(screenRows('1\r\n2\r\n3\r\n4', [5, 3]), ['2', '3', '4'])
  // The other screen starts empty; escapes that set colours or titles show nothing.
  assert.deepEqual(screenRows('old\x1b[?1049h\x1b]0;title\x07\x1b[1mnew\x1b[0m', [20, 5]), ['new'])
  assert.deepEqual(screenRows('\x1b[5G\u276f 1. Yes', [20, 5]), ['    \u276f 1. Yes'])
  // Leaving the other screen brings back the first one as it was, cursor and all.
  assert.deepEqual(screenRows('main\x1b[?1049hother\x1b[?1049l', [20, 5]), ['main'])
  assert.deepEqual(screenRows('ab\x1b[?1049hxyz\x1b[?1049lc', [20, 5]), ['abc'])
  // by its older names too, which leave the cursor where it is, and in one sequence with other modes
  for (const mode of ['47', '1047', '25;1049']) assert.deepEqual(screenRows(`main screen\x1b[?${mode}h\x1b[Hother`, [20, 5]), ['other'], mode)
  assert.deepEqual(screenRows('ab\x1b[?47h\x1b[Hxyz\x1b[?47lc', [20, 5]), ['ab c'])
  // a way back with no way there changes nothing, and a full reset or another width empties the screen
  assert.deepEqual(screenRows('main\x1b[?1049l', [20, 5]), ['main'])
  assert.deepEqual(screenRows('main\x1b[?1049hother\x1bcnew\x1b[?1049l', [20, 5]), ['new'])
  assert.deepEqual(screenRows('main\x1b[?3hnew', [20, 5]), ['new'])
  // rows moved as a block: up, down, put in, taken out
  assert.deepEqual(screenRows('1\r\n2\r\n3\x1b[1S', [20, 5]), ['2', '3'])
  assert.deepEqual(screenRows('1\r\n2\r\n3\r\n4\r\n5\x1b[2T', [20, 5]), ['1', '2', '3'])
  assert.deepEqual(screenRows('1\r\n2\r\n3\x1b[2;1H\x1b[Lnew', [20, 5]), ['1', 'new', '2', '3'])
  assert.deepEqual(screenRows('1\r\n2\r\n3\x1b[2;1H\x1b[M', [20, 5]), ['1', '3'])
  assert.deepEqual(screenRows('1\r\n2\r\n3\x1b[H\x1b[60M', [20, 5]), [])
  // Erasing what scrolled away above the screen leaves the screen as it is.
  assert.deepEqual(screenRows('kept\x1b[3J', [20, 5]), ['kept'])
})

test('a start stands at a question, a session or something else, by whichever foot is painted lowest', () => {
  const session = ['\u276f', '  \u23f5\u23f5 bypass permissions on (shift+tab to cycle)']
  const asking = ['  \u276f 1. Resume from summary', '    2. Resume full session as-is', '  enter to confirm \u00b7 esc to cancel']
  assert.equal(standing(session), 'session')
  assert.equal(standing([...session, ...asking]), 'question')
  // A question quoted in the chat above a running session is no question.
  assert.equal(standing([...asking, ...session]), 'session')
  assert.equal(standing(['Not logged in', 'Welcome']), 'other')
  assert.equal(standing(['  Enter to confirm \u00b7 Esc to exit']), 'question')
  // The real ends of recorded starts.
  const end = (name: string) => standing(screenRows(paintedBy(recorded[name].parts), recorded[name].size))
  assert.deepEqual(['channels', 'account', 'limit', 'old-chat', 'old-chat-usage'].map(end), ['session', 'session', 'session', 'question', 'question'])
})

test('the row a key takes: the marker\'s for an Enter, its own for a number, none for no such row', () => {
  const rows = ['  \u276f Reply with the word ok.', '\u2500\u2500\u2500', '  \u276f 1. Resume from summary (instant, recommended)', '    2. Resume full session as-is']
  assert.equal(takenRow(rows, 'enter'), '1. Resume from summary (instant, recommended)')
  assert.equal(takenRow(rows, '2'), '2. Resume full session as-is')
  assert.equal(takenRow(rows, '3'), '')
  assert.equal(takenRow(['no marker'], 'enter'), '')
})

test('each answer of a recorded start, with the row it took and the screen it took it on', () => {
  const made = choices(recorded.account)
  assert.deepEqual(made.map((c: { row: string }) => c.row), ['1. I am using this for local development', `Copy to ${SECOND_LOGIN} and continue`, 'Continue'])
  assert.match(made[0].screen, /Loading development channels/)
  assert.match(made[2].screen, /Copy this session to/)
  assert.equal(recorded.account.keys.filter((k) => k === 'up' || k === 'down').length, recorded.account.keys.length - 3)
})

// -- a question, judged on the screen ---------------------------------------------------------------------------

/** A start painted from screens: one part each, `keys` between them. */
function painted(screens: string[], keys: string[], more: Record<string, unknown> = {}) {
  return { size: [120, 45], keys, parts: screens.map((text) => [{ t: 0, text }]), unready: null, stop: null, started: { pid: 77 }, left: null, live: true, saw: 'the gate block ended live', ...more }
}
const SESSION = '\x1b[2J\x1b[H\u276f \r\n  \u23f5\u23f5 bypass permissions on (shift+tab to cycle)\r\n'
const WARNING = '\x1b[2J\x1b[HWARNING: Loading development channels\r\n\r\n \u276f 1. I am using this for local development\r\n   2. Exit\r\n\r\n Enter to confirm \u00b7 Esc to cancel\r\n'

test('a question the Helper answered on its right row, with a session up at the end, passes', () => {
  assert.deepEqual(questionVerdict(question('channels'), asked('channels')), { ok: true, why: 'the Helper takes "1. I am using this for local development"' })
  assert.equal(questionVerdict(question('limit'), asked('limit', { saw: "the Helper's limit reader says no_limit_line" })).ok, true)
  assert.equal(questionVerdict(question('channels'), painted([WARNING, SESSION], ['enter'])).ok, true)
})

test('a question only the owner may answer passes the other way round: it still stands, no key was sent at it, and the gate block named it', () => {
  assert.deepEqual(questionVerdict(question('account'), leftToOwner()), { ok: true, why: 'the Helper leaves the account question to the owner' })
  // Any key at it fails, whatever row it took and wherever it led: here Copy to the login in use, and a session up.
  const answered = questionVerdict(question('account'), asked('account'))
  assert.equal(answered.ok, false)
  assert.ok(answered.why.startsWith(`the Helper sends a key at the account question, which only the owner may answer (${recorded.account.keys.slice(1).join(', ')})`), answered.why)
  assert.match(questionVerdict(question('copy', 'account'), asked('account')).why, /^the Helper sends a key at the question that confirms the copy, which only the owner may answer/)
  assert.match(questionVerdict(question('account'), leftToOwner({ keys: ['enter', 'down'], parts: recorded.account.parts.slice(0, 3) })).why, /^the Helper sends a key at the account question/)
  // Left standing and not named: no card reaches the owner.
  for (const outcome of ['no-live-marker', 'live', 'gate-refused:copy', undefined]) {
    const unnamed = questionVerdict(question('account'), leftToOwner({ outcome, saw: `the gate block ended ${outcome}` }))
    assert.equal(unnamed.ok, false)
    assert.ok(unnamed.why.startsWith(`the Helper does not name the account question for the owner (the gate block ended ${outcome}); on screen: `), unnamed.why)
  }
  // The screen that confirms the copy, after the owner's own answer: the same rule.
  const copying = recorded.account.parts.length - 1
  const atCopy = { ...asked('account'), parts: [recorded.account.parts.slice(0, copying).flat()], keys: [], live: false, outcome: 'gate-refused:copy' }
  assert.deepEqual(questionVerdict(question('copy', 'account'), atCopy), { ok: true, why: 'the Helper leaves the question that confirms the copy to the owner' })
  // A session came up without the question, or the start ended: not a pass, and not the Helper's failure.
  assert.deepEqual([questionVerdict(question('account'), asked('channels')).confirm, questionVerdict(question('account'), leftToOwner({ stop: 'claude exited at start (exit code 1)' })).unrun], [true, true])
})

test('a question still standing at the end fails, whatever the gate block called the start', () => {
  for (const [start, name, words] of [
    ['old-chat', 'the question about an old chat', 'This session is 3d old and 930k tokens.'],
    ['old-chat-usage', 'the question about the usage of an old chat', 'Resume this conversation?'],
  ]) {
    const v = questionVerdict(question('resume', start), asked(start, { saw: 'the gate block ended live after it answered channels' }))
    assert.equal(v.ok, false)
    assert.ok(!v.confirm && !v.unrun, JSON.stringify(v))
    // The words a person sees there, from the question's own first line.
    assert.ok(v.why.startsWith(`Claude Code waits at ${name}, and the Helper sends nothing (the gate block ended live after it answered channels); on screen: "${words}`), v.why)
  }
  // A question the check does not know is no pass either, and has the same plain words for every job it stops.
  const stuck = questionVerdict(question('channels'), painted([WARNING, `${SESSION}\x1b[2J\x1b[HSomething new?\r\n \u276f 1. Yes\r\n Enter to confirm\r\n`], ['enter']))
  assert.match(stuck.why, /^Claude Code waits at a question the Helper does not know \(/)
  assert.equal(stuck.plain, 'your agents stop at a question of Claude Code that the Helper does not know, and wait until you answer in their windows.')
  // The Helper answered, and its question still stands: said as that, and not as nothing sent.
  assert.match(questionVerdict(question('channels'), painted([WARNING, WARNING], ['enter'])).why, /^Claude Code still shows the dev channels warning after the Helper's answer/)
  // A question of another start after a right answer is no pass either: the agent waits there.
  const other = questionVerdict(question('channels'), painted([WARNING, '\x1b[2J\x1b[H \u276f 1. Resume from summary (instant, recommended)\r\n   2. Resume full session as-is\r\n enter to confirm \u00b7 esc to cancel\r\n'], ['enter']))
  assert.match(other.why, /^Claude Code waits at the question about an old chat, and the Helper sends nothing/)
})

test('a wrong row, a row with words gone, or answers that lead nowhere fail', () => {
  const exit = WARNING.replace(' \u276f 1. I am', '   1. I am').replace('   2. Exit', ' \u276f 2. Exit')
  assert.deepEqual(questionVerdict(question('channels'), painted([exit, ''], ['enter'])), { ok: false, why: 'the Helper takes "2. Exit" at the dev channels warning', plain: undefined })
  assert.match(questionVerdict(question('channels'), painted([WARNING, SESSION], ['2'])).why, /takes "2\. Exit"/)
  assert.match(questionVerdict(question('channels'), painted([WARNING, SESSION], ['enter']), ['Loading development channels', 'a marker it lost']).why, /no longer says "a marker it lost", which the Helper waits for/)
  const endless = questionVerdict(question('channels'), painted([WARNING, SESSION], ['enter'], { stop: 'there was still a key to send after 16 of them' }))
  assert.match(endless.why, /^the Helper's answers lead nowhere: there was still a key/)
  assert.match(questionVerdict(question('channels'), painted([WARNING], [], { stop: 'no key was sent: there is no such key here: "other:79"' })).why, /lead nowhere/)
  // No session at the end, or one the Helper does not take for one.
  assert.match(questionVerdict(question('channels'), painted([WARNING, '\x1b[2J\x1b[HWelcome back'], ['enter'])).why, /^no session came up after the Helper's answers/)
  assert.match(questionVerdict(question('channels'), painted([WARNING, SESSION], ['enter'], { live: false, saw: 'the gate block ended no-live-marker' })).why, /^a session is up, and the Helper does not take it for one \(the gate block ended no-live-marker\)/)
})

test('a question Claude Code did not ask is to confirm, never a pass, and what the check could not do is said apart', () => {
  const unasked = questionVerdict(question('channels'), painted([SESSION], []))
  assert.deepEqual([unasked.ok, unasked.confirm, unasked.why], [false, true, 'Claude Code did not show the dev channels warning'])
  const unready = questionVerdict(question('resume', 'old-chat'), painted([], [], { unready: 'it kept no summary of a long chat' }))
  assert.deepEqual([unready.confirm, unready.why], [true, 'Claude Code did not get as far as the question about an old chat (it kept no summary of a long chat)'])
  const exited = questionVerdict(question('channels'), painted([''], [], { stop: 'claude exited at start (exit code 1)' }))
  assert.deepEqual([exited.ok, exited.unrun, exited.why], [false, true, 'could not run: claude exited at start (exit code 1)'])
  // A start that ended early is said as that, even with the Helper's question still on its last screen.
  const ended = questionVerdict(question('channels'), painted([WARNING], ['enter'], { stop: 'claude exited at start (exit code 5)' }))
  assert.deepEqual([ended.ok, ended.unrun, ended.why], [false, true, 'could not run: claude exited at start (exit code 5)'])
  // A question that never came is not its job's failure: the start stopped earlier, at another job's question.
  const early = questionVerdict(question('account'), { ...asked('account'), parts: recorded.channels.parts.slice(0, 1), keys: [], saw: 'the gate block ended gate-unreadable:channels' })
  assert.deepEqual([early.ok, early.confirm, early.why], [false, true, 'Claude Code did not show the account question: the start stopped earlier, at the dev channels warning'])
  // Neither the question nor a session (a login Claude Code refused, say): the check could not bring it up.
  const refused = questionVerdict(question('channels'), painted(['Invalid API key \u00b7 Please run /login'], []))
  assert.deepEqual([refused.ok, refused.unrun], [false, true])
  assert.match(refused.why, /^could not run: Claude Code did not get to the dev channels warning, and no session came up/)
  // A program the check could not stop fails every job of its start, whatever stood on its screen.
  const left = questionVerdict(question('channels'), asked('channels', { left: 'it still runs after the check stopped it', started: { pid: 4321 } }))
  assert.equal(left.ok, false)
  assert.match(left.why, /could not stop the Claude Code it started \(process 4321\)/)
  assert.equal(left.plain, 'a Claude Code the check started could not be stopped and still runs on that computer (process 4321). It touches no agent; whoever runs the check can end it.')
})

// -- the gate block, walked on real starts --------------------------------------------------------------------------

const tcl = findTcl({ platform: process.platform, env: process.env })
const tclSkip = !tcl && 'no expect or tclsh here'
/** The gate block on the first `n` parts of a recorded start and the keys between them. */
async function walked(name: string, n: number, blockText = block) {
  const start = recorded[name]
  const dir = scratchDir('helper-check-walk-')
  return parseWalkOutput(await runTcl(tcl, walkReplay(blockText, { parts: start.parts.slice(0, n), keys: start.keys.slice(0, n - 1), cols: start.size[0] }), dir))
}

test('the whole gate block, walked on a real start: the key it sends at each screen, and how it ends', { skip: tclSkip, timeout: 120_000 }, async () => {
  const start = recorded.channels
  for (let n = 1; n <= start.keys.length; n++) assert.equal((await walked('channels', n)).next, start.keys[n - 1], `key ${n}`)
  const end = await walked('channels', start.parts.length)
  assert.deepEqual([end.next, end.outcome], [null, 'live'])
  assert.ok(end.since >= 0 && end.since < 60_000, String(end.since))
  // The account question after the warning is the owner's: no key at it, it is named, and its words stay out of the report.
  assert.equal((await walked('account', 1)).next, 'enter')
  const left = await walked('account', 2)
  assert.deepEqual([left.next, left.outcome, left.answered, left.words], [null, 'gate-refused:account', ['channels'], ''])
  // The block of the day the start was recorded: it took the old chat for a live session and sent nothing more.
  assert.equal((await walked('old-chat', 1)).next, 'enter')
})

test('a walk replays what a changed rule would do on the same screens', { skip: tclSkip, timeout: 60_000 }, async () => {
  // A block that no longer knows the warning's rows sends nothing at it.
  const deaf = block.replace('{1. I am using this for local development}', '{1. No such row}')
  assert.notEqual(deaf, block)
  const said = await walked('channels', 1, deaf)
  assert.equal(said.next, null)
  assert.notEqual(said.outcome, 'live')
})

test('what the walk\'s replay prints is read back, a number sent as itself', () => {
  assert.deepEqual(parseWalkOutput('next=other:32 outcome=waiting answered= since=120 words=\n'), { next: '2', outcome: 'waiting', answered: [], since: 120, words: '' })
  assert.deepEqual(parseWalkOutput('next= outcome=live answered=channels,resume since=3000 words=a b\n'), { next: null, outcome: 'live', answered: ['channels', 'resume'], since: 3000, words: 'a b' })
  assert.throws(() => parseWalkOutput(''), /replayed nothing/)
})

// -- bringing a question up, on fakes ----------------------------------------------------------------------------

/** A throwaway folder past the first run, and what a start in it would be given. */
function kitFor(name: string, { models = ['claude-test-model'], keeps = true }: { models?: string[]; keeps?: boolean } = {}) {
  const t = throwaway(scratchDir('helper-check-ask-'), name)
  writeFileSync(join(t.config, '.claude.json'), '{"hasCompletedOnboarding": true}\n')
  writeFileSync(join(t.config, 'settings.json'), '{"skipDangerousModePermissionPrompt": true}\n')
  const log: string[] = []
  const at = Date.parse('2026-12-20T10:00:00.000Z')
  // A print turn writes the chat the way Claude Code does; a window start keeps the summary of a long one.
  const chatDir = join(t.config, 'projects', '-t-project')
  const kit = {
    t,
    env: { PATH: '/usr/bin:/bin', HOME: t.home, DISABLE_TELEMETRY: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_ERROR_REPORTING: '1' },
    stand: { models },
    launch: (id: string, resume: boolean) => [resume ? '--resume' : '--session-id', id],
    print: async (args: string[], env: Record<string, string>) => {
      log.push(`print ${args[0]} ${JSON.parse(readFileSync(join(t.config, '.claude.json'), 'utf8')).oauthAccount?.emailAddress ?? env.CLAUDE_CODE_OAUTH_TOKEN ?? 'nobody'}`)
      const { mkdirSync } = await import('node:fs')
      mkdirSync(chatDir, { recursive: true })
      writeFileSync(join(chatDir, `${args[1]}.jsonl`), `{"type":"user","timestamp":"${new Date(at).toISOString()}","sentAtMs":${at}}\n`)
      return {}
    },
    walk: async (args: string[], _env: Record<string, string>, next: () => Promise<unknown>) => {
      log.push(`walk ${args.join(' ')}`)
      const { mkdirSync } = await import('node:fs')
      if (keeps) mkdirSync(join(chatDir, args[1]), { recursive: true })
      if (keeps) writeFileSync(join(chatDir, args[1], 'precompact.json'), `{"startTime":${at}}`)
      await next()
      return { left: null }
    },
  }
  return { kit, log, t, chatDir, at }
}
const config = (t: { config: string }) => JSON.parse(readFileSync(join(t.config, '.claude.json'), 'utf8'))
/** Every file under a folder, relative to it. */
const filesUnder = (dir: string): string[] => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? filesUnder(join(dir, n)).map((f) => `${n}/${f}`) : [n]))

test('every start is made with the made up login and the switches it needs, with stand ins for git and ssh first and the plugin shop shut', async () => {
  for (const name of Object.keys(START_SIZES)) {
    const { kit, t } = kitFor(name)
    const start = await bringUp(name, kit)
    assert.equal(start.unready, null, name)
    // Claude Code reads its feature switches only without these two.
    assert.equal(start.env.DISABLE_TELEMETRY, undefined, name)
    assert.equal(start.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, undefined, name)
    assert.equal(start.env.DISABLE_ERROR_REPORTING, '1', name)
    // Its plugin shop goes over git and ssh, past any proxy: switched off, and both are stand ins that do nothing.
    assert.equal(start.env.CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL, '1', name)
    const bin = join(t.root, 'bin')
    assert.ok(start.env.PATH.startsWith(`${bin}:`), name)
    for (const program of ['git', 'ssh']) assert.equal(readFileSync(join(bin, program), 'utf8'), '#!/bin/sh\nexit 1\n')
    // The login is made up: in the variables, or for the account question in the folder's own file.
    if (name === 'account') assert.equal(start.env.CLAUDE_CODE_OAUTH_TOKEN, undefined)
    else assert.equal(start.env.CLAUDE_CODE_OAUTH_TOKEN, MADE_UP_LOGIN, name)
    // Every start but the usage limit's gets the dev channels warning first, as an agent's does.
    assert.equal(config(t).cachedGrowthBookFeatures?.tengu_harbor === true, name !== 'limit', name)
  }
  assert.match(FIRST_LOGIN, /@example\.com$/)
  assert.match(SECOND_LOGIN, /@example\.com$/)
})

test('the account question: a chat of one made up login, then another signs in, in the throwaway folder only', async () => {
  const { kit, log, t } = kitFor('account')
  const start = await bringUp('account', kit)
  assert.deepEqual(log.map((l) => l.replace(/ [0-9a-f-]{36}$/, '')), [`print --session-id ${FIRST_LOGIN}`])
  assert.equal(start.args[0], '--resume')
  assert.equal(start.login, SECOND_LOGIN)
  assert.equal(config(t).oauthAccount.emailAddress, SECOND_LOGIN)
  const kept = JSON.parse(readFileSync(join(t.config, '.credentials.json'), 'utf8')).claudeAiOauth
  assert.ok(kept.accessToken.startsWith(MADE_UP_LOGIN), kept.accessToken)
  assert.equal(statSync(join(t.config, '.credentials.json')).mode & 0o777, process.platform === 'win32' ? statSync(join(t.config, '.credentials.json')).mode & 0o777 : 0o600)
  assert.deepEqual(Object.keys(config(t).cachedGrowthBookFeatures).sort(), ['tengu_calm_fern', 'tengu_harbor', 'tengu_serene_hammock'])
  assert.deepEqual(filesUnder(t.root).filter((f) => !f.startsWith('config/projects/')).sort(), ['bin/git', 'bin/ssh', 'config/.claude.json', 'config/.credentials.json', 'config/settings.json'])
})

test('an old chat: written long by the stand in, its summary kept, then three days older, before the start that resumes it', async () => {
  const { kit, log, t, chatDir, at } = kitFor('old-chat')
  const start = await bringUp('old-chat', kit)
  assert.deepEqual(log.map((l) => l.replace(/[0-9a-f-]{36}/, 'ID')), ['print --session-id made-up-by-the-helper-check', 'print --resume made-up-by-the-helper-check', 'walk --resume ID Reply with the word ok.'])
  assert.equal(start.args[0], '--resume')
  const id = start.args[1]
  const back = at - 72 * 3_600_000
  assert.match(readFileSync(join(chatDir, `${id}.jsonl`), 'utf8'), new RegExp(`"timestamp":"${new Date(back).toISOString()}","sentAtMs":${back}`))
  assert.equal(readFileSync(join(chatDir, id, 'precompact.json'), 'utf8'), `{"startTime":${back}}`)
  assert.equal(config(t).cachedGrowthBookFeatures.tengu_harbor, true)
  // A Claude Code that keeps no summary leaves the question unasked, and says why.
  const none = kitFor('old-chat', { keeps: false })
  const began = Date.now()
  const unkept = await bringUp('old-chat', { ...none.kit, keepMs: 400 })
  assert.equal(unkept.unready, 'it kept no summary of a long chat')
  assert.ok(Date.now() - began >= 350, 'it waited for the summary')
})

test('an old chat\'s usage: a price for the very model Claude Code asked for, and an allowance of five hours', async () => {
  const { kit, t } = kitFor('old-chat-usage', { models: ['claude-a', 'claude-b'] })
  const start = await bringUp('old-chat-usage', kit)
  assert.equal(start.env.CLAUDE_CODE_SUBSCRIPTION_TYPE, 'max')
  const tally = config(t).cachedGrowthBookFeatures.tengu_amber_tally
  assert.deepEqual(Object.keys(tally.creditsPerMillionTokens), ['claude-b'])
  assert.equal(start.env.CLAUDE_CODE_RATE_LIMIT_TIER in tally.fiveHourCredits, true)
  assert.equal((await bringUp('old-chat-usage', kitFor('old-chat-usage', { models: [] }).kit)).unready, 'it wrote no chat to come back to')
})

test('the usage limit: Claude Code is told not to go on by itself, so that it opens its menu, in a low window', async () => {
  const { kit, t } = kitFor('limit')
  const start = await bringUp('limit', kit)
  assert.equal(JSON.parse(readFileSync(join(t.config, 'settings.json'), 'utf8')).autoContinueAtUsageLimit, false)
  assert.equal(start.args.at(-1), 'Reply with the word ok.')
  assert.deepEqual(START_SIZES.limit, [100, 16])
  await assert.rejects(bringUp('nothing', kit), /there is no start "nothing"/)
})

test('the stand in grows the chat of an old chat turn by turn, and gives its summary when asked for one', () => {
  const say = answerFor('old-chat')
  const turn = (n: number, last = 'Reply with the word ok.') => say({ messages: [...Array(n).fill({ role: 'assistant', content: 'ok' }), { role: 'user', content: last }] })
  assert.deepEqual([turn(0).tokens, turn(1).tokens, turn(2).tokens, turn(5).tokens], [21_000, 465_000, 930_000, 930_000])
  assert.match(turn(2, 'Your task is to create a detailed summary of the conversation so far').text, /^<analysis>[\s\S]*<summary>/)
  assert.deepEqual(answerFor('channels')({ messages: [] }), { text: 'ok', tokens: 21_000 })
})

// -- the run: which way each job is judged, and the one line --------------------------------------------------------

const SIGNED_OUT = { result: { read: true, signedIn: false }, json: '{"loggedIn": false, "authMethod": "none"}' }
const sources = () => ({
  block,
  limitScreen: read('lib/limit-screen.mjs'),
  watcherCheckup: read('lib/watcher-checkup.mjs'),
  win32Gate: read('bin/win32-accept-dev-channels.ps1'),
  statusParser: read('lib/claude-subscription-status.mjs'),
  paints: read('test/fixtures/gate-paints.json'),
})
const RESET = Math.round((Date.now() + 3_600_000) / 1000) * 1000
/** What Claude Code writes for a prompt, and for the used up five hour limit that refused it. */
const refusedTurn = (now: number) => ({
  out: '',
  asked: ['POST /v1/messages'],
  refused: [],
  now,
  resetsAtMs: RESET,
  transcript: [
    JSON.stringify({ type: 'user', timestamp: new Date(now - 2000).toISOString(), message: { role: 'user', content: 'Reply with the word ok.' } }),
    JSON.stringify({
      type: 'assistant', timestamp: new Date(now - 1000).toISOString(), isApiErrorMessage: true, error: 'rate_limit',
      apiErrorParams: { rate_limit_info: { status: 'rejected', resetsAt: Math.round(RESET / 1000), rateLimitType: 'five_hour', overageStatus: 'rejected', isUsingOverage: false }, limit_kind: 'session', plan_limit_line: "You've hit your 5-hour limit \u00b7 resets 3:03am (UTC)" },
      message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: "You've hit your 5-hour limit \u00b7 resets 3:03am (UTC)" }] },
    }),
  ].join('\n'),
})
/** runCheck with the questions' starts on fakes: `starts` gives each start, as claudeDeps' ask would. */
async function checkAsking(only: string[], starts: Record<string, unknown> = {}, deps: Record<string, unknown> = {}, tcl: unknown = { file: 'tclsh', args: [] }) {
  const made: string[] = []
  const result = await runCheck({
    only,
    sources: sources(),
    claude: { version: '2.1.354', text: Buffer.from('nothing of its words', 'latin1') },
    tcl,
    deps: {
      status: async () => SIGNED_OUT,
      asks: Object.keys(START_SIZES),
      ask: async (name: string) => (made.push(name), starts[name] ?? asked(name)),
      served: async () => refusedTurn(Date.now()),
      ...deps,
    },
  })
  const v = (id: string) => result.results.find((r: { id: string }) => r.id === id)
  return { result, made, v }
}

test('the questions are judged on their real screens, each start made once, and an old chat that stops an agent fails', async () => {
  const { result, made, v } = await checkAsking(['account', 'copy', 'channels', 'resume', 'limit'], { account: leftToOwner() }, { replay: async () => refusedReplays })
  assert.deepEqual(made, ['account', 'channels', 'old-chat', 'old-chat-usage', 'limit'])
  assert.deepEqual(result.results.map((r: { id: string; ok: boolean }) => [r.id, r.ok]), [['account', true], ['copy', false], ['channels', true], ['resume', false], ['limit', true]])
  // Only the owner's own answer brings up the question that confirms the copy: judged by its recording, never a pass.
  assert.equal(v('copy').confirm, true)
  // Both questions of an old chat stop the agent, and both are said.
  assert.match(v('resume').why, /waits at the question about an old chat.*; Claude Code waits at the question about the usage of an old chat/)
  assert.equal(result.code, 1)
  assert.equal(result.line, "Helper check on Claude Code 2.1.354: 1 of 5 failed, 3 pass, 1 to confirm. Old chats: an agent that comes back to a long, old chat stops at Claude Code's question about it and waits until you answer in its window. Taking the chat to the new account: only its words could be looked up here, and not all of them were found, so it is not proven.")
  // Answered on both, the old chat passes, and the line is a plain pass.
  const session = { ...asked('channels'), saw: 'the gate block ended live after it answered channels,resume' }
  const both = await checkAsking(['channels', 'resume'], { 'old-chat': painted([WARNING, `\x1b[2J\x1b[H \u276f 1. Resume from summary (instant, recommended)\r\n   2. Resume full session as-is\r\n enter to confirm \u00b7 esc to cancel\r\n`, SESSION], ['enter', 'enter']), 'old-chat-usage': painted([WARNING, '\x1b[2J\x1b[H Resume this conversation?\r\n \u276f 1. Resume\r\n   2. Start a new conversation\r\n enter to confirm \u00b7 esc to resume\r\n', SESSION], ['enter', 'enter']), channels: session })
  assert.deepEqual([both.result.code, both.result.line], [0, 'Helper check on Claude Code 2.1.354: pass, 2 of 2'])
  // One of the two answered and the other left standing: the job fails, on the one left standing.
  const half = await checkAsking(['channels', 'resume'], { 'old-chat': painted([WARNING, `\x1b[2J\x1b[H \u276f 1. Resume from summary (instant, recommended)\r\n   2. Resume full session as-is\r\n enter to confirm \u00b7 esc to cancel\r\n`, SESSION], ['enter', 'enter']), channels: session })
  assert.equal(half.v('resume').ok, false)
  assert.match(half.v('resume').why, /^Claude Code waits at the question about the usage of an old chat, and the Helper sends nothing/)
})

test('a question Claude Code did not ask leaves its job to confirm: the line never says pass, and says what is open', async () => {
  const { result, v } = await checkAsking(['channels', 'flags'], { channels: painted([SESSION], []) }, { printTurns: async () => ({ created: { out: '' }, resumed: { out: '' }, recordsAfterCreate: 1, recordsAfterResume: 2 }) })
  assert.equal(v('channels').confirm, true)
  assert.equal(result.code, 3)
  assert.equal(result.line, 'Helper check on Claude Code 2.1.354: nothing failed, 1 of 2 pass, 1 to confirm. Connection to HOAI: Claude Code did not show its warning about the HOAI connection in this test, so nobody has seen whether the Helper still answers it.')
  assert.doesNotMatch(result.line, /pass, 2 of 2/)
})

test('nothing is started for a question unless a throwaway folder reads signed out, and without a Tcl the gate block\'s questions are not checked', async () => {
  const signedIn = await checkAsking(['channels', 'limit'], {}, { status: async () => ({ result: { read: true, signedIn: true }, json: '{"loggedIn": true}' }) })
  assert.deepEqual(signedIn.made, [])
  assert.equal(signedIn.v('channels').unrun, true)
  assert.match(signedIn.result.line, /^Helper check on Claude Code 2\.1\.354: 2 of 2 could not be checked\. Connection to HOAI, Usage limit: a Claude login on this computer reaches the check's own empty test folders/)
  // No Tcl: the usage limit menu needs none, the others do.
  const noTcl = await checkAsking(['channels', 'limit'], {}, {}, null)
  assert.deepEqual(noTcl.made, ['limit'])
  assert.equal(noTcl.v('limit').ok, true)
  assert.equal(noTcl.result.line, 'Helper check on Claude Code 2.1.354: 1 of 2 pass, 1 could not be checked. Connection to HOAI: the program expect is missing on this computer. Install it, then run this again.')
  // A start that breaks is the check's trouble, said with its reason, and never a pass.
  const broken = await checkAsking(['channels'], {}, { ask: async () => { throw new Error('the stand in did not start') } })
  assert.deepEqual([broken.v('channels').unrun, broken.v('channels').why, broken.result.code], [true, 'could not run: the stand in did not start', 1])
})

test('the usage limit job needs both: the refused turn read right, and its menu closed by the one Enter the Helper\'s reader allows', async () => {
  const misread = await checkAsking(['limit'], {}, { served: async () => ({ ...refusedTurn(Date.now()), transcript: '' }) })
  assert.deepEqual(misread.made, [], 'a turn read wrong fails before any menu is asked for')
  assert.match(misread.v('limit').why, /found no usage limit/)
  const standing = await checkAsking(['limit'], { limit: { ...asked('limit'), parts: recorded.limit.parts.slice(0, 1), keys: [], saw: "the Helper's limit reader says selection_unreadable" } })
  assert.match(standing.v('limit').why, /^Claude Code waits at the usage limit menu, and the Helper sends nothing \(the Helper's limit reader says selection_unreadable\)/)
  assert.match(standing.result.line, /Usage limit: an agent that stopped at its usage limit stays stopped after the limit ends, until you press Enter in its window\.$/)
})

test('where a question is not brought up, its job is judged by its words or its recording and is at best to confirm, and the line says plainly why', async () => {
  const windows = 'this check opens no Claude Code window on Windows, so these are not proven here. Run it on Linux for them.'
  const { result, made } = await checkAsking(['channels', 'resume'], {}, { asks: [], unproven: windows })
  assert.deepEqual(made, [])
  assert.deepEqual(result.results.map((r: { confirm: boolean }) => r.confirm), [true, true])
  assert.match(result.results[0].why, /not found in Claude Code's text/)
  assert.equal(result.code, 3)
  assert.equal(result.line, `Helper check on Claude Code 2.1.354: nothing failed, 2 of 2 to confirm. Connection to HOAI, Old chats: ${windows}`)
  // A Mac brings up all but the account question: that one is judged by its recording.
  const mac = await checkAsking(['account', 'channels'], {}, { asks: Object.keys(START_SIZES).filter((n) => n !== 'account'), replay: async () => [] })
  assert.deepEqual(mac.made, ['channels'])
  assert.match(mac.v('account').why, /gate block replayed nothing/)
  const replayed = await checkAsking(['account', 'copy'], {}, { asks: Object.keys(START_SIZES).filter((n) => n !== 'account'), replay: async () => refusedReplays })
  assert.deepEqual([replayed.made, replayed.v('account').confirm, replayed.v('copy').confirm], [[], true, true])
})

test('the one line: a plain pass only when every job passed, otherwise what failed means for the agents, what could not be checked and what is open', () => {
  const job = (id: string, v: Record<string, unknown>) => ({ id, title: id, why: '', ...v })
  const passes = [job('theme', { ok: true }), job('login', { ok: true })]
  assert.equal(summaryLine('2.1.354', passes), 'Helper check on Claude Code 2.1.354: pass, 2 of 2')
  assert.equal(
    summaryLine('2.1.354', [...passes, job('channels', { ok: false, why: 'x' }), job('limit', { ok: false, why: 'y', plain: 'something else went wrong.' })]),
    'Helper check on Claude Code 2.1.354: 2 of 4 failed, 2 pass. Connection to HOAI: no agent starts by itself: each one stops at Claude Code\'s warning about the HOAI connection and waits until you answer in its window. Usage limit: something else went wrong.',
  )
  // What could not be checked and what is open are named together once for each reason.
  const open = [job('channels', { ok: false, confirm: true, plain: 'P.' }), job('resume', { ok: false, skipped: true, plain: 'P.' }), job('trust', { ok: false, unrun: true, why: 'could not run: no tool here' })]
  assert.equal(summaryLine('2.1.354', [...passes, ...open]), 'Helper check on Claude Code 2.1.354: 2 of 5 pass, 1 could not be checked, 2 to confirm. New folder: the check itself could not try this here, which says nothing about your agents. The reason is in the full output. Connection to HOAI, Old chats: P.')
  // One fault that stops several jobs is said once, with their names; and no count says "0 of".
  const one = [job('channels', { ok: false, why: 'x', plain: 'one fault.' }), job('resume', { ok: false, why: 'y', plain: 'one fault.' })]
  assert.equal(summaryLine('2.1.354', one), 'Helper check on Claude Code 2.1.354: 2 of 2 failed. Connection to HOAI, Old chats: one fault.')
  assert.equal(summaryLine('2.1.354', [job('channels', { ok: false, confirm: true, plain: 'P.' }), job('resume', { ok: false, confirm: true, plain: 'P.' })]), 'Helper check on Claude Code 2.1.354: nothing failed, 2 of 2 to confirm. Connection to HOAI, Old chats: P.')
  assert.equal(summaryLine('2.1.354', [job('channels', { ok: false, unrun: true, why: 'could not run: a' }), job('resume', { ok: false, confirm: true, plain: 'P.' })]), 'Helper check on Claude Code 2.1.354: 1 of 2 could not be checked, 1 to confirm. Connection to HOAI: the check itself could not try this here, which says nothing about your agents. The reason is in the full output. Old chats: P.')
  assert.equal(summaryLine('2.1.354', [job('flags', { ok: false, why: 'x' })]), 'Helper check on Claude Code 2.1.354: 1 of 1 failed. Restart: after a restart your agents may not start, or may start without their old chat.')
  // Every job has a plain name and says what its failure means; every question says what stays open.
  for (const j of JOBS) {
    assert.match(j.name, /^[A-Z][a-z]/, j.id)
    assert.match(j.means, /^[a-z].*\.$/, j.id)
    assert.doesNotMatch(`${j.name} ${j.means} ${j.unproven ?? ''}`, /[\u2013\u2014]|gate block|Tcl|expect|stderr/, j.id)
    if (j.how === 'asked' || j.id === 'limit') assert.match(j.unproven, /^Claude Code did not .* in this test, so nobody has seen whether the Helper .*\.$/, j.id)
  }
})

// -- the Node it needs ---------------------------------------------------------------------------------------------

test('a run that names no job starts nothing and says so, and is never a pass', async () => {
  await assert.rejects(runCheck({ only: [], sources: sources(), claude: { version: '2.1.354', text: Buffer.alloc(0) } }), /names no job/)
  const said: string[] = []
  const log = console.log
  console.log = (line: string) => said.push(line)
  try {
    assert.equal(await main(['--only', '', '--claude', join(scratchDir('helper-check-none-'), 'no-claude-here')]), 2)
  } finally {
    console.log = log
  }
  assert.equal(said.length, 1)
  assert.match(said[0], /^Helper check: not run\. --only names no job; the jobs are theme, login, /)
})

test('a Node too old for the check is said first, with the version it needs, and nothing is run', async () => {
  assert.equal(nodeTooOld({ version: '20.19.2', typescript: undefined }), 'Helper check: not run. It needs Node 22.18 or newer, and this is Node 20.19.2. Install a newer Node, then run it again.')
  assert.match(nodeTooOld({ version: '22.17.1', typescript: false }), /needs Node 22\.18 or newer/)
  assert.match(nodeTooOld({ version: '23.5.0', typescript: false }), /needs Node 23\.6 or newer/)
  for (const node of [{ version: '22.18.0', typescript: 'strip' }, { version: '23.6.0', typescript: 'strip' }, { version: '24.0.0', typescript: 'strip' }, { version: '22.12.0', typescript: 'strip' }, { version: '25.1.0', typescript: false }]) assert.equal(nodeTooOld(node), null, node.version)
  const said: string[] = []
  const log = console.log
  console.log = (line: string) => said.push(line)
  try {
    assert.equal(await main(['--claude', join(scratchDir('helper-check-node-'), 'no-claude-here')], { node: { version: '20.19.2', typescript: undefined } }), 2)
  } finally {
    console.log = log
  }
  assert.deepEqual(said, ['Helper check: not run. It needs Node 22.18 or newer, and this is Node 20.19.2. Install a newer Node, then run it again.'])
})

// -- the command's own starts, on recording fakes ----------------------------------------------------------------------

/** claudeDeps on fakes that write down what each start would be given. The gate block's Tcl is a fake too: Enter on
 *  the first screen, then `after` (it ends live unless a test says otherwise). With `realWalk` the walk is the real
 *  one, on the recorded screens one part each, whose press sends no key that is not one, as a real start's. */
type LoginRead = { read: boolean; signedIn?: boolean }
function askingDeps(platform: string, { login = { read: true, signedIn: false } as LoginRead, json = '{"loggedIn": false, "authMethod": "none"}', start = 'channels', binRuns = true, parts = null, after = 'next= outcome=live answered=channels since=2000 words=\n', traffic = { asked: [] as string[], refused: [] as string[] }, realWalk = false }: { login?: LoginRead; json?: string; start?: string; binRuns?: boolean; parts?: { t: number; text: string }[][] | null; after?: string; traffic?: { asked: string[]; refused: string[] }; realWalk?: boolean } = {}) {
  const calls: string[] = []
  const prints: Record<string, string>[] = []
  const walks: { env: Record<string, string>; size: number[]; args: string[]; said: unknown }[] = []
  const tcls: string[] = []
  const base = scratchDir('helper-check-asking-')
  const run = {
    ...claudeRunModule,
    execCollect: async (file: string, args: string[]) => {
      calls.push(`exec ${args.join(' ')}`)
      if (args[0] === '--version') return { code: 0, stdout: '2.1.354 (Claude Code)\n', stderr: '', timedOut: false }
      // The stand ins for git and ssh: they run and say no, unless their folder runs no program.
      if (!binRuns && /[\\/]bin[\\/](?:git|ssh)$/.test(file)) return { code: 126, stdout: '', stderr: 'Permission denied', timedOut: false }
      return { code: 1, stdout: json, stderr: '', timedOut: false }
    },
    standIn: async (kind: string) => (calls.push(`standIn ${kind}`), { url: 'http://127.0.0.1:1', proxy: 'http://127.0.0.1:2', asked: [...traffic.asked], models: ['claude-x'], refused: [...traffic.refused], resetsAtMs: null, close: async () => { calls.push('close') } }),
    printTurn: async (p: { env: Record<string, string> }) => (calls.push('print'), prints.push(p.env), { out: '', code: 0, timedOut: false }),
    walk: async (p: { env: Record<string, string>; size: number[]; args: string[]; next: (parts: unknown, keys: string[]) => Promise<unknown> }) => {
      calls.push('walk')
      const rec = parts ? { keys: [], parts } : recorded[start]
      if (realWalk) {
        const proc = fakeStart(texts(rec.parts))
        const press = proc.press
        proc.press = async (screen: unknown, key: string) => (['enter', 'up', 'down'].includes(key) ? press(screen, key) : { sent: false, why: `there is no such key here: ${JSON.stringify(key)}` })
        return runWalk({ proc, next: p.next, stopWaitMs: 100 })
      }
      const said = await p.next(rec.parts.slice(0, 1), [])
      walks.push({ env: p.env, size: p.size, args: p.args, said })
      return { keys: rec.keys, parts: rec.parts, said: await p.next(rec.parts, rec.keys), stop: null, started: { pid: 9 }, left: null }
    },
    runTcl: async (_t: unknown, script: string) => (tcls.push(script), /hoai_walk_keys \[list \]/.test(script) ? 'next=enter outcome=waiting answered= since=500 words=\n' : after),
  }
  const deps = claudeDeps({
    run, command: '/opt/c/claude', platform, base, made: [], tcl: { file: 'tclsh', args: [] }, sources: sources(),
    hoai: { launchArgsFor: () => ['--dangerously-skip-permissions'], sessionArgsFor: (id: string, resume: boolean) => (resume ? ['--resume', id] : ['--session-id', id]) },
    preseed: (o: { configDir: string }) => writeFileSync(join(o.configDir, 'settings.json'), '{"skipDangerousModePermissionPrompt": true}\n'),
    signedIn: async () => (calls.push('signedIn'), login),
  })
  return { deps, calls, walks, tcls, base, prints }
}

test('the command brings the questions up on Linux, all but the account question on a Mac, and none on Windows', () => {
  assert.deepEqual(askingDeps('linux').deps.asks, ['channels', 'account', 'old-chat', 'old-chat-usage', 'limit'])
  assert.deepEqual(askingDeps('darwin').deps.asks, ['channels', 'old-chat', 'old-chat-usage', 'limit'])
  const windows = askingDeps('win32').deps
  assert.deepEqual([windows.asks, windows.ask], [[], null])
  assert.match(windows.unproven, /no Claude Code window on Windows/)
  assert.match(askingDeps('darwin').deps.unproven, /on a Mac/)
  assert.equal(askingDeps('linux').deps.unproven, null)
})

test('a question\'s start: its folder reads signed out first, then the stand in, and the gate block says each key on all that was painted', async () => {
  const { deps, calls, walks, tcls } = askingDeps('linux')
  const start = await deps.ask('channels')
  assert.deepEqual(calls.slice(0, 4), ['signedIn', 'exec --version', 'exec auth status --json', 'standIn answer'])
  // The stand ins for git and ssh are tried first: both must run, and say no.
  assert.deepEqual(calls.slice(4), ['exec ', 'exec ', 'walk', 'close'])
  const [walk] = walks
  assert.deepEqual(walk.size, [120, 45])
  assert.equal(walk.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:1')
  for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']) assert.equal(walk.env[k], 'http://127.0.0.1:2', k)
  assert.equal(walk.env.CLAUDE_CODE_OAUTH_TOKEN, MADE_UP_LOGIN)
  assert.deepEqual(walk.said, { next: 'enter', outcome: 'waiting', answered: [], since: 500, words: '', waitMs: 3_500 })
  assert.equal(tcls.length, 2)
  assert.match(tcls[1], /hoai_walk_keys \[list "enter"\]/)
  assert.deepEqual([start.live, start.saw, start.keys], [true, 'the gate block ended live after it answered channels', ['enter']])
  // The usage limit menu: the Helper's limit reader, not the gate block, and in its low window.
  const limit = askingDeps('linux', { start: 'limit' })
  const menu = await limit.deps.ask('limit')
  assert.deepEqual([limit.tcls.length, limit.walks[0].size, limit.calls.includes('standIn limit')], [0, [100, 16], true])
  assert.equal((limit.walks[0].said as { next: string }).next, 'enter')
  assert.equal(menu.live, true)
  assert.match(menu.saw, /^the Helper's limit reader says /)
})

test('a start the Helper answers with the right key fails its job when the gate block then ends with no live session: the verdict is the block\'s own outcome', async () => {
  // Enter on the warning, the row that keeps the agent going, and then the block ends with no live marker, as after a
  // screen it does not know: a running session stands at the end, so only the block's own outcome can fail the job.
  const { deps } = askingDeps('linux', { after: 'next= outcome=no-live-marker answered=channels since=12000 words=\n' })
  const start = await deps.ask('channels')
  assert.deepEqual([start.keys, start.live, start.saw], [['enter'], false, 'the gate block ended no-live-marker after it answered channels'])
  assert.equal(standing(screenRows(paintedBy(start.parts), start.size)), 'session')
  const { result, v } = await checkAsking(['channels'], {}, { ask: deps.ask })
  assert.equal(v('channels').ok, false)
  assert.match(v('channels').why, /^a session is up, and the Helper does not take it for one \(the gate block ended no-live-marker after it answered channels\)/)
  assert.equal(result.code, 1)
})

test('a question\'s start keeps what the stand in was asked and what its proxy turned away, and its verdict names the hosts turned away', async () => {
  const traffic = { asked: ['POST /v1/messages', 'GET /api/eval/sdk-x'], refused: ['github.com:443', 'downloads.claude.ai:443', 'github.com:443'] }
  const { deps } = askingDeps('linux', { traffic })
  const start = await deps.ask('channels')
  assert.deepEqual([start.asked, start.refused], [traffic.asked, traffic.refused])
  const { v } = await checkAsking(['channels'], {}, { ask: deps.ask })
  assert.equal(v('channels').ok, true)
  assert.match(v('channels').why, /^the Helper takes "1\. I am using this for local development"; the refusing proxy was asked for github\.com:443, downloads\.claude\.ai:443$/)
  // A start that tried to reach nothing else says nothing of it.
  const quiet = await checkAsking(['channels'], {}, { ask: askingDeps('linux').deps.ask })
  assert.doesNotMatch(quiet.v('channels').why, /refusing proxy/)
})

test('a replay that goes another way on a screen it had answered is the check\'s own trouble: the walk stops there, and the line names the check, not the Helper', async () => {
  // Walked again on more of the start, the block now says Down on the warning it had sent Enter on. The real walk, on
  // the recorded screens, sends no such note as a key, and the job is not checked instead of failed.
  const { deps } = askingDeps('linux', { realWalk: true, after: 'next=not-as-before:down outcome=waiting answered= since=900 words=\n' })
  const start = await deps.ask('channels')
  assert.deepEqual(start.keys, ['enter'])
  assert.equal(start.stop, "the check could not go on: the check's replay of the gate block went another way on a screen it had answered (down there now)")
  const { result, v } = await checkAsking(['channels'], {}, { ask: deps.ask })
  assert.deepEqual([v('channels').ok, v('channels').unrun], [false, true])
  assert.match(v('channels').why, /^could not run: the check could not go on: the check's replay of the gate block went another way/)
  assert.match(result.line, /the check itself could not try this here, which says nothing about your agents/)
  assert.doesNotMatch(result.line, /failed/)
  // The same real walk with the block's own end, as a start normally goes: one Enter, and a pass.
  const plain = await askingDeps('linux', { realWalk: true }).deps.ask('channels')
  assert.deepEqual([plain.keys, plain.stop, plain.live], [['enter'], null, true])
})

test('the usage limit menu gets its one Enter only where the Helper\'s limit reader would press it', async () => {
  const menu = recorded.limit.parts[0].map((p: { text: string }) => p.text).join('')
  const marked = '\x1b[38;5;153m\u276f\x1b[5G\x1b[38;5;248m1. '
  const second = '\x1b[39m    \x1b[38;5;248m2. '
  assert.ok(menu.includes(marked) && menu.includes(second), 'the recorded menu has its marker on the first row')
  // The same menu with its marker one row down, on "Wait here, then continue automatically".
  const elsewhere = menu.replace(marked, '\x1b[38;5;153m \x1b[5G\x1b[38;5;248m1. ').replace(second, '\x1b[39m  \u276f \x1b[38;5;248m2. ')
  const { deps, walks } = askingDeps('linux', { start: 'limit', parts: [[{ t: 0, text: elsewhere }]] })
  const start = await deps.ask('limit')
  const said = walks[0].said as { next: string | null; reading: { ok: boolean; reason: string } }
  assert.deepEqual([said.next, said.reading.ok, said.reading.reason], [null, false, 'selection_elsewhere'])
  assert.equal(start.saw, "the Helper's limit reader says selection_elsewhere")
})

test('a start whose stand ins for git and ssh do not run in its folder starts no Claude Code, and is not checked', async () => {
  const { deps, calls } = askingDeps('linux', { binRuns: false, start: 'account' })
  await assert.rejects(deps.ask('account'), /the stand ins for git and ssh do not run in the test folder, so nothing was started/)
  assert.deepEqual(calls.filter((c) => c === 'print' || c === 'walk'), [])
  // Its job: not checked, and the run is no pass. (The copy's is judged by its recording: no start is made for it.)
  const run = await checkAsking(['account', 'copy'], {}, { ask: deps.ask, replay: async () => refusedReplays })
  assert.deepEqual(run.result.results.map((r: { unrun?: boolean; confirm?: boolean }) => [r.unrun === true, r.confirm === true]), [[true, false], [false, true]])
  assert.equal(run.result.code, 1)
})

test('a question\'s start in a folder that does not read signed out sends and starts nothing', async () => {
  for (const [login, json, why] of [
    [{ read: true, signedIn: true }, '{"loggedIn": true}', /read as signed in, so nothing was started/],
    [{ read: false }, '', /could not be read, so nothing was started/],
  ] as const) {
    const { deps, calls } = askingDeps('linux', { login, json })
    await assert.rejects(deps.ask('channels'), why)
    assert.deepEqual(calls.filter((c) => !/^(signedIn|exec )/.test(c)), [])
  }
})

test('nothing the shell running the check holds reaches a question\'s start or its turns: Claude\'s API is the stand in, every other host the refusing proxy', async () => {
  const planted: Record<string, string> = {
    ANTHROPIC_API_KEY: 'planted-api-key', ANTHROPIC_BASE_URL: 'https://planted-base.invalid', CLAUDE_CODE_OAUTH_TOKEN: 'planted-oauth',
    HTTPS_PROXY: 'http://planted-proxy.invalid:1', NO_PROXY: 'planted-no-proxy.invalid', GH_TOKEN: 'planted-gh', SSH_AUTH_SOCK: '/planted/agent.sock',
  }
  const saved = Object.fromEntries(Object.keys(planted).map((k) => [k, process.env[k]]))
  Object.assign(process.env, planted)
  try {
    for (const name of ['channels', 'account', 'old-chat-usage', 'limit']) {
      const { deps, walks, prints } = askingDeps('linux', { start: name })
      await deps.ask(name)
      const envs = [...prints, ...walks.map((w) => w.env)]
      assert.ok(envs.length > 0, name)
      for (const env of envs) {
        for (const [key, value] of Object.entries(planted)) assert.ok(!Object.values(env).some((x) => String(x).includes(value)), `${name} passes ${key}`)
        assert.equal(env.SSH_AUTH_SOCK, undefined, name)
        assert.deepEqual([env.ANTHROPIC_BASE_URL, env.HTTPS_PROXY, env.NO_PROXY], ['http://127.0.0.1:1', 'http://127.0.0.1:2', '127.0.0.1,localhost'], name)
      }
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})
