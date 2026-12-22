/**
 * The update deadline, as the daemon wires it: what it reports and what it tells the agent.
 *
 * The rule itself is pinned where it runs (test/watcher-keepalive.test.ts for the watcher's sweep,
 * test/idle-update.test.ts and test/idle-update.controller.test.ts for the daemon's own idle update), and the
 * first wake after the restart by a real daemon (test/catch-up-after-deploy.e2e.test.ts). This file pins the
 * small pure pieces both share and the lines in server.ts that join them up.
 *
 * Run: npx tsx --test test/update-deadline.wiring.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { askGate, type GateSubject } from '../lib/session-gate.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel: string) => readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n')
const HOUR = 60 * 60_000
const T0 = Date.parse('2026-12-20T10:00:00.000Z')

async function deadline(): Promise<any> {
  try {
    return await import('../lib/update-deadline.mjs' as string)
  } catch {
    assert.fail('no update deadline: a build staged for a never idle agent waits for a quiet moment that never comes')
  }
}

test('the bound: 6 h by day, 2 h when the wait is overnight on this computer, never from an unknown start', async () => {
  const m = await deadline()
  assert.equal(m.UPDATE_DEADLINE_MS, 6 * HOUR)
  assert.equal(m.UPDATE_DEADLINE_NIGHT_MS, 2 * HOUR)
  assert.equal(m.BETWEEN_TURNS_MS, 2 * 60_000)
  assert.equal(m.deadlineAtMs({ sinceMs: T0, localHour: 12 }), T0 + 6 * HOUR)
  assert.equal(m.deadlineAtMs({ sinceMs: T0, localHour: 1 }), T0 + 2 * HOUR)
  assert.equal(m.deadlineAtMs({ sinceMs: T0, localHour: 5 }), T0 + 2 * HOUR)
  assert.equal(m.deadlineAtMs({ sinceMs: T0, localHour: 6 }), T0 + 6 * HOUR)
  assert.equal(m.deadlineAtMs({ sinceMs: T0, localHour: null }), T0 + 6 * HOUR)
  assert.equal(m.deadlineAtMs({ sinceMs: null, localHour: 3 }), null)
  assert.equal(m.isUpdateOverdue({ sinceMs: T0, now: T0 + 6 * HOUR, localHour: 12 }), true)
  assert.equal(m.isUpdateOverdue({ sinceMs: T0, now: T0 + 6 * HOUR - 1, localHour: 12 }), false)
  assert.equal(m.isUpdateOverdue({ sinceMs: null, now: T0 + 99 * HOUR, localHour: 3 }), false)
})

test('a job is named by the command the agent gave it, never the shell wrapper around it', async () => {
  const m = await deadline()
  const wrap = (cmd: string) => `/bin/zsh -c source /Users/a/.claude/shell-snapshots/snapshot-zsh-1.sh && eval '${cmd}' \\< /dev/null && pwd -P >| /tmp/claude-1-cwd`
  assert.equal(m.jobCommandOf(wrap('python3 inbox_poll.py --every 60')), 'python3 inbox_poll.py --every 60')
  // A quote inside the agent's command comes back as the agent wrote it.
  assert.equal(m.jobCommandOf(wrap(`echo '\\''hi'\\'' && sleep 600`)), "echo 'hi' && sleep 600")
  // Something that is no job wrapper reads as itself, clipped.
  assert.equal(m.jobCommandOf('node watcher.js'), 'node watcher.js')
  assert.ok(m.jobCommandOf(`node ${'x'.repeat(900)}`).length <= 300)
})

test('the notice names each job with its folder and says what to do, in plain words, with no dashes', async () => {
  const m = await deadline()
  const text = m.stoppedJobsNotice({
    from: '0.92.60',
    target: '0.92.73',
    jobs: [
      { command: 'python3 inbox_poll.py --every 60', cwd: '/Users/a/agent/inbox' },
      { command: 'node tail.js', cwd: null },
    ],
  })
  assert.match(text, /python3 inbox_poll\.py --every 60/)
  assert.match(text, /\/Users\/a\/agent\/inbox/)
  assert.match(text, /node tail\.js/)
  assert.match(text, /0\.92\.73/)
  assert.match(text, /run_in_background/)
  assert.match(text, /start .* again/i)
  assert.equal(/[\u2013\u2014]/.test(text), false)
  // Nothing to say without a job.
  assert.equal(m.stoppedJobsNotice({ from: 'a', target: 'b', jobs: [] }), null)
  // A record is read back only when it is this agent's, well formed and young.
  const record = JSON.stringify({ schemaVersion: 1, assistantId: '42', reason: 'update_deadline', from: 'a', target: 'b', stoppedAt: new Date(T0).toISOString(), jobs: [{ command: 'x', cwd: null }] })
  assert.equal(m.parseStoppedJobs(record, { assistantId: '42', now: T0 + HOUR })?.jobs.length, 1)
  assert.equal(m.parseStoppedJobs(record, { assistantId: '43', now: T0 + HOUR }), null)
  assert.equal(m.parseStoppedJobs(record, { assistantId: '42', now: T0 + 25 * HOUR }), null)
  assert.equal(m.parseStoppedJobs('{', { assistantId: '42', now: T0 }), null)
})

test('the heartbeat carries how long the newest build has waited, when its deadline falls, and why it waits', () => {
  const server = read('server.ts')
  const at = server.indexOf('function updateReadinessSnapshot(): UpdateReadiness {')
  const body = server.slice(at, server.indexOf('\n}\n', at))
  assert.match(body, /\.\.\.updateWaitReadiness\(\),/)
  const types = read('lib/update-readiness.ts')
  for (const field of ['pendingSince', 'deadlineAt', 'waitReason']) assert.match(types, new RegExp(`\\n  ${field}\\?: string \\| null\\n`), field)
})

test('a subagent still working keeps the turn in flight for both authorities, so the deadline never cuts it off', () => {
  const server = read('server.ts')
  // The watcher reads agent-state.json, the idle update its own safeState: both fold in the carried subagents.
  const publisher = server.slice(server.indexOf('const agentStatePublisher = new AgentStatePublisher('))
  assert.match(publisher.slice(0, publisher.indexOf('\n})\n')), /turnInFlight: hookTurnLive \|\| hookTurn\.carried\.size > 0,/)
  const arm = server.indexOf('  function armIdleUpdate(): void {')
  const deps = server.slice(arm, server.indexOf('\n  }\n', arm))
  assert.match(deps, /safeState: \(\) => \(\{\n\s+turnInFlight: hookTurnLive \|\| hookTurn\.carried\.size > 0,/)
})

test('server.ts: the stopped jobs notice goes through the gate, and its record is spent only when the session got it', async (t) => {
  const m = await deadline()
  const server = read('server.ts')
  const cut = (header: string) => {
    const start = server.indexOf(`\n${header}`)
    assert.ok(start > 0, header)
    return server.slice(start + 1, server.indexOf('\n}\n', start) + 3)
  }
  const js = ts.transpileModule(
    ['async function deliverToSession(', 'function channelNotify(', 'function turnAway(', 'function tellStoppedJobs('].map(cut).join('\n'),
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } },
  ).outputText
  const dir = mkdtempSync(join(tmpdir(), 'stopped-jobs-gate-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, m.STOPPED_JOBS_FILE_NAME)
  writeFileSync(path, JSON.stringify({ schemaVersion: 1, assistantId: '42', stoppedAt: new Date().toISOString(), jobs: [{ command: 'node tail.js', cwd: null }] }))
  const cards: Array<{ content: string; meta: { event_type: string } }> = []
  const logs: string[] = []
  /** One daemon's life: it tells at its start, while a /new starts a fresh session or not. */
  const daemonStarts = async (starting: boolean) => {
    const bindings = {
      ...m, askGate, rmSync, process: { env: {} }, waitingCards: new Set(), providerPeerIds: null, USER_ID: 'u1', ASSISTANT_ID: 42, lockHeld: true,
      homedir: () => dir, agentStateDir: () => dir, pathJoin: join, log: (line: string) => { logs.push(line) },
      readTextOrNull: (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : null),
      gateAnswer: (whose: GateSubject) => askGate(whose, { starting, settled: () => false }),
      hasProviderBridge: () => false, isOtherProviderPeer: () => false,
      mcp: { notification: async ({ params }: { params: () => (typeof cards)[number] | null }) => { const card = params(); if (card) cards.push(card) } },
    }
    new Function(...Object.keys(bindings), `let stoppedJobsTold = false\n${js}\ntellStoppedJobs()`)(...Object.values(bindings))
    await new Promise((done) => setImmediate(done))
  }
  await daemonStarts(true)
  assert.equal(cards.length, 0, 'the session that is being replaced is not told')
  assert.equal(existsSync(path), true, 'the record is kept for the daemon of the fresh session')
  assert.equal(logs.filter((line) => /the stopped jobs notice was not delivered/.test(line)).length, 1)
  await daemonStarts(false)
  assert.equal(cards.length, 1)
  assert.equal(cards[0]!.meta.event_type, 'jobs_stopped')
  assert.match(cards[0]!.content, /node tail\.js/)
  assert.equal(existsSync(path), false, 'told, so the record is spent')
})

test('the daemon tells its agent which jobs stopped once its message delivery is live, and wires the deadline\'s facts into its idle update', () => {
  const server = read('server.ts')
  const live = server.indexOf("log('startup complete: polling armed, message delivery is live')")
  assert.ok(live > 0)
  assert.match(server.slice(live, live + 400), /tellStoppedJobs\(\)/)
  const arm = server.indexOf('  function armIdleUpdate(): void {')
  assert.ok(arm > 0)
  const deps = server.slice(arm, server.indexOf('\n  }\n', arm))
  assert.match(deps, /processCwds: /)
  assert.match(deps, /localHour: \(\) => new Date\(\)\.getHours\(\),/)
})
