/**
 * Round 5 (ACCTSCREEN5): the two places in server.ts that bind the account stop to the real daemon, which
 * the round 4 review found untested (V1, V2). server.ts cannot be started in a unit test, so V2 runs the
 * real runTmux text, compiled on its own with every name it uses handed in; V1 reads the hook intake.
 *
 * Run: npx tsx --test test/account-wiring.test.ts
 */
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import ts from 'typescript'

import { createAccountSessionTracker } from '../lib/agent-state.ts'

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
  const source = ts.transpileModule(serverFunction('async function runTmux(argv: string[]): Promise<string> {'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText
  const ran: string[][] = []
  let pending = true
  const names = {
    isTmuxKeyCommand: (argv: string[]) => argv.includes('send-keys'),
    agentStateDir: (home: string, id: string) => `${home}/.bgos-agent/${id}`,
    homedir: () => '/home/ava',
    ASSISTANT_ID: '912',
    existsSync: (path: string) => pending && path === '/home/ava/.bgos-agent/912/account-stop.json',
    pathJoin: (...parts: string[]) => parts.join('/'),
    ACCOUNT_STOP_FILE_NAME: 'account-stop.json',
    execFileAsync: async (file: string, args: string[]) => { ran.push([file, ...args]); return { stdout: 'ok' } },
  }
  const runTmux = new Function(...Object.keys(names), `${source}\nreturn runTmux`)(...Object.values(names)) as (argv: string[]) => Promise<string>
  const key = ['tmux', '-L', 'hoai', 'send-keys', '-t', '=hoai:', 'Enter']
  await assert.rejects(runTmux(key), /account decision pending/)
  assert.deepEqual(ran, [], 'no key while the stop file is there')
  assert.equal(await runTmux(['tmux', '-L', 'hoai', 'capture-pane', '-p', '-t', '=hoai:']), 'ok', 'a read still runs')
  pending = false
  assert.equal(await runTmux(key), 'ok', 'the key runs once the stop is gone')
  assert.deepEqual(ran.map((argv) => argv[3]), ['capture-pane', 'send-keys'])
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
  assert.match(text, /\nconst accountSession = createAccountSessionTracker\(\)\nfunction currentAccountSession\(\) \{\n  return accountSession\.current\(liveSessionId \?\? agentTranscript\(\)\.sessionId\)\n\}/)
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
