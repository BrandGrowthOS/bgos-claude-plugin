/**
 * Round 5 (ACCTSCREEN5): the two places in server.ts that bind the account stop to the real daemon, which
 * the round 4 review found untested (V1, V2). server.ts cannot be started in a unit test, so V2 runs the
 * real runTmux text, compiled on its own with every name it uses handed in; V1 reads the hook intake.
 *
 * Run: npx tsx --test test/account-wiring.test.ts
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import ts from 'typescript'

import { createAccountSessionTracker } from '../lib/agent-state.ts'
import { ACCOUNT_STOP_FILE_NAME, ACCOUNT_STOP_TEND_MS, accountStopPending, startAsksOwner } from '../lib/watcher-account.mjs'
import { planSteer, steerTurnState } from '../lib/steer.ts'
import { memoryFs } from './helpers/memory-fs.ts'

const server = () => readFileSync(new URL('../server.ts', import.meta.url), 'utf8')

/** One top level function of server.ts, by its header, up to the closing brace at column 0. */
function serverFunction(header: string): string {
  const text = server()
  const start = text.indexOf(header)
  assert.ok(start >= 0, header)
  const end = text.indexOf('\n}\n', start)
  return text.slice(start, end + 2)
}

test('round 5 V2: runTmux refuses every tmux key while an account stop is pending, and runs anything else', async () => {
  const source = ts.transpileModule(`${serverFunction('function accountQuestionWaits(): boolean {')}\n${serverFunction('async function runTmux(argv: string[]): Promise<string> {')}`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText
  const ran: string[][] = []
  const stop = '/home/ava/.bgos-agent/912/account-stop.json'
  const fs = memoryFs({ [stop]: JSON.stringify({ schemaVersion: 1, key: 'a'.repeat(32), claudePid: 42, login: null, actionable: false }) })
  let claude: number | null = 42
  const names = {
    isTmuxKeyCommand: (argv: string[]) => argv.includes('send-keys'),
    agentStateDir: (home: string, id: string) => `${home}/.bgos-agent/${id}`,
    homedir: () => '/home/ava',
    ASSISTANT_ID: '912',
    nodeFs: () => fs,
    accountStopPending,
    startAsksOwner,
    ACCOUNT_STOP_FILE_NAME,
    pathJoin: join,
    agentClaudePid: () => claude,
    execFileAsync: async (file: string, args: string[]) => { ran.push([file, ...args]); return { stdout: 'ok' } },
  }
  const runTmux = new Function(...Object.keys(names), `${source}\nreturn runTmux`)(...Object.values(names)) as (argv: string[]) => Promise<string>
  const key = ['tmux', '-L', 'hoai', 'send-keys', '-t', '=hoai:', 'Enter']
  await assert.rejects(runTmux(key), /account decision pending/)
  assert.deepEqual(ran, [], 'no key while the stop file is there')
  assert.equal(await runTmux(['tmux', '-L', 'hoai', 'capture-pane', '-p', '-t', '=hoai:']), 'ok', 'a read still runs')
  claude = null
  await assert.rejects(runTmux(key), /account decision pending/, 'a claude nobody can name proves nothing')
  claude = 43
  assert.equal(await runTmux(key), 'ok', 'rvplug533 4: a stop of a claude that ended holds no key')
  claude = 42
  fs.writeFile(stop, '{}')
  await assert.rejects(runTmux(key), /account decision pending/, 'a file nobody can read counts')
  fs.rm(stop)
  assert.equal(await runTmux(key), 'ok', 'the key runs once the stop is gone')
  assert.deepEqual(ran.map((argv) => argv[3]), ['capture-pane', 'send-keys', 'send-keys'])
  fs.writeFile('/home/ava/.bgos-agent/912/launch-status', '2026-08-25 10:00:04 outcome=gate-refused:account answered=[] compact=on\n')
  await assert.rejects(runTmux(key), /account decision pending/, 'a start that left the question up, before its stop is written down')
  // That line is about the claude that start began. One that began later, by hand, is another one.
  const line = '/home/ava/.bgos-agent/912/launch-status'
  const began = (claudeStartedAtMs: number, claudePid = 42) => fs.writeFile('/home/ava/.bgos-plugin-state/912/claude-stamp.json', JSON.stringify({ schemaVersion: 1, assistantId: '912', claudePid, claudeStartedAtMs }))
  const T = Date.UTC(2026, 7, 25, 10)
  fs.touch(line, T)
  for (const [startedAt, pid, waits] of [[T - 40_000, 42, true], [T, 42, true], [T + 60_000, 42, false], [T + 60_000, 43, true]] as const) {
    began(startedAt, pid)
    if (waits) await assert.rejects(runTmux(key), /account decision pending/, `began ${(startedAt - T) / 1000} s from the line, stamped ${pid}`)
    else assert.equal(await runTmux(key), 'ok', 'a claude that began after that line')
  }
  claude = null
  began(T + 60_000)
  await assert.rejects(runTmux(key), /account decision pending/, 'a claude nobody can name')
})

test('steer knows the question: while it stands the plan presses nothing, as with any other dialog', () => {
  const source = ts.transpileModule(serverFunction('function planSteerFor(input: {'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText
  for (const waits of [true, false]) {
    const names = {
      compactTarget: {}, USER_ID: '7', readSlashSender: () => '7', isOwnerSender: () => true, isFreshSteer: () => true, planSteer, steerTurnState, hookTurnSignal: () => 'hooks',
      lastHookEventAtMs: 1, hookEndedSessionId: null, hookTurnLive: true, hookTurn: { carried: new Map() }, pendingPermissions: new Map(), turnChat: { live: () => false }, accountQuestionWaits: () => waits,
    }
    const plan = new Function(...Object.keys(names), `${source}\nreturn planSteerFor`)(...Object.values(names)) as (input: object) => { plan: object }
    const { plan: made } = plan({ chatId: '12', messageId: 5, payload: {}, sentDate: 1, backlog: false, text: '/steer stop that' })
    assert.deepEqual(made, waits ? { interrupt: false, reason: 'dialog_open' } : { interrupt: true, reason: 'turn_live' })
  }
})

test('the card reads its row with the server\'s own time beside it', async () => {
  const source = ts.transpileModule(serverFunction('async function bgosGet('), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText
  const names = {
    API_BASE: 'https://example.test', AUTH: {}, HTTP_TIMEOUT_MS: 1, NOT_MODIFIED: {}, authHeaders: () => ({}), errorBodyText: (text: string) => text, bgosEtagCache: { ifNoneMatch: () => null, record: () => {} },
    bgosCall: async (_call: object, consume: (response: Response) => unknown) => consume(new Response('{"messages":[]}', { headers: date ? { date } : {} })),
  }
  let date: string | null = 'Sat, 02 Jan 2027 03:04:05 GMT'
  const get = new Function(...Object.keys(names), `${source}\nreturn bgosGet`)(...Object.values(names)) as (path: string, opts: object) => Promise<unknown>
  const seen: number[] = []
  const onServerTime = (ms: number) => seen.push(ms)
  assert.deepEqual(await get('chats/12/messages', { conditional: false, onServerTime }), { messages: [] })
  date = null
  await get('chats/12/messages', { conditional: false, onServerTime })
  date = 'yesterday'
  await get('chats/12/messages', { conditional: false, onServerTime })
  assert.deepEqual(seen, [Date.UTC(2027, 0, 2, 3, 4, 5)], 'no time that cannot be read is handed on')
  const text = server()
  const read = text.slice(text.indexOf('readMessage: async (chat, id) => {'), text.indexOf('copy: async (key, approval) => {'))
  assert.match(read, /onServerTime: \(ms\) => \{ readAt = ms \}/)
  assert.match(read, /return row && \{ \.\.\.row, readAt \}/)
})

test('rvplug533: the daemon looks again at a stop that stands, before its card, and hands a refused notice back to the card', () => {
  const text = server()
  const block = text.slice(text.indexOf('const accountFs = nodeFs()'), text.indexOf('}, ACCOUNT_NOTICE_POLL_MS).unref()'))
  assert.match(block, /if \(screen\) await tendAccountStop\(screen\.row, screen\.ctx\)/)
  assert.match(block, /nextAccountTend = Date\.now\(\) \+ ACCOUNT_STOP_TEND_MS/)
  assert.match(block, /tendAccount\(\)\.catch\([^]*?\)\.then\(\(\) => accountCards\.tick\(\)\)/)
  assert.match(block, /claude: activeClaude, pidAlive: defaultPidAlive/)
  assert.match(block, /notify: async \(chat, text\) => \{ if \(await sendAccountNotice\(chat, text\) === 'rejected'\) return 'rejected' \}/)
  assert.ok(ACCOUNT_STOP_TEND_MS <= 60_000, 'well inside the time a stop stands before its notice')
})

test('round 5 V1: every admitted hook event reaches the account session tracker, and the card and the walk read it', () => {
  const text = server()
  // the tracker is told of every admitted hook: not inside a branch, and with the event and its session id
  const call = text.indexOf('\n  accountSession.onHook(event.name, hookSessionId)\n')
  assert.ok(call > 0, 'accountSession.onHook at the top level of the hook intake')
  assert.equal(text.split('accountSession.onHook(').length, 2, 'one call')
  const before = text.slice(text.lastIndexOf('\n  const hookSessionId = String(event.sessionId ?? \'\').trim()\n', call), call)
  assert.ok(before.length > 0, 'hookSessionId is the event\'s own session id')
  assert.doesNotMatch(before.split('\n').slice(2).join('\n'), /^  (?:if|return|for|while|try)\b/m, 'nothing between them can skip the call')
  // the one tracker the daemon has, read by both the card intake and the copy walk
  // the one kept for the daemon after it is read once the hook lines were, by the lock holder, and is this claude's
  const kept = text.slice(text.indexOf('\nconst accountSession = createAccountSessionTracker(createAccountSessionStore({'), text.indexOf('\nfunction currentAccountSession() {'))
  assert.match(kept, /const pid = lockHeld && hookIntake !== null \? agentClaudePid\(\) : null/)
  assert.match(kept, /startedAtMs: readClaudeStartMs\(/)
  assert.match(text, /\nfunction currentAccountSession\(\) \{\n  return accountSession\.current\(liveSessionId \?\? agentTranscript\(\)\.sessionId\)\n\}/)
  const card = text.slice(text.indexOf('createAccountCardIntake({'), text.indexOf('createAccountNoticeIntake({'))
  assert.match(card, /session: currentAccountSession\b/)
  const walk = text.slice(text.indexOf('await copyAccountForOwner(row, {'), text.indexOf('await copyAccountForOwner(row, {') + 1500)
  assert.match(walk, /session: currentAccountSession\b/)
  // and the tracker itself turns those events into a new generation (agent-state tests hold the details)
  const tracker = createAccountSessionTracker()
  const first = tracker.current('0f6a3c2e-1b4d-4e8f-9a7b-5c6d7e8f9a0b')
  tracker.onHook('SessionStart', '0f6a3c2e-1b4d-4e8f-9a7b-5c6d7e8f9a0b')
  assert.notDeepEqual(tracker.current('0f6a3c2e-1b4d-4e8f-9a7b-5c6d7e8f9a0b'), first)
})

test('the daemon restarts itself for no update, no hook and no roll back while the account question stands: it counts as an answer its owner owes', () => {
  const snapshot = serverFunction('function updateDrainSnapshot() {')
  assert.match(snapshot, /pendingPermissions: pendingPermissions\.size \+ \(accountQuestionWaits\(\) \? 1 : 0\)/)
  // Everything that restarts this daemon by itself asks that snapshot, by itself or through restartDrainSnapshot.
  assert.match(serverFunction('function restartDrainSnapshot() {'), /updateDrainSnapshot\(\)/)
  assert.equal(server().match(/\.\.\.(?:updateDrainSnapshot|restartDrainSnapshot)\(\),/g)?.length, 2, 'the hook restart and the idle update')
  assert.equal(server().match(/drainSnapshot: restartDrainSnapshot,/g)?.length, 2, 'the clicked update and the scheduled one')
})

test('the turn owed after a usage limit waits while the account question stands, and is still owed once it is answered', () => {
  const source = ts.transpileModule(serverFunction('function lookAfterLimit(stop:'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText
  let waits = true
  const did: string[] = []
  const names = {
    channelArmed: true, lockHeld: true, updateDrainMode: false, accountQuestionWaits: () => waits, process, homedir: () => '/home/ava', CLAUDE_CONFIG_DIR: '/home/ava/.claude',
    limitWake: { standDown: () => did.push('stood down'), look: () => (did.push('looked'), { endedAtMs: null, wake: true }) },
    readFileSync: () => '{}', claudeAccountFile: () => 'x', loginTokenOf: () => 'b', lastFailureMs: () => null, endRefusedTurn: () => {}, log: () => {},
    channelNotify: async (make: () => unknown) => { make() }, limitWakeCard: () => did.push('wake'),
  }
  const look = new Function(...Object.keys(names), `${source}\nreturn lookAfterLimit`)(...Object.values(names)) as (stop: object, tail: string, now: number) => void
  look({ atMs: 1 }, '', 2)
  assert.deepEqual(did, ['stood down'], 'nothing is given and nothing is spent')
  waits = false
  look({ atMs: 1 }, '', 3)
  assert.deepEqual(did, ['stood down', 'looked', 'wake'])
})
