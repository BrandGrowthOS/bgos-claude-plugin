/**
 * The watcher's limit pass (lib/watcher-limit.mjs): an agent stuck on Claude Code's usage limit screen
 * gets ONE Enter the moment usage is available again, and the owner is told.
 *
 * Everything is a fake: an in memory HOME with agent 912 (paired, a live hoai launcher), its pinned
 * session's transcript in the CLI's own envelopes, a fake clock, and a fake tmux (or a fake Windows
 * helper) whose screen is a literal, and a fake status reader that says which Claude account is signed
 * in (the CLI is never run). No real session is read or pressed. Every tmux and PowerShell
 * call is recorded, and every test checks that none of them could type text.
 *
 * Run: npx tsx --test test/watcher-limit.test.ts
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { agentServiceNamesFor, buildLaunchRecipe, listAgents } from '../lib/agent-inventory.mjs'
import { LIMIT_NOTICE_FILE_NAME, LIMIT_WATCH_FILE_NAME, limitFreeObservation, runLimitPass } from '../lib/watcher-limit.mjs'
import { approvedMarks, limitNoticeText, parseLimitNotice, safeRowOf } from '../lib/limit-screen.mjs'
import { pressEnterOnce, tmuxEnterArgs } from '../lib/limit-keys.mjs'
import { FIXTURE_ORG, seatToken } from './helpers/claude-auth-status.ts'
import { createStatusReader, peekAccount, statusInput } from '../lib/claude-account-id.mjs'
import { supervisorFileBody } from '../bin/hoai-core.mjs'
import { memoryFs, type MemoryFs } from './helpers/memory-fs.ts'
import { limitScreen } from './helpers/limit-screens.ts'
import { tmuxKey } from './helpers/tmux-key.ts'

const MIN = 60_000
const HOUR = 60 * MIN
const SID = '8c1f0000-0000-4000-8000-000000000001'
// Ares, 2026-11-01: the weekly limit at 16:39:03, resetsAt 1793980800 (2026-11-06T16:00Z).
const LIMIT_AT = Date.parse('2026-11-01T16:39:03.000Z')
const RESETS_AT = 1_793_980_800_000
const SWAP_AT = Date.parse('2026-11-01T16:53:14.000Z')
// The launcher stamped supervisor.json when it armed, six hours before the limit; it started 2 s before that.
const STAMP = new Date(LIMIT_AT - 6 * HOUR).toISOString()
const LAUNCHER_STARTED_AT = LIMIT_AT - 6 * HOUR - 2_000
const HOAI_LAUNCHER = '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\kc\\.claude\\plugins\\cache\\hoai\\hoai\\0.74.4\\bin\\hoai-core.mjs" --x'
// The process table as listAgents reads it (lib/agent-inventory.mjs launcherProcessQuery): identity only.
const isProcessQuery = (file: string, args: string[]) => file === 'powershell.exe' && args.join(' ').includes('Win32_Process')
const processTable =
  (command: string, startedAtMs = LAUNCHER_STARTED_AT) =>
  (file: string, args: string[]) =>
    isProcessQuery(file, args) ? { code: 0, stdout: JSON.stringify({ ProcessId: 4242, CommandLine: command, StartedAtMs: startedAtMs }) } : { code: 1, stdout: '' }

const LIMIT_LINE = "  ⎿  You've hit your weekly limit · resets Nov 6, 8pm (Asia/Dubai)"
function picker(selected = 0, options = ['Stop and wait for limit to reset', 'Wait here, then continue automatically at Nov 6, 8pm', 'Add funds to continue with usage credits']) {
  return [
    LIMIT_LINE,
    '',
    '╭──────────────────────────────────────────────────────╮',
    '│ What do you want to do?                              │',
    '│                                                      │',
    ...options.map((o, i) => `│ ${i === selected ? '❯' : ' '} ${i + 1}. ${o}  │`),
    '│                                                      │',
    '│ Enter to confirm · Esc to cancel                     │',
    '╰──────────────────────────────────────────────────────╯',
  ].join('\n')
}
const IDLE = [LIMIT_LINE, '', '╭────────────────────────────╮', '│ > ', '╰────────────────────────────╯'].join('\n')

// -- the agent on disk ------------------------------------------------------------------------------

type Rig = { home: string; config: string; cwd: string; stateDir: string; transcript: string; credentials: string; platform: string }

function linuxRig(): Rig {
  const home = '/home/kc'
  const config = `${home}/.claude`
  const cwd = `${home}/hoai-agents/ava`
  return {
    home,
    config,
    cwd,
    stateDir: `${home}/.bgos-agent/912`,
    transcript: `${config}/projects/${cwd.replace(/[^a-zA-Z0-9]/g, '-')}/${SID}.jsonl`,
    credentials: `${config}/.credentials.json`,
    platform: 'linux',
  }
}

function winRig(): Rig {
  const home = 'C:\\Users\\kc'
  const config = `${home}\\.claude`
  const cwd = 'E:\\001 Ava'
  return {
    home,
    config,
    cwd,
    stateDir: `${home}\\.bgos-agent\\912`,
    transcript: `${config}\\projects\\E--001-Ava\\${SID}.jsonl`,
    credentials: `${config}\\.credentials.json`,
    platform: 'win32',
  }
}

const join = (r: Rig, ...parts: string[]) => [r.stateDir.replace(/[\\/]912$/, ''), ...parts].join(r.platform === 'win32' ? '\\' : '/')

function agentFs(r: Rig): MemoryFs {
  const recipe = JSON.stringify(buildLaunchRecipe({ assistantId: '912', cwd: r.cwd, argv: ['--x'], installMethod: 'marketplace', pluginRoot: `${r.config}/plugins/cache/hoai/hoai/0.74.4`, node: 'node', startedAt: 'x', pid: 4242 }))
  const sep = r.platform === 'win32' ? '\\' : '/'
  const fs = memoryFs(
    {
      [join(r, 'credentials-912.json')]: JSON.stringify({ pairingToken: 'agent-secret-912', backendUrl: 'x' }),
      [`${r.stateDir}${sep}launch.json`]: recipe,
      [`${r.stateDir}${sep}supervisor.json`]: supervisorFileBody(4242, STAMP),
      [`${r.stateDir}${sep}session-id`]: `${SID}\n`,
      [`${r.cwd}${sep}.bgos-agent-id`]: '912\n',
      // A credential file whose CONTENT no test may ever see read: only its mtime counts.
      [r.credentials]: 'NEVER-READ-THIS-CREDENTIAL',
    },
    [r.cwd],
  )
  fs.touch(r.credentials, LIMIT_AT - 3 * HOUR)
  // The credential file is stat-ed, never opened: any read of it fails the test.
  const readFile = fs.readFile
  const readTail = fs.readTail
  fs.readFile = (p: string) => {
    if (/\.credentials\.json$/.test(p)) throw new Error(`the credential file was READ: ${p}`)
    return readFile(p)
  }
  fs.readTail = (p: string, n: number) => {
    if (/\.credentials\.json$/.test(p)) throw new Error(`the credential file was READ: ${p}`)
    return readTail(p, n)
  }
  return fs
}

const limitRecord = (atMs = LIMIT_AT, resetsAtMs = RESETS_AT) =>
  JSON.stringify({
    type: 'assistant',
    isApiErrorMessage: true,
    error: 'rate_limit',
    apiError: 'usage_limit_reached',
    apiErrorStatus: 429,
    apiErrorParams: { rate_limit_info: { status: 'rejected', resetsAt: resetsAtMs / 1000, rateLimitType: 'seven_day', isUsingOverage: false } },
    timestamp: new Date(atMs).toISOString(),
    message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: "You've hit your weekly limit · resets Nov 6, 8pm (Asia/Dubai)" }] },
  })
const assistantTurn = (atMs: number) =>
  JSON.stringify({ type: 'assistant', timestamp: new Date(atMs).toISOString(), message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Back. Catching up.' }] } })

function writeTranscript(fs: MemoryFs, r: Rig, lines: string[]) {
  fs.writeFile(r.transcript, `${lines.join('\n')}\n`)
}
function appendTranscript(fs: MemoryFs, r: Rig, line: string) {
  fs.writeFile(r.transcript, `${fs.readFile(r.transcript) ?? ''}${line}\n`)
}

// -- the signed in account: a fake `claude auth status --json` --------------------------------------------

/** The token the reader gives for a named fake account (A, B, ...), as lib/claude-account-id.mjs makes it. */
// Each name is another seat of one Team organization, in the CLI's real key set (orgId and email).
const tokenOf = (name: string) => seatToken(name)
/** Which fake account is signed in, by time: the owner switches by adding a row. Starts on A. */
const accountsOf = new WeakMap<MemoryFs, Array<[number, string]>>()
function accountAt(fs: MemoryFs, atMs: number) {
  const rows = accountsOf.get(fs) ?? [[Number.NEGATIVE_INFINITY, 'A']]
  return rows.filter(([from]) => from <= atMs).at(-1)![1]
}
const NEXT: Record<string, string> = { A: 'B', B: 'C', C: 'D', D: 'E', E: 'F', F: 'G', G: 'H', H: 'I' }

/**
 * The owner signs ANOTHER Claude account in at `atMs`. A sweep looks at every limit soon after it, so
 * the account at the newest limit before the switch is the one recorded then (what observeSettled
 * writes on its first look); the tests that drive that first look themselves do not use this.
 */
function switchAccount(fs: MemoryFs, r: Rig, atMs: number) {
  const limits = (fs.readFile(r.transcript) ?? '')
    .split('\n')
    .filter((l) => l.includes('"rate_limit"'))
    .map((l) => Date.parse(JSON.parse(l).timestamp))
    .filter((ms) => ms <= atMs)
  const limitAtMs = limits.at(-1)
  if (limitAtMs !== undefined) {
    const path = join(r, 'watcher', LIMIT_WATCH_FILE_NAME)
    const file = JSON.parse(fs.readFile(path) ?? '{"schemaVersion":1,"agents":{}}')
    const record = file.agents['912'] ?? {}
    const limitAt = new Date(limitAtMs).toISOString()
    if (record.limitAccount?.limitAt !== limitAt) {
      file.agents['912'] = { ...record, limitAccount: { limitAt, token: tokenOf(accountAt(fs, limitAtMs)) } }
      fs.writeFile(path, `${JSON.stringify(file, null, 2)}\n`)
    }
  }
  const rows = accountsOf.get(fs) ?? [[Number.NEGATIVE_INFINITY, 'A']]
  rows.push([atMs, NEXT[rows.at(-1)![1]]!])
  accountsOf.set(fs, rows)
}

// -- the fakes ----------------------------------------------------------------------------------------

function fakeClock(start: number) {
  let nowMs = start
  const hooks: Array<(nowMs: number) => void> = []
  return {
    now: () => nowMs,
    sleep: async (ms: number) => {
      nowMs += ms
      for (const hook of hooks) hook(nowMs)
    },
    onSleep: (hook: (nowMs: number) => void) => hooks.push(hook),
    set: (ms: number) => {
      nowMs = ms
    },
  }
}

type ExecCall = { file: string; args: string[] }

/** A fake tmux server on the agent's own socket: its pane shows `screen()`, and an Enter is recorded. */
function fakeTmux(socket: string, screen: (state: { entered: number; captures: number }) => string, onEnter: () => void = () => {}) {
  const calls: ExecCall[] = []
  const state = { entered: 0, captures: 0 }
  const exec = async (file: string, args: string[]) => {
    calls.push({ file, args: [...args] })
    if (!/tmux$/.test(file)) return { code: 1, stdout: '', stderr: 'unexpected', error: null, timedOut: false }
    if (args[1] !== socket) return { code: 1, stdout: '', stderr: `no server running on /tmp/tmux-501/${args[1]}`, error: null, timedOut: false }
    if (args[2] === 'capture-pane') {
      state.captures += 1
      return { code: 0, stdout: `${screen(state)}\n`, stderr: '', error: null, timedOut: false }
    }
    const key = tmuxKey(args, screen(state))
    if (!key) return { code: 1, stdout: '', stderr: 'unexpected', error: null, timedOut: false }
    if (key.pressed) {
      onEnter()
      state.entered += 1
    }
    return { code: 0, stdout: key.stdout, stderr: '', error: null, timedOut: false }
  }
  return { exec, calls, state }
}

/** The only three tmux argv shapes the pass may ever run: a read of the pane, where its cursor is, and ONE Enter key by name, sent by tmux only where the approved row is on the pane. */
function assertOnlySafeTmux(calls: ExecCall[]) {
  for (const { file, args } of calls) {
    assert.match(file, /tmux$/, `only tmux runs: ${file}`)
    const [l, socket, verb, ...rest] = args
    assert.equal(l, '-L')
    assert.match(socket!, /^hoai-912(-home-[0-9a-f]{8})?$/)
    if (verb === 'capture-pane') assert.deepEqual(rest, ['-p', '-t', `=${socket}:`])
    else if (verb === 'if-shell' || verb === 'display-message') assert.ok(tmuxKey(args, ''), 'where the cursor is, or a key NAME, never -l, never text')
    else assert.fail(`tmux ${verb} is not a verb the limit pass may run`)
  }
}
const enters = (calls: ExecCall[]) => calls.filter((c) => c.args.includes('if-shell') || c.args.includes('press'))

function ctxFor(r: Rig, fs: MemoryFs, clock: ReturnType<typeof fakeClock>, exec: any, over: Record<string, unknown> = {}) {
  const logs: string[] = []
  const accountReads: any[] = []
  return {
    accountReads,
    ctx: {
      // The fake status reader: the account signed in now, by the fake clock. Never the CLI.
      readAccount: Object.assign(
        (input: any): { ok: true; token: string; readAt: number } | { ok: false; why: string } => {
          accountReads.push(input)
          return { ok: true, token: tokenOf(accountAt(fs, clock.now())), readAt: clock.now() }
        },
        // The watcher's last read from before a time: a minute before it, on the account signed in then.
        { before: (_input: any, atMs: number) => ({ readAt: atMs - MIN, account: tokenOf(accountAt(fs, atMs - MIN)) }) },
      ) as any,
      home: r.home,
      env: { USER: 'kc' },
      platform: r.platform,
      fs,
      exec,
      now: clock.now,
      sleep: clock.sleep,
      log: (line: string) => logs.push(line),
      pidAlive: (pid: number) => pid === 4242,
      // Windows: the process table shows pid 4242 as the hoai launcher that stamped the record.
      execSync: r.platform === 'win32' ? processTable(HOAI_LAUNCHER) : () => ({ code: 1, stdout: '' }),
      uid: 501,
      assistantIds: ['912'],
      tmuxPath: '/usr/bin/tmux',
      helperDir: 'C:\\hoai\\bin',
      ...over,
    },
    logs,
  }
}

const socketOf = (r: Rig) => agentServiceNamesFor('912', r.home, r.platform)!.current.tmuxSocket
const limitWatch = (fs: MemoryFs, r: Rig) => JSON.parse(fs.readFile(join(r, 'watcher', LIMIT_WATCH_FILE_NAME)) ?? '{"agents":{}}').agents['912'] ?? null
const noticeOf = (fs: MemoryFs, r: Rig) => {
  const raw = fs.readFile(`${r.stateDir}${r.platform === 'win32' ? '\\' : '/'}${LIMIT_NOTICE_FILE_NAME}`)
  return raw == null ? null : parseLimitNotice(raw)
}

// -- the brief's cases ---------------------------------------------------------------------------------

test('a fake stuck screen, still limited: no key, and the screen is not even read', async () => {
  const r = linuxRig()
  const fs = agentFs(r)
  writeTranscript(fs, r, [assistantTurn(LIMIT_AT - 5 * MIN), limitRecord()])
  const clock = fakeClock(LIMIT_AT + 30 * MIN)
  const tmux = fakeTmux(socketOf(r), () => picker())
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  const out = await runLimitPass(ctx)
  assert.deepEqual(out.agents.map((a: any) => [a.id, a.outcome]), [['912', 'limited']])
  assert.deepEqual(tmux.calls, [], 'nothing is read or pressed while the limit is still on')
  assert.equal(noticeOf(fs, r), null, 'the watcher says nothing new while the limit holds (C9 is reported elsewhere)')
})

test('usage back (the login changed after the limit): exactly ONE Enter, verified by a fresh turn, and the owner is told', async () => {
  const r = linuxRig()
  const fs = agentFs(r)
  writeTranscript(fs, r, [assistantTurn(LIMIT_AT - 5 * MIN), limitRecord()])
  switchAccount(fs, r, SWAP_AT)
  const clock = fakeClock(SWAP_AT + MIN)
  let recordAtEnter: any = 'unset'
  const tmux = fakeTmux(socketOf(r), (s) => (s.entered ? IDLE : picker()), () => {
    recordAtEnter = limitWatch(fs, r)
  })
  // The queue drains once the picker closes: the first real turn lands a few seconds after the Enter.
  clock.onSleep((nowMs) => {
    if (tmux.state.entered === 1 && !/Catching up/.test(fs.readFile(r.transcript)!.split('\n').slice(-2).join(''))) appendTranscript(fs, r, assistantTurn(nowMs))
  })
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  const pressAt = clock.now()
  const out = await runLimitPass(ctx)
  assertOnlySafeTmux(tmux.calls)
  assert.equal(enters(tmux.calls).length, 1, 'exactly one Enter')
  assert.equal(recordAtEnter?.lastEnterAt, new Date(pressAt).toISOString(), 'the Enter is on disk BEFORE the key is sent')
  assert.deepEqual(out.agents.map((a: any) => [a.id, a.outcome]), [['912', 'freed']])
  const n = noticeOf(fs, r)!
  assert.deepEqual([n.outcome, n.how, n.limitAt, n.pressedAt], ['freed', 'login_changed', new Date(LIMIT_AT).toISOString(), new Date(pressAt).toISOString()])
})

test('usage back (the reset time passed): one Enter, and the notice says the limit reset', async () => {
  const r = linuxRig()
  const fs = agentFs(r)
  writeTranscript(fs, r, [limitRecord()])
  const clock = fakeClock(RESETS_AT + 2 * MIN)
  const tmux = fakeTmux(socketOf(r), (s) => (s.entered ? IDLE : picker()))
  clock.onSleep((nowMs) => {
    if (tmux.state.entered === 1 && !fs.readFile(r.transcript)!.includes('Catching up')) appendTranscript(fs, r, assistantTurn(nowMs))
  })
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  const out = await runLimitPass(ctx)
  assertOnlySafeTmux(tmux.calls)
  assert.equal(enters(tmux.calls).length, 1)
  assert.equal(out.agents[0].outcome, 'freed')
  assert.equal(noticeOf(fs, r)!.how, 'reset_passed')
})

test('screen unclear (the pointer sits on "Add funds"): no key; the owner is told once, not every sweep', async () => {
  const r = linuxRig()
  const fs = agentFs(r)
  writeTranscript(fs, r, [limitRecord()])
  switchAccount(fs, r, SWAP_AT)
  const clock = fakeClock(SWAP_AT + MIN)
  const flipped = ['Add funds to continue with usage credits', 'Upgrade your plan', 'Stop and wait for limit to reset']
  const tmux = fakeTmux(socketOf(r), () => picker(0, flipped))
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  const first = await runLimitPass(ctx)
  assertOnlySafeTmux(tmux.calls)
  assert.equal(enters(tmux.calls).length, 0, 'no key on a screen whose selection is not "Stop and wait"')
  assert.deepEqual([first.agents[0].outcome, noticeOf(fs, r)?.outcome, noticeOf(fs, r)?.why], ['cannot_press', 'cannot_press', 'selection_elsewhere'])
  // The daemon took the notice; the next sweep finds the same screen and writes no second one.
  fs.rm(`${r.stateDir}/${LIMIT_NOTICE_FILE_NAME}`)
  clock.set(SWAP_AT + 2 * MIN)
  await runLimitPass(ctx)
  assert.equal(enters(tmux.calls).length, 0)
  assert.equal(noticeOf(fs, r), null, 'one notice per limit episode and reason')
})

test('a second Enter inside the hour is refused; the next one is allowed only once the hour is spent', async () => {
  const r = linuxRig()
  const fs = agentFs(r)
  writeTranscript(fs, r, [limitRecord()])
  switchAccount(fs, r, SWAP_AT)
  const clock = fakeClock(SWAP_AT + MIN)
  // The Enter "does not take": the picker stays (a measured CLI quirk would look like this).
  const tmux = fakeTmux(socketOf(r), () => picker())
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  const first = await runLimitPass(ctx)
  assert.equal(enters(tmux.calls).length, 1)
  assert.equal(first.agents[0].outcome, 'not_taken')
  for (const later of [5 * MIN, 30 * MIN, 59 * MIN]) {
    clock.set(SWAP_AT + MIN + later)
    const again = await runLimitPass(ctx)
    assert.equal(again.agents[0].outcome, 'waiting', `at +${later / MIN} min`)
  }
  assert.equal(enters(tmux.calls).length, 1, 'still exactly one Enter inside the hour')
  clock.set(SWAP_AT + MIN + HOUR)
  await runLimitPass(ctx)
  assert.equal(enters(tmux.calls).length, 2, 'the hour is spent: one more is allowed')
  assertOnlySafeTmux(tmux.calls)
})

// -- the record of the Enter: whole on disk, and a record that is lost or not saved never allows a key ----
// The fake tmux only records the Enter it would get; no test here can reach a real window.

const watchPathOf = (r: Rig) => join(r, 'watcher', LIMIT_WATCH_FILE_NAME)
// The agent's own copy of its last Enter, beside the notice: a second witness if the watcher's file goes.
const enterCopyOf = (r: Rig) => `${r.stateDir}${r.platform === 'win32' ? '\\' : '/'}limit-enter.json`

function usageBackRig() {
  const r = linuxRig()
  const fs = agentFs(r)
  writeTranscript(fs, r, [limitRecord()])
  switchAccount(fs, r, SWAP_AT)
  return { r, fs, clock: fakeClock(SWAP_AT + MIN) }
}
/** Usage back on the reset time (no login change): the proof that needs no watch record. */
const RESET_BACK = RESETS_AT + 2 * MIN
function resetBackRig() {
  const r = linuxRig()
  const fs = agentFs(r)
  writeTranscript(fs, r, [limitRecord()])
  return { r, fs, clock: fakeClock(RESET_BACK) }
}

test('the record of the Enter is written whole: a temp file, then a rename, never in place', async () => {
  const { r, fs, clock } = usageBackRig()
  const watchPath = watchPathOf(r)
  const seeded = JSON.parse(fs.readFile(watchPath)!)
  fs.writeFile(watchPath, `${JSON.stringify({ ...seeded, agents: { ...seeded.agents, 913: { lastEnterAt: '2026-10-30T09:00:00.000Z' } } })}\n`)
  const inPlace: string[] = []
  const landed: string[] = []
  const writeFile = fs.writeFile
  const rename = fs.rename
  fs.writeFile = (p, t, o) => {
    if (p === watchPath || p === enterCopyOf(r)) inPlace.push(p)
    writeFile(p, t, o)
  }
  fs.rename = (a, b) => {
    if (a !== b && (b === watchPath || b === enterCopyOf(r))) landed.push(b)
    rename(a, b)
  }
  const tmux = fakeTmux(socketOf(r), (s) => (s.entered ? IDLE : picker()))
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  await runLimitPass(ctx)
  assert.equal(enters(tmux.calls).length, 1)
  assert.deepEqual(inPlace, [], 'neither record is ever written in place (a crash mid write would tear it)')
  assert.ok(landed.includes(watchPath) && landed.includes(enterCopyOf(r)), `both land by rename: ${landed.join(', ')}`)
  assert.equal(JSON.parse(fs.readFile(watchPath)!).agents['913'].lastEnterAt, '2026-10-30T09:00:00.000Z', 'the other agents are kept')
  assert.equal(JSON.parse(fs.readFile(enterCopyOf(r))!).lastEnterAt, new Date(SWAP_AT + MIN).toISOString())
})

test('a corrupt record (torn, empty, or the wrong shape): no Enter for an hour, the bad copy is kept aside, then one Enter', async () => {
  const torn = '{"schemaVersion":1,"agents":{"912":{"lastEnterAt":"2026-11-01T16:5'
  for (const [label, path, body] of [
    ['torn watch file', 'watch', torn],
    ['empty watch file', 'watch', ''],
    ['watch file of the wrong shape', 'watch', '{"agents":[]}'],
    ['torn agent copy', 'copy', '{"schemaVersion":1,"lastEnt'],
  ] as const) {
    // A lost watch record also loses the account seen at the limit, so the watch cases stand on the reset time.
    const { r, fs, clock } = path === 'watch' ? resetBackRig() : usageBackRig()
    const base = clock.now()
    const target = path === 'watch' ? watchPathOf(r) : enterCopyOf(r)
    fs.writeFile(target, body)
    const tmux = fakeTmux(socketOf(r), (s) => (s.entered ? IDLE : picker()))
    const { ctx, logs } = ctxFor(r, fs, clock, tmux.exec)
    const first = await runLimitPass(ctx)
    assert.equal(first.agents[0].outcome, 'waiting', `${label}: a record that cannot be read blocks the key`)
    assert.equal(enters(tmux.calls).length, 0, label)
    assert.equal(fs.readFile(`${target}.lost`), body, `${label}: the unreadable copy is kept for a person`)
    assert.ok(logs.some((l) => /record .*could not be read/.test(l)), `${label}: logged`)
    clock.set(base + 59 * MIN)
    assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'waiting', `${label}: still inside the hour`)
    assert.equal(enters(tmux.calls).length, 0, label)
    clock.set(base + HOUR)
    await runLimitPass(ctx)
    assert.equal(enters(tmux.calls).length, 1, `${label}: an hour after the loss was seen, one Enter`)
    assertOnlySafeTmux(tmux.calls)
  }
})

test('the watcher record deleted after an Enter: the agent copy still holds the hour (and the other way round)', async () => {
  for (const gone of ['watch', 'copy'] as const) {
    // The watch record carries the account seen at the limit; the watch case stands on the reset time.
    const { r, fs, clock } = gone === 'watch' ? resetBackRig() : usageBackRig()
    const base = clock.now()
    // The Enter "does not take": the picker stays up, so every pass would press again if it could.
    const tmux = fakeTmux(socketOf(r), () => picker())
    const { ctx } = ctxFor(r, fs, clock, tmux.exec)
    assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'not_taken')
    assert.equal(enters(tmux.calls).length, 1)
    fs.rm(gone === 'watch' ? watchPathOf(r) : enterCopyOf(r))
    clock.set(base + 10 * MIN)
    assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'waiting', `${gone} gone: the other record holds the hour`)
    assert.equal(enters(tmux.calls).length, 1, `${gone} gone: still one Enter`)
    clock.set(base + HOUR)
    await runLimitPass(ctx)
    assert.equal(enters(tmux.calls).length, 2, `${gone} gone: the hour is spent, one more`)
    assertOnlySafeTmux(tmux.calls)
  }
})

test('a record that is there but cannot be read (the real fs reads it as null) holds the key and is left as it is', async () => {
  const { r, fs, clock } = resetBackRig()
  fs.writeFile(watchPathOf(r), `${JSON.stringify({ schemaVersion: 1, agents: { 912: { lastEnterAt: new Date(RESETS_AT).toISOString() } } })}\n`)
  const readFile = fs.readFile
  let locked = true
  fs.readFile = (p: string) => (locked && p === watchPathOf(r) ? null : readFile(p))
  const tmux = fakeTmux(socketOf(r), (s) => (s.entered ? IDLE : picker()))
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'waiting', 'an unreadable record is not "never pressed"')
  assert.equal(enters(tmux.calls).length, 0)
  locked = false
  assert.equal(JSON.parse(fs.readFile(watchPathOf(r))!).agents['912'].lastEnterAt, new Date(RESETS_AT).toISOString(), 'the other entries are not overwritten with one agent')
})

test('a lost watch record also forgets the account seen at the limit: another account is then no proof, only the reset time is', async () => {
  const { r, fs, clock } = usageBackRig()
  fs.writeFile(watchPathOf(r), '{"schemaVersion":1,"agents":{"912":{"limitAcc')
  const tmux = fakeTmux(socketOf(r), (s) => (s.entered ? IDLE : picker()))
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  for (const later of [0, 2 * HOUR]) {
    clock.set(SWAP_AT + MIN + later)
    assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'limited', `+${later / MIN} min`)
  }
  assert.equal(limitWatch(fs, r)?.limitAccount, undefined, 'over 5 minutes after the limit: no read says which account hit it')
  assert.deepEqual(tmux.calls, [])
  clock.set(RESET_BACK)
  assert.equal(((await runLimitPass(ctx)).agents[0] as any).how, 'reset_passed')
})

test('setting a bad record aside never loses the hold: if the fresh write fails, the bad file stays and still holds the key', async () => {
  const { r, fs, clock } = usageBackRig()
  fs.writeFile(watchPathOf(r), '{"agents":')
  const writeFile = fs.writeFile
  fs.writeFile = (p, t, o) => (p.startsWith(watchPathOf(r)) && !p.endsWith('.lost') ? (() => { throw new Error('EACCES') })() : writeFile(p, t, o))
  const tmux = fakeTmux(socketOf(r), (s) => (s.entered ? IDLE : picker()))
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  for (const later of [0, 5 * MIN, 2 * HOUR]) {
    clock.set(SWAP_AT + MIN + later)
    const out = await runLimitPass(ctx)
    assert.equal(enters(tmux.calls).length, 0, `+${later / MIN} min: no key while the record cannot be repaired`)
    assert.notEqual(out.agents[0].outcome, 'freed')
  }
  assert.equal(fs.readFile(watchPathOf(r)), '{"agents":', 'the bad file is still there, still holding')
})

test('a record that turns unreadable AFTER the key, at the freed write, is logged, never silent', async () => {
  const { r, fs, clock } = usageBackRig()
  const tmux = fakeTmux(socketOf(r), (s) => (s.entered ? IDLE : picker()))
  clock.onSleep((nowMs) => {
    if (tmux.state.entered === 1 && !fs.readFile(r.transcript)!.includes('Catching up')) appendTranscript(fs, r, assistantTurn(nowMs))
  })
  const readFile = fs.readFile
  fs.readFile = (p: string) => (tmux.state.entered === 1 && p === watchPathOf(r) ? null : readFile(p))
  const { ctx, logs } = ctxFor(r, fs, clock, tmux.exec)
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'freed')
  assert.ok(logs.some((l) => /the Enter went out, but the record could not be written/.test(l)), logs.join('\n'))
})

test('a notice told after the key, whose record turns unreadable, is logged: it may be told again', async () => {
  const { r, fs, clock } = usageBackRig()
  let pickerUp = true
  const tmux = fakeTmux(socketOf(r), () => (pickerUp ? picker() : IDLE), () => {
    pickerUp = false
  })
  const readFile = fs.readFile
  fs.readFile = (p: string) => (tmux.state.entered === 1 && p === watchPathOf(r) ? null : readFile(p))
  const { ctx, logs } = ctxFor(r, fs, clock, tmux.exec)
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'closed', 'nothing was waiting: only the notice writes after the key')
  assert.ok(logs.some((l) => /the watch record could not be read; this notice may be told again/.test(l)), logs.join('\n'))
})

test('a rename that fails AFTER the key never hides the press: the outcome still says it was pressed', async () => {
  const { r, fs, clock } = usageBackRig()
  const tmux = fakeTmux(socketOf(r), (s) => (s.entered ? IDLE : picker()))
  clock.onSleep((nowMs) => {
    if (tmux.state.entered === 1 && !fs.readFile(r.transcript)!.includes('Catching up')) appendTranscript(fs, r, assistantTurn(nowMs))
  })
  const rename = fs.rename
  fs.rename = (a, b) => {
    if (tmux.state.entered === 1) throw new Error('EBUSY')
    rename(a, b)
  }
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  const out = await runLimitPass(ctx)
  assert.equal(enters(tmux.calls).length, 1)
  assert.equal(out.agents[0].outcome, 'freed', 'reported as pressed and freed, not as an error')
})

test('the Enter cannot be put on disk (a write throws, or does not land): no key', async () => {
  const breakers: Array<[string, (fs: MemoryFs, r: Rig) => void]> = [
    ['the watch file rename throws', (fs, r) => {
      const rename = fs.rename
      fs.rename = (a, b) => (b === watchPathOf(r) ? (() => { throw new Error('EPERM') })() : rename(a, b))
    }],
    ['the watch file write is lost', (fs, r) => {
      const writeFile = fs.writeFile
      fs.writeFile = (p, t, o) => (p.startsWith(watchPathOf(r)) ? undefined : writeFile(p, t, o))
    }],
    // The rename succeeds but what landed is not this Enter: only the read back can catch it.
    ['the watch file lands without this Enter', (fs, r) => {
      const writeFile = fs.writeFile
      fs.writeFile = (p, t, o) => writeFile(p, p === `${watchPathOf(r)}.tmp` ? '{"schemaVersion":1,"agents":{}}\n' : t, o)
    }],
    ['the agent copy lands with another time', (fs, r) => {
      const writeFile = fs.writeFile
      fs.writeFile = (p, t, o) => writeFile(p, p === `${enterCopyOf(r)}.tmp` ? '{"schemaVersion":1,"lastEnterAt":"2026-10-01T00:00:00.000Z"}\n' : t, o)
    }],
    ['the agent copy write throws', (fs, r) => {
      const writeFile = fs.writeFile
      fs.writeFile = (p, t, o) => (p.startsWith(enterCopyOf(r)) ? (() => { throw new Error('ENOSPC') })() : writeFile(p, t, o))
    }],
  ]
  for (const [label, breakIt] of breakers) {
    const { r, fs, clock } = usageBackRig()
    breakIt(fs, r)
    const tmux = fakeTmux(socketOf(r), (s) => (s.entered ? IDLE : picker()))
    const { ctx } = ctxFor(r, fs, clock, tmux.exec)
    const out = await runLimitPass(ctx)
    assert.deepEqual([out.agents[0].outcome, out.agents[0].reason], ['not_pressed', 'record_unsaved'], label)
    assert.equal(enters(tmux.calls).length, 0, `${label}: no key without the record on disk`)
    assertOnlySafeTmux(tmux.calls)
  }
})

// -- the press itself ------------------------------------------------------------------------------------

test('the screen changed between the read and the press: no key is sent', async () => {
  const r = linuxRig()
  const fs = agentFs(r)
  writeTranscript(fs, r, [limitRecord()])
  switchAccount(fs, r, SWAP_AT)
  const clock = fakeClock(SWAP_AT + MIN)
  // The second read (the one right before the key) shows another screen: someone pressed already.
  const tmux = fakeTmux(socketOf(r), (s) => (s.captures >= 2 ? IDLE : picker()))
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  const out = await runLimitPass(ctx)
  assertOnlySafeTmux(tmux.calls)
  assert.equal(enters(tmux.calls).length, 0)
  assert.equal(out.agents[0].outcome, 'not_pressed')
})

test('still limited after the Enter (another account, but one that is capped too): the owner is told Claude still refuses', async () => {
  const r = linuxRig()
  const fs = agentFs(r)
  writeTranscript(fs, r, [limitRecord()])
  switchAccount(fs, r, SWAP_AT)
  const clock = fakeClock(SWAP_AT + MIN)
  const tmux = fakeTmux(socketOf(r), (s) => (s.entered ? IDLE : picker()))
  clock.onSleep((nowMs) => {
    if (tmux.state.entered === 1 && fs.readFile(r.transcript)!.split('\n').filter(Boolean).length === 1) appendTranscript(fs, r, limitRecord(nowMs))
  })
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  const out = await runLimitPass(ctx)
  assert.equal(enters(tmux.calls).length, 1)
  assert.equal(out.agents[0].outcome, 'still_limited')
  assert.equal(noticeOf(fs, r)!.outcome, 'still_limited')
})

// Ares's ruling (option A, 2026-11-02): a login refresh is proof only until one press on it is followed
// by the limit again; then only the reset time counts for that agent until the reset passes, and the
// owner is told once, in plain words, that the watcher waits for the reset time (never to resend).
test('option A: a miss on the login proof, then no press until the reset time, then exactly one press; the owner is told once', async () => {
  const { r, fs, clock } = usageBackRig()
  const notices: string[] = []
  const rename = fs.rename
  fs.rename = (a, b) => {
    rename(a, b)
    if (b.endsWith(LIMIT_NOTICE_FILE_NAME)) notices.push(parseLimitNotice(fs.readFile(b)!)!.outcome)
  }
  // The CLI reopens the picker on every refusal; the fake only records the Enter it would get.
  const tmux = fakeTmux(socketOf(r), () => picker())
  clock.onSleep((nowMs) => {
    const lines = fs.readFile(r.transcript)!.split('\n').filter(Boolean).length
    if (tmux.state.entered === 1 && lines === 1) appendTranscript(fs, r, limitRecord(nowMs)) // Claude refuses again
    if (tmux.state.entered === 2 && lines === 2) appendTranscript(fs, r, assistantTurn(nowMs)) // after the reset: a real turn
  })
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  const miss: any = await runLimitPass(ctx)
  assert.deepEqual([miss.agents[0].outcome, miss.agents[0].how], ['still_limited', 'login_changed'])
  assert.equal(enters(tmux.calls).length, 1)
  const told = noticeOf(fs, r)!
  assert.deepEqual([told.outcome, told.how, told.resetsAt], ['still_limited', 'login_changed', new Date(RESETS_AT).toISOString()])
  const words = limitNoticeText(told)
  assert.match(words, /waits for the limit to reset at 2026-11-06 16:00 UTC/)
  assert.doesNotMatch(words, /send|another Claude account|sign it in/i, 'the owner is never asked to resend or to sign in again')
  fs.rm(`${r.stateDir}/${LIMIT_NOTICE_FILE_NAME}`) // the daemon took it

  // Even another account signed in before the reset is no proof any more, for this agent.
  for (const later of [2 * HOUR, 26 * HOUR, 3 * 24 * HOUR]) {
    switchAccount(fs, r, SWAP_AT + later - MIN)
    clock.set(SWAP_AT + later)
    const out = await runLimitPass(ctx)
    assert.equal(out.agents[0].outcome, 'limited', `+${later / HOUR} h: the login proof is spent`)
    assert.equal(enters(tmux.calls).length, 1, `+${later / HOUR} h: no press before the reset time`)
    assert.equal(noticeOf(fs, r), null, `+${later / HOUR} h: told once, not again`)
  }

  // The reset time passes: exactly one press, and it frees the agent.
  clock.set(RESETS_AT + 2 * MIN)
  const reset: any = await runLimitPass(ctx)
  assert.deepEqual([reset.agents[0].outcome, reset.agents[0].how], ['freed', 'reset_passed'])
  assert.equal(enters(tmux.calls).length, 2, 'exactly one press after the miss')
  assert.deepEqual(notices, ['still_limited', 'freed'], 'told once that the watcher waits, then once that it works again')
  // A real turn ends the episode: the next limit may use a login refresh as proof again.
  clock.set(RESETS_AT + 20 * MIN)
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'none')
  assert.equal(enters(tmux.calls).length, 2)
  assert.equal(limitWatch(fs, r).loginProofOff, undefined)
  assertOnlySafeTmux(tmux.calls)
})

test('option A lasts only until the reset passes: a later limit with a later reset may use a login change again', async () => {
  const { r, fs, clock } = usageBackRig()
  // After the reset nobody pressed (the picker was gone), and a new refusal came with a new reset.
  let pickerUp = true
  const tmux = fakeTmux(socketOf(r), () => (pickerUp ? picker() : IDLE))
  clock.onSleep((nowMs) => {
    if (tmux.state.entered === 1 && fs.readFile(r.transcript)!.split('\n').filter(Boolean).length === 1) appendTranscript(fs, r, limitRecord(nowMs))
  })
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'still_limited')
  pickerUp = false
  clock.set(RESETS_AT + 2 * MIN)
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'no_picker')
  pickerUp = true
  const again = RESETS_AT + 2 * HOUR
  appendTranscript(fs, r, limitRecord(again, again + 7 * 24 * HOUR))
  switchAccount(fs, r, again + 5 * MIN)
  clock.set(again + 10 * MIN)
  const out: any = await runLimitPass(ctx)
  // The fake answers nothing to this press (the picker stays): what counts is that the login change was proof again.
  assert.deepEqual([out.agents[0].outcome, out.agents[0].how, enters(tmux.calls).length], ['not_taken', 'login_changed', 2])
  assertOnlySafeTmux(tmux.calls)
})

test('option A counts from the refusal, not the press: a real turn just before the refusal does not end it', async () => {
  const { r, fs, clock } = usageBackRig()
  const tmux = fakeTmux(socketOf(r), () => picker())
  clock.onSleep((nowMs) => {
    // Inside one poll: the queue drains into one answered turn, then Claude refuses the next.
    if (tmux.state.entered === 1 && fs.readFile(r.transcript)!.split('\n').filter(Boolean).length === 1) {
      appendTranscript(fs, r, assistantTurn(nowMs - 2_000))
      appendTranscript(fs, r, limitRecord(nowMs - 1_000))
    }
  })
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'still_limited')
  switchAccount(fs, r, SWAP_AT + 2 * HOUR - MIN)
  clock.set(SWAP_AT + 2 * HOUR)
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'limited', 'the login proof is still spent')
  assert.equal(enters(tmux.calls).length, 1)
  assertOnlySafeTmux(tmux.calls)
})

test('option A also when the refusal comes after the verify (the press closed the picker, Claude refused the next message)', async () => {
  const { r, fs, clock } = usageBackRig()
  let pickerUp = true
  const tmux = fakeTmux(socketOf(r), () => (pickerUp ? picker() : IDLE), () => {
    pickerUp = false
  })
  const notices: string[] = []
  const rename = fs.rename
  fs.rename = (a, b) => {
    rename(a, b)
    if (b.endsWith(LIMIT_NOTICE_FILE_NAME)) notices.push(parseLimitNotice(fs.readFile(b)!)!.outcome)
  }
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'closed', 'nothing was waiting')
  // An hour later the owner writes; Claude refuses it and the picker opens again. No real turn since.
  const refusedAt = SWAP_AT + 70 * MIN
  appendTranscript(fs, r, limitRecord(refusedAt))
  pickerUp = true
  for (const later of [80 * MIN, 3 * HOUR, 26 * HOUR]) {
    switchAccount(fs, r, SWAP_AT + later - MIN) // even another account: the proof is spent
    clock.set(SWAP_AT + later)
    assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'limited', `+${later / MIN} min: the press on the login proof met the limit again`)
  }
  assert.equal(enters(tmux.calls).length, 1, 'no second press before the reset')
  assert.deepEqual(notices, ['closed', 'still_limited'], 'told once that the watcher waits for the reset')
  assert.match(limitNoticeText(noticeOf(fs, r)!), /waits for the limit to reset at 2026-11-06 16:00 UTC/)
  clock.set(RESETS_AT + 2 * MIN)
  await runLimitPass(ctx)
  assert.equal(enters(tmux.calls).length, 2, 'the reset passed: one press')
  assertOnlySafeTmux(tmux.calls)
})

function lateMissRig() {
  const { r, fs, clock } = usageBackRig()
  let pickerUp = true
  const tmux = fakeTmux(socketOf(r), () => (pickerUp ? picker() : IDLE), () => {
    pickerUp = false
  })
  const notices: string[] = []
  const rename = fs.rename
  fs.rename = (a, b) => {
    rename(a, b)
    if (b.endsWith(LIMIT_NOTICE_FILE_NAME)) notices.push(parseLimitNotice(fs.readFile(b)!)!.outcome)
  }
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  return { r, fs, clock, tmux, notices, ctx, reopen: () => (pickerUp = true) }
}

test('option A late miss is bounded: a refusal days after a press that closed the picker is a new limit, a login change counts again', async () => {
  const { r, fs, clock, tmux, ctx, reopen } = lateMissRig()
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'closed')
  // Two days idle; other agents on the login used the new account up; the next message is refused,
  // with the new account's own reset: a new limit, not the one the press was on.
  const refusedAt = SWAP_AT + 2 * 24 * HOUR
  appendTranscript(fs, r, limitRecord(refusedAt, RESETS_AT + 3 * 24 * HOUR))
  reopen()
  switchAccount(fs, r, refusedAt + 30 * MIN) // the owner switched the account again
  clock.set(refusedAt + 40 * MIN)
  const out: any = await runLimitPass(ctx)
  assert.deepEqual([out.agents[0].how, enters(tmux.calls).length], ['login_changed', 2], 'not blamed on the press two days ago')
  assertOnlySafeTmux(tmux.calls)
})

test('option A late miss on a weekly limit: a refusal hours after the press, with the same reset, is the same limit; no press until the reset', async () => {
  const { r, fs, clock, tmux, notices, ctx, reopen } = lateMissRig()
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'closed', 'a token refresh moved the file; nothing was waiting')
  // The next message, the next morning, is refused with the same weekly reset: the press did not lift it.
  const refusedAt = SWAP_AT + 14 * HOUR
  appendTranscript(fs, r, limitRecord(refusedAt, RESETS_AT))
  reopen()
  for (const later of [30 * MIN, 3 * HOUR, 30 * HOUR]) {
    switchAccount(fs, r, refusedAt + later - 10 * MIN) // even another account: the proof is spent
    clock.set(refusedAt + later)
    assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'limited', `+${later / MIN} min: the login proof is spent`)
  }
  assert.equal(enters(tmux.calls).length, 1, 'no second press on a login refresh')
  assert.deepEqual(notices, ['closed', 'still_limited'], 'told once that the watcher waits for the reset')
  clock.set(RESETS_AT + 2 * MIN)
  const out: any = await runLimitPass(ctx)
  assert.deepEqual([out.agents[0].how, enters(tmux.calls).length], ['reset_passed', 2], 'the reset passed: one press')
  assertOnlySafeTmux(tmux.calls)
})

test('option A late miss ends at the pressed limit\'s own reset: a new session limit soon after it is a new limit, a login change counts again', async () => {
  const r = linuxRig()
  const fs = agentFs(r)
  const sessionReset = LIMIT_AT + 2 * HOUR // a session limit: it resets two hours after the hit
  writeTranscript(fs, r, [limitRecord(LIMIT_AT, sessionReset)])
  switchAccount(fs, r, SWAP_AT)
  const clock = fakeClock(SWAP_AT + MIN)
  let pickerUp = true
  const tmux = fakeTmux(socketOf(r), () => (pickerUp ? picker() : IDLE), () => {
    pickerUp = false
  })
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'closed')
  // The session reset passed; within the 5 h window a new session limit, with its own later reset.
  const refusedAt = sessionReset + HOUR
  appendTranscript(fs, r, limitRecord(refusedAt, refusedAt + 5 * HOUR))
  pickerUp = true
  switchAccount(fs, r, refusedAt + 20 * MIN) // the owner switched the account
  clock.set(refusedAt + 30 * MIN)
  const out: any = await runLimitPass(ctx)
  assert.deepEqual([out.agents[0].how, enters(tmux.calls).length], ['login_changed', 2], 'not blamed on the press before the reset')
  assertOnlySafeTmux(tmux.calls)
})

test('option A late miss never once the reset passed: no "waits for the reset" notice for a time already gone, one press', async () => {
  const { r, fs, clock, tmux, notices, ctx, reopen } = lateMissRig()
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'closed')
  appendTranscript(fs, r, limitRecord(SWAP_AT + 70 * MIN))
  reopen()
  // The watcher's next look is after the reset (it was off meanwhile).
  clock.set(RESETS_AT + 2 * MIN)
  const out: any = await runLimitPass(ctx)
  assert.deepEqual([out.agents[0].how, enters(tmux.calls).length], ['reset_passed', 2])
  assert.ok(!notices.includes('still_limited'), `no still limited notice: ${notices.join(', ')}`)
  assertOnlySafeTmux(tmux.calls)
})

test('a press that freed the agent forgets the proof it was on; a refusal with no reset time never borrows one that passed', async () => {
  const { r, fs, clock } = usageBackRig()
  const tmux = fakeTmux(socketOf(r), (s) => (s.entered ? IDLE : picker()))
  clock.onSleep((nowMs) => {
    if (tmux.state.entered === 1 && !fs.readFile(r.transcript)!.includes('Catching up')) appendTranscript(fs, r, assistantTurn(nowMs))
  })
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'freed')
  assert.equal(limitWatch(fs, r).lastEnterHow, undefined, 'freed: nothing left to count as a later miss')

  // After the reset passed: a press on it, and Claude refuses again with no machine readable reset.
  const r2 = linuxRig()
  const fs2 = agentFs(r2)
  writeTranscript(fs2, r2, [limitRecord()])
  const clock2 = fakeClock(RESETS_AT + 2 * MIN)
  const tmux2 = fakeTmux(socketOf(r2), () => picker())
  const bare = JSON.stringify({ ...JSON.parse(limitRecord(RESETS_AT + 3 * MIN)), apiErrorParams: {} })
  clock2.onSleep((nowMs) => {
    if (tmux2.state.entered === 1 && fs2.readFile(r2.transcript)!.split('\n').filter(Boolean).length === 1) {
      appendTranscript(fs2, r2, JSON.stringify({ ...JSON.parse(bare), timestamp: new Date(nowMs).toISOString() }))
    }
  })
  const out: any = await runLimitPass(ctxFor(r2, fs2, clock2, tmux2.exec).ctx)
  assert.equal(out.agents[0].outcome, 'still_limited')
  const told = noticeOf(fs2, r2)!
  assert.equal(told.resetsAt, null, 'the passed reset is not the time the watcher waits for')
  assert.doesNotMatch(limitNoticeText(told), /2026-11-06 16:00 UTC/)
})

test('a refusal with no reset time of its own: the owner is never promised a press at a borrowed one', async () => {
  const { r, fs, clock } = usageBackRig()
  const tmux = fakeTmux(socketOf(r), () => picker())
  clock.onSleep((nowMs) => {
    if (tmux.state.entered === 1 && fs.readFile(r.transcript)!.split('\n').filter(Boolean).length === 1) {
      appendTranscript(fs, r, JSON.stringify({ ...JSON.parse(limitRecord(nowMs)), apiErrorParams: {} }))
    }
  })
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'still_limited')
  const told = noticeOf(fs, r)!
  assert.equal(told.resetsAt, null, 'Claude gave no reset time with this refusal')
  assert.match(limitNoticeText(told), /gave no reset time/)
  assert.doesNotMatch(limitNoticeText(told), /2026-11-06 16:00 UTC/)
  // The login proof stays spent for as long as such a refusal lasts, a weekly one here: no reset is borrowed for that either.
  const refusedAt = Date.parse(JSON.parse(fs.readFile(r.transcript)!.trim().split('\n').at(-1)!).timestamp)
  assert.equal(limitWatch(fs, r).loginProofOff.until, new Date(refusedAt + 7 * 24 * HOUR).toISOString())
})

test('option A ends with the episode: after a real turn (the owner fixed it), the next limit may use a login change again', async () => {
  const { r, fs, clock } = usageBackRig()
  const tmux = fakeTmux(socketOf(r), () => picker())
  clock.onSleep((nowMs) => {
    const lines = fs.readFile(r.transcript)!.split('\n').filter(Boolean).length
    if (tmux.state.entered === 1 && lines === 1) appendTranscript(fs, r, limitRecord(nowMs))
    if (tmux.state.entered === 2 && lines === 4) appendTranscript(fs, r, assistantTurn(nowMs))
  })
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'still_limited')
  // The owner restarted it on another account: a real turn, then later a new limit on that account.
  const back = SWAP_AT + 3 * HOUR
  appendTranscript(fs, r, assistantTurn(back))
  appendTranscript(fs, r, limitRecord(back + HOUR))
  switchAccount(fs, r, back + HOUR + 5 * MIN)
  clock.set(back + HOUR + 10 * MIN)
  assert.deepEqual(
    [(await runLimitPass(ctx)).agents[0].outcome, enters(tmux.calls).length],
    ['freed', 2],
    'a new episode: the login change is proof again, one press',
  )
  assertOnlySafeTmux(tmux.calls)
})

test('closed but no turn yet (nothing was waiting): the picker is gone, the notice says it answers the next message', async () => {
  const r = linuxRig()
  const fs = agentFs(r)
  writeTranscript(fs, r, [limitRecord()])
  switchAccount(fs, r, SWAP_AT)
  const clock = fakeClock(SWAP_AT + MIN)
  const tmux = fakeTmux(socketOf(r), (s) => (s.entered ? IDLE : picker()))
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  const out = await runLimitPass(ctx)
  assert.equal(enters(tmux.calls).length, 1)
  assert.equal(out.agents[0].outcome, 'closed')
  assert.equal(noticeOf(fs, r)!.outcome, 'closed')
})

test('no tmux on this computer: no key; the owner gets the one tap fix (Restart now), once', async () => {
  const r = linuxRig()
  const fs = agentFs(r)
  writeTranscript(fs, r, [limitRecord()])
  switchAccount(fs, r, SWAP_AT)
  const clock = fakeClock(SWAP_AT + MIN)
  const tmux = fakeTmux(socketOf(r), () => picker())
  const { ctx } = ctxFor(r, fs, clock, tmux.exec, { tmuxPath: null })
  const out = await runLimitPass(ctx)
  assert.deepEqual(tmux.calls, [])
  assert.deepEqual([out.agents[0].outcome, noticeOf(fs, r)?.why], ['cannot_press', 'no_tmux'])
})

test('a real turn after the limit (the agent already came back): nothing to do', async () => {
  const r = linuxRig()
  const fs = agentFs(r)
  writeTranscript(fs, r, [limitRecord(), assistantTurn(LIMIT_AT + 20 * MIN)])
  switchAccount(fs, r, SWAP_AT)
  const clock = fakeClock(SWAP_AT + 30 * MIN)
  const tmux = fakeTmux(socketOf(r), () => picker())
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  const out = await runLimitPass(ctx)
  assert.deepEqual(tmux.calls, [])
  assert.equal(out.agents[0].outcome, 'none')
})

test('an agent the keep-alive switch did not clear is never looked at', async () => {
  const r = linuxRig()
  const fs = agentFs(r)
  writeTranscript(fs, r, [limitRecord()])
  switchAccount(fs, r, SWAP_AT)
  const clock = fakeClock(SWAP_AT + MIN)
  const tmux = fakeTmux(socketOf(r), () => picker())
  const { ctx } = ctxFor(r, fs, clock, tmux.exec, { assistantIds: [] })
  const out = await runLimitPass(ctx)
  assert.deepEqual([out.agents, tmux.calls], [[], []])
})

test('macOS keeps the login in the Keychain: the account is read the same way, so another account frees the agent there too', async () => {
  const r = { ...linuxRig(), platform: 'darwin' }
  const fs = agentFs(r)
  writeTranscript(fs, r, [limitRecord()])
  switchAccount(fs, r, SWAP_AT)
  const clock = fakeClock(SWAP_AT + MIN)
  const tmux = fakeTmux(agentServiceNamesFor('912', r.home, 'darwin')!.current.tmuxSocket, (s) => (s.entered ? IDLE : picker()))
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  const out: any = await runLimitPass(ctx)
  assert.deepEqual([out.agents[0].how, enters(tmux.calls).length], ['login_changed', 1])
})

// -- rule A: only another ACCOUNT is proof; rule C: a status read that fails presses nothing --------------

/** A limited agent, its first look recorded by the pass itself (no seeded record). */
function firstLookRig(platform: 'linux' | 'darwin' = 'linux') {
  const r = { ...linuxRig(), platform }
  const fs = agentFs(r)
  writeTranscript(fs, r, [assistantTurn(LIMIT_AT - 5 * MIN), limitRecord()])
  const clock = fakeClock(LIMIT_AT + 2 * MIN)
  const tmux = fakeTmux(agentServiceNamesFor('912', r.home, platform)!.current.tmuxSocket, (s) => (s.entered ? IDLE : picker()))
  clock.onSleep((nowMs) => {
    if (tmux.state.entered === 1 && fs.readFile(r.transcript)!.split('\n').filter(Boolean).length === 2) appendTranscript(fs, r, assistantTurn(nowMs))
  })
  return { r, fs, clock, tmux }
}
const owner = (fs: MemoryFs, atMs: number, name: string) => accountsOf.set(fs, [...(accountsOf.get(fs) ?? [[Number.NEGATIVE_INFINITY, 'A']]), [atMs, name]])

test('the first look at a limit records the signed in account, as a token only; then another account frees the agent', async () => {
  const { r, fs, clock, tmux } = firstLookRig()
  const { ctx, accountReads } = ctxFor(r, fs, clock, tmux.exec)
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'limited')
  assert.deepEqual(limitWatch(fs, r).limitAccount, { limitAt: new Date(LIMIT_AT).toISOString(), token: tokenOf('A') })
  assert.equal(accountReads.length, 1, 'one status read on the first look, never a second for the same look')
  assert.equal(accountReads[0].configDir, null, 'read as it launched: no config folder in its recipe, none for the read')
  assert.deepEqual(tmux.calls, [])
  owner(fs, SWAP_AT, 'B')
  clock.set(SWAP_AT + MIN)
  const out: any = await runLimitPass(ctx)
  assert.deepEqual([out.agents[0].outcome, out.agents[0].how, enters(tmux.calls).length], ['freed', 'login_changed', 1])
  assertOnlySafeTmux(tmux.calls)
})

test('R3-L1 a seat signed in just after the limit is not the account AT it: going back to the limited seat presses nothing', async () => {
  const { r, fs, clock, tmux } = firstLookRig()
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  owner(fs, LIMIT_AT + 5_000, 'B') // the owner signs in to seat B five seconds after the limit on seat A
  clock.set(LIMIT_AT + 20_000)
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'limited')
  owner(fs, LIMIT_AT + 5 * MIN, 'A') // and back to seat A, the seat that is limited
  clock.set(LIMIT_AT + 6 * MIN)
  await runLimitPass(ctx)
  assert.deepEqual(enters(tmux.calls), [], 'seat A is the seat at the limit: no key')
})

test('M2 (r4): with no read from before the limit the account at it is unknown: another account presses nothing', async () => {
  const { r, fs, clock, tmux } = firstLookRig()
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  const noMemory = (input: any) => ctx.readAccount(input)
  const bare = { ...ctx, readAccount: noMemory }
  assert.equal((await runLimitPass(bare)).agents[0].outcome, 'limited')
  // Recorded as unknown (token null), so no later look takes a read for the account at it.
  assert.deepEqual(limitWatch(fs, r)?.limitAccount, { limitAt: new Date(LIMIT_AT).toISOString(), token: null })
  owner(fs, SWAP_AT, 'B')
  clock.set(SWAP_AT + MIN)
  await runLimitPass(bare)
  assert.deepEqual(enters(tmux.calls), [])
})

test('M2 (r4): an agent with no limit keeps a read of its login for the next limit to compare with', async () => {
  const r = linuxRig()
  const fs = agentFs(r)
  writeTranscript(fs, r, [assistantTurn(LIMIT_AT - 5 * MIN)])
  const clock = fakeClock(LIMIT_AT)
  const tmux = fakeTmux(agentServiceNamesFor('912', r.home, 'linux')!.current.tmuxSocket, () => IDLE)
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  const kept: any[] = []
  const readAccount = Object.assign((input: any) => ctx.readAccount(input), { keepFresh: (input: any) => kept.push(input) })
  assert.equal((await runLimitPass({ ...ctx, readAccount })).agents[0].outcome, 'none')
  assert.deepEqual(kept.map((k) => k.configDir), [null], 'read as it launched')
})

test('a first look later than 5 minutes after the limit records no account: the owner signed in since, so only the reset counts', async () => {
  const { r, fs, clock, tmux } = firstLookRig()
  const { ctx, accountReads } = ctxFor(r, fs, clock, tmux.exec)
  // Limited on A; the owner signs in as B before the watcher first looks, 20 minutes on.
  owner(fs, LIMIT_AT + 5 * MIN, 'B')
  clock.set(LIMIT_AT + 20 * MIN)
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'limited')
  assert.equal(limitWatch(fs, r)?.limitAccount, undefined, 'B was not the account at the limit, so it is not kept as it')
  assert.equal(accountReads.length, 0, 'too late to tell which account hit the limit: no read at all')
  // Back on A, the limited account: A is not "another account", so no press.
  owner(fs, LIMIT_AT + 25 * MIN, 'A')
  clock.set(LIMIT_AT + 30 * MIN)
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'limited')
  assert.deepEqual(tmux.calls, [])
})

test('m7 (r1): the account kept for one limit never stands in for the next: a second limit, on another seat, is read afresh', async () => {
  const { r, fs, clock, tmux } = firstLookRig()
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'limited')
  assert.equal(limitWatch(fs, r).limitAccount.token, tokenOf('A'))
  // The owner moves the agent to seat B; it works again, then hits a second limit, on B.
  const LIMIT2 = LIMIT_AT + 3 * HOUR
  owner(fs, LIMIT_AT + 30 * MIN, 'B')
  appendTranscript(fs, r, assistantTurn(LIMIT_AT + 31 * MIN))
  appendTranscript(fs, r, limitRecord(LIMIT2))
  clock.set(LIMIT2 + MIN)
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'limited', 'B is the seat AT this limit, never proof that usage is back')
  assert.deepEqual(limitWatch(fs, r).limitAccount, { limitAt: new Date(LIMIT2).toISOString(), token: tokenOf('B') })
  assert.deepEqual(enters(tmux.calls), [])
})

test('m2: the account token, the email and the organization never reach a log line, a notice or the pass result', async () => {
  const { r, fs, clock, tmux } = firstLookRig()
  const { ctx, logs } = ctxFor(r, fs, clock, tmux.exec)
  const results: unknown[] = [await runLimitPass(ctx)]
  const ok = ctx.readAccount
  ctx.readAccount = () => ({ ok: false, why: 'timed_out' })
  clock.set(LIMIT_AT + 5 * MIN)
  results.push(await runLimitPass(ctx))
  ctx.readAccount = ok
  owner(fs, SWAP_AT, 'B')
  clock.set(SWAP_AT + MIN)
  const freed: any = await runLimitPass(ctx)
  results.push(freed)
  assert.equal(freed.agents[0].how, 'login_changed', 'the whole path ran, to a notice')
  const secrets = [tokenOf('A'), tokenOf('B'), tokenOf('A').split(':')[1], tokenOf('B').split(':')[1], 'a@seats.example.test', 'b@seats.example.test', FIXTURE_ORG]
  const watchFile = watchPathOf(r)
  const said = [
    ...logs,
    ...results.map((x) => JSON.stringify(x)),
    ...[...fs.files].filter(([path]) => !path.startsWith(watchFile)).map(([, text]) => text),
  ]
  for (const text of said) for (const secret of secrets) assert.ok(!text.includes(secret), `${secret.slice(0, 12)}... reached: ${text.slice(0, 120)}`)
  assert.ok(fs.readFile(watchFile)!.includes(tokenOf('A')), 'the watch record on this computer is the one place the token lives')
})

test('the same account again (a saved login on the same account, or signed out and back in): no press, the screen is not read', async () => {
  const { r, fs, clock, tmux } = firstLookRig()
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  await runLimitPass(ctx)
  owner(fs, SWAP_AT, 'B')
  owner(fs, SWAP_AT + 2 * MIN, 'A')
  clock.set(SWAP_AT + 5 * MIN)
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'limited')
  assert.deepEqual(tmux.calls, [])
})

test('a token refresh or a touched credential file is no proof: no press, and the file is never even stat-ed', async () => {
  const { r, fs, clock, tmux } = firstLookRig()
  const stat = fs.stat
  fs.stat = (p: string) => {
    if (/\.credentials\.json$/.test(p)) throw new Error(`the credential file was stat-ed: ${p}`)
    return stat(p)
  }
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  await runLimitPass(ctx)
  fs.touch(r.credentials, SWAP_AT) // the CLI renewed its token: same account
  clock.set(SWAP_AT + MIN)
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'limited')
  assert.deepEqual(tmux.calls, [])
})

test('a status read that fails or times out now presses nothing; the reset time then frees the agent with one Enter', async () => {
  for (const why of ['timed_out', 'failed', 'unsupported_version', 'no_account', 'throws']) {
    const { r, fs, clock, tmux } = firstLookRig()
    let broken = false
    const { ctx, logs } = ctxFor(r, fs, clock, tmux.exec)
    const ok = ctx.readAccount
    ctx.readAccount = Object.assign((input: any) => {
      if (!broken) return ok(input)
      if (why === 'throws') throw new Error('spawnSync claude ETIMEDOUT')
      return { ok: false, why }
    }, { before: ok.before }) as any
    await runLimitPass(ctx)
    owner(fs, SWAP_AT, 'B')
    broken = true
    clock.set(SWAP_AT + MIN)
    assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'limited', why)
    assert.deepEqual(tmux.calls, [], `${why}: nothing read, nothing pressed`)
    clock.set(RESETS_AT + 2 * MIN)
    const out: any = await runLimitPass(ctx)
    assert.deepEqual([out.agents[0].how, enters(tmux.calls).length], ['reset_passed', 1], why)
    assert.ok(!logs.join('\n').includes(tokenOf('A')), 'a token never reaches the log')
  }
})

test('a status read that fails at the limit records nothing, so no later account can prove usage back until a read lands', async () => {
  const { r, fs, clock, tmux } = firstLookRig()
  const { ctx, logs } = ctxFor(r, fs, clock, tmux.exec)
  const ok = ctx.readAccount
  ctx.readAccount = (() => ({ ok: false, why: 'timed_out' })) as any
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'limited')
  const { refusals, ...known } = limitWatch(fs, r)
  assert.deepEqual(known, {}, 'nothing recorded on a failed read')
  assert.deepEqual(refusals.map((one: any) => [one.at, one.who, one.person, one.login]), [[new Date(LIMIT_AT).toISOString(), undefined, undefined, undefined]], 'but that Claude refused somebody, and until when')
  assert.match(logs.join('\n'), /could not be read \(timed_out\); only the reset time counts/)
  // The owner switches while reads fail; the next read that lands sees B, not the A from before the
  // limit: the account at the limit is unknown, so no later account is proof of anything.
  owner(fs, LIMIT_AT + 4 * MIN, 'B')
  ctx.readAccount = ok
  clock.set(LIMIT_AT + 5 * MIN)
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'limited')
  assert.equal(limitWatch(fs, r).limitAccount.token, null)
  assert.deepEqual(tmux.calls, [])
  owner(fs, LIMIT_AT + 20 * MIN, 'C')
  clock.set(LIMIT_AT + 21 * MIN)
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'limited', 'only the reset counts for this limit')
  assert.deepEqual(tmux.calls, [])
})

test('the account is read with the config folder the agent launched with (a saved login)', async () => {
  const r = linuxRig()
  const saved = `${r.home}/.bgos-agent/helper-accounts/0b6c1f8e-1111-4aaa-8bbb-000000000001`
  const fs = agentFs(r)
  const launch = `${r.stateDir}/launch.json`
  fs.writeFile(launch, JSON.stringify({ ...JSON.parse(fs.readFile(launch)!), claudeConfigDir: saved }))
  const transcript = `${saved}/projects/${r.cwd.replace(/[^a-zA-Z0-9]/g, '-')}/${SID}.jsonl`
  fs.writeFile(transcript, `${limitRecord()}\n`)
  const clock = fakeClock(LIMIT_AT + 2 * MIN)
  const tmux = fakeTmux(socketOf(r), () => picker())
  const { ctx, accountReads } = ctxFor(r, fs, clock, tmux.exec)
  await runLimitPass(ctx)
  assert.deepEqual(accountReads.map((a) => [a.configDir, a.home]), [[saved, r.home]])
})

// -- Windows: the helper reads the hidden console, and presses only on the screen it was shown ------------

function fakeHelper(screen: (state: { pressed: number; reads: number }) => string) {
  const calls: ExecCall[] = []
  const state = { pressed: 0, reads: 0 }
  const hashOf = (text: string) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
  const exec = async (file: string, args: string[]) => {
    calls.push({ file, args: [...args] })
    if (file !== 'powershell.exe') return { code: 1, stdout: '', stderr: 'unexpected', error: null, timedOut: false }
    const mode = args[args.indexOf('-Mode') + 1]
    const text = screen(state)
    if (mode === 'read') {
      state.reads += 1
      return { code: 0, stdout: `HOAI-SCREEN ${hashOf(text)} ${Buffer.from(text, 'utf8').toString('base64')}\r\n`, stderr: '', error: null, timedOut: false }
    }
    if (mode === 'press') {
      if (args[args.indexOf('-ExpectHash') + 1] !== hashOf(text)) return { code: 7, stdout: '', stderr: '', error: null, timedOut: false }
      state.pressed += 1
      return { code: 0, stdout: '', stderr: '', error: null, timedOut: false }
    }
    return { code: 1, stdout: '', stderr: 'unexpected', error: null, timedOut: false }
  }
  return { exec, calls, state, hashOf }
}

function assertOnlySafeHelper(calls: ExecCall[]) {
  for (const { file, args } of calls) {
    assert.equal(file, 'powershell.exe')
    const head = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\hoai\\bin\\win32-limit-screen.ps1', '-ConsolePid', '4242', '-Mode']
    assert.deepEqual(args.slice(0, head.length), head)
    const rest = args.slice(head.length)
    if (rest[0] === 'read') assert.deepEqual(rest, ['read'])
    else {
      assert.equal(rest[0], 'press')
      assert.equal(rest[1], '-ExpectHash')
      assert.match(rest[2]!, /^[0-9a-f]{64}$/, 'the only other argument is a hash, never text or a key')
      assert.equal(rest.length, 3)
    }
  }
}

test('Windows: the helper reads the agent console, and presses ONE Enter only for the screen hash it was shown', async () => {
  const r = winRig()
  const fs = agentFs(r)
  writeTranscript(fs, r, [limitRecord()])
  switchAccount(fs, r, SWAP_AT)
  const clock = fakeClock(SWAP_AT + MIN)
  const helper = fakeHelper((s) => (s.pressed ? IDLE : picker()))
  clock.onSleep((nowMs) => {
    if (helper.state.pressed === 1 && !fs.readFile(r.transcript)!.includes('Catching up')) appendTranscript(fs, r, assistantTurn(nowMs))
  })
  const { ctx } = ctxFor(r, fs, clock, helper.exec)
  const out = await runLimitPass(ctx)
  assertOnlySafeHelper(helper.calls)
  const presses = helper.calls.filter((c) => c.args.includes('press'))
  assert.equal(presses.length, 1)
  assert.equal(presses[0]!.args.at(-1), helper.hashOf(picker()), 'the hash of the screen the pass approved')
  assert.equal(out.agents[0].outcome, 'freed')
})

test('Windows: a dead launcher (no console to attach to) is never pressed; the owner gets the one tap fix', async () => {
  const r = winRig()
  const fs = agentFs(r)
  writeTranscript(fs, r, [limitRecord()])
  switchAccount(fs, r, SWAP_AT)
  const clock = fakeClock(SWAP_AT + MIN)
  const helper = fakeHelper(() => picker())
  const { ctx } = ctxFor(r, fs, clock, helper.exec, { pidAlive: () => false })
  const out = await runLimitPass(ctx)
  assert.deepEqual(helper.calls, [])
  assert.deepEqual([out.agents[0].outcome, noticeOf(fs, r)?.why], ['cannot_press', 'no_console'])
})

test('Windows: the console pid must still be the hoai launcher (row.launcherLive); a pid another program took is never read or pressed', async () => {
  for (const [label, command, presses] of [
    ['another program took the pid', 'C:\\Windows\\System32\\notepad.exe', 0],
    ['the pid is still the hoai launcher', HOAI_LAUNCHER, 1],
  ] as const) {
    const r = winRig()
    const fs = agentFs(r)
    writeTranscript(fs, r, [limitRecord()])
    switchAccount(fs, r, SWAP_AT)
    const clock = fakeClock(SWAP_AT + MIN)
    // The fake helper only records the read and the press it would get.
    const helper = fakeHelper((s) => (s.pressed ? IDLE : picker()))
    const { ctx } = ctxFor(r, fs, clock, helper.exec, { execSync: processTable(command) })
    const out = await runLimitPass(ctx)
    assertOnlySafeHelper(helper.calls)
    assert.equal(helper.calls.filter((c) => c.args.includes('press')).length, presses, label)
    if (presses === 0) {
      assert.deepEqual(helper.calls, [], `${label}: its console is not even read`)
      assert.deepEqual([out.agents[0].outcome, noticeOf(fs, r)?.why], ['cannot_press', 'no_console'], label)
    }
  }
})

test('Windows: the launcher is proven from the process table read NOW; a table that proves nothing is never read or pressed', async () => {
  let queries = 0
  const cases: Array<[string, (fs: MemoryFs, r: Rig) => void, (file: string, args: string[]) => { code: number; stdout: string }]> = [
    // listAgents' launcherLive passes an unreadable table on "pid alive"; the key path must not.
    ['the process table cannot be read', () => {}, () => ({ code: 1, stdout: '' })],
    // listAgents refuses this one too, so it guards the pair; "the table changed after the agents were listed" is the one only the fresh read catches.
    ['a hoai launcher that started after the record was stamped (the pid went to another agent)', () => {}, processTable(HOAI_LAUNCHER, LIMIT_AT - HOUR)],
    ['a record with no start stamp to prove the pid against', (fs, r) => fs.writeFile(`${r.stateDir}\\supervisor.json`, supervisorFileBody(4242, 'x')), processTable(HOAI_LAUNCHER)],
    // The row was listed when 4242 was the launcher; by the time of the press another program has it.
    ['the table changed after the agents were listed', () => {}, (file, args) => {
      if (!isProcessQuery(file, args)) return { code: 1, stdout: '' }
      queries += 1
      return processTable(queries === 1 ? HOAI_LAUNCHER : 'C:\\Windows\\System32\\notepad.exe')(file, args)
    }],
  ]
  for (const [label, arrange, execSync] of cases) {
    queries = 0
    const r = winRig()
    const fs = agentFs(r)
    arrange(fs, r)
    writeTranscript(fs, r, [limitRecord()])
    switchAccount(fs, r, SWAP_AT)
    const clock = fakeClock(SWAP_AT + MIN)
    // The fake helper only records the read and the press it would get.
    const helper = fakeHelper(() => picker())
    const { ctx } = ctxFor(r, fs, clock, helper.exec, { execSync })
    const out = await runLimitPass(ctx)
    assert.deepEqual(helper.calls, [], `${label}: its console is not even read`)
    assert.deepEqual([out.agents[0].outcome, noticeOf(fs, r)?.why], ['cannot_press', 'no_console'], label)
  }
})

test('Windows: while the hour gate holds the key, the launcher is not proven again (only the listing reads the process table)', async () => {
  const r = winRig()
  const fs = agentFs(r)
  writeTranscript(fs, r, [limitRecord()])
  switchAccount(fs, r, SWAP_AT)
  const clock = fakeClock(SWAP_AT + MIN)
  const helper = fakeHelper(() => picker()) // the Enter "does not take": the picker stays
  let queries = 0
  const table = processTable(HOAI_LAUNCHER)
  const execSync = (file: string, args: string[]) => {
    if (isProcessQuery(file, args)) queries += 1
    return table(file, args)
  }
  const { ctx } = ctxFor(r, fs, clock, helper.exec, { execSync })
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'not_taken')
  queries = 0
  clock.set(SWAP_AT + 11 * MIN)
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'waiting')
  assert.equal(queries, 1, 'only the listing reads the table; the key path proof waits for the hour')
})

test('Windows: a checkup inside the hour still proves the console, so the owner is told Restart now, not "held"', async () => {
  const r = winRig()
  const fs = agentFs(r)
  writeTranscript(fs, r, [limitRecord()])
  switchAccount(fs, r, SWAP_AT)
  const clock = fakeClock(SWAP_AT + MIN)
  const helper = fakeHelper(() => picker()) // the Enter "does not take": the picker stays
  let table = processTable(HOAI_LAUNCHER)
  const execSync = (file: string, args: string[]) => table(file, args)
  const { ctx } = ctxFor(r, fs, clock, helper.exec, { execSync })
  await runLimitPass(ctx)
  assert.equal(helper.state.pressed, 1)
  // Twenty minutes later another program has pid 4242, and the owner asks for a checkup.
  table = processTable('C:\\Windows\\System32\\notepad.exe')
  clock.set(SWAP_AT + 21 * MIN)
  const rows = listAgents({ home: r.home, env: ctx.env, platform: r.platform, fs, pidAlive: ctx.pidAlive, execSync, now: clock.now(), uid: 501 })
  const row = rows.find((one: any) => one.assistantId === '912')
  const seen: any = limitFreeObservation(row, ctx)
  assert.equal(seen.usageBack, true)
  assert.deepEqual(seen.keyPath, { ok: false, reason: 'no_console' }, 'not "a key path, held for the hour"')
  assert.equal(helper.state.pressed, 1)
})

test('Windows: the hour ending between the look and the press never lets an unproven console be read', async () => {
  let readAfterProof = 0
  let held = 0
  for (let k = 1; k <= 40; k++) {
    const r = winRig()
    const fs = agentFs(r)
    writeTranscript(fs, r, [limitRecord()])
    switchAccount(fs, r, SWAP_AT)
    const t0 = SWAP_AT + MIN
    // A clock that moves 1 ms on every look once racing: the hour runs out somewhere inside the pass.
    let base = t0
    let racing = false
    let ticks = 0
    const clock = {
      now: () => (racing ? base + ticks++ : base),
      sleep: async (ms: number) => {
        base += ms
      },
    }
    const helper = fakeHelper(() => picker()) // the Enter "does not take": the picker stays
    let queries = 0
    const table = processTable(HOAI_LAUNCHER)
    const execSync = (file: string, args: string[]) => {
      if (isProcessQuery(file, args)) queries += 1
      return table(file, args)
    }
    const { ctx } = ctxFor(r, fs, clock as any, helper.exec, { execSync })
    await runLimitPass(ctx)
    assert.equal(helper.state.pressed, 1, `k=${k}: the first press`)
    base = t0 + HOUR - k
    racing = true
    queries = 0
    const callsBefore = helper.calls.length
    await runLimitPass(ctx)
    const read = helper.calls.length > callsBefore
    assert.ok(!read || queries >= 2, `k=${k}: the console was read in a pass that did not prove it (${queries} table reads)`)
    if (read) readAfterProof += 1
    else held += 1
  }
  // The boundary was crossed inside the loop: some passes looked after the hour, some before it.
  assert.ok(readAfterProof > 0 && held > 0, `read after proof ${readAfterProof}, held ${held}`)
})

test("Windows: a record the agent's daemon declares (its pid is the daemon, not the launcher console) is never read or pressed", async () => {
  const r = winRig()
  const fs = agentFs(r)
  fs.writeFile(
    `${r.stateDir}\\supervisor.json`,
    JSON.stringify({ pid: 4242, capabilities: ['relaunch'], startedAt: new Date(LIMIT_AT - 6 * HOUR).toISOString(), supervisor: { kind: 'launcher' } }),
  )
  writeTranscript(fs, r, [limitRecord()])
  switchAccount(fs, r, SWAP_AT)
  const clock = fakeClock(SWAP_AT + MIN)
  const helper = fakeHelper(() => picker())
  const { ctx } = ctxFor(r, fs, clock, helper.exec)
  const out = await runLimitPass(ctx)
  assert.deepEqual(helper.calls, [], 'the daemon console is not the agent console')
  assert.deepEqual([out.agents[0].outcome, noticeOf(fs, r)?.why], ['cannot_press', 'no_console'])
})

test('Windows: a helper answer that does not hash to its own text is unreadable, never pressed', async () => {
  const r = winRig()
  const fs = agentFs(r)
  writeTranscript(fs, r, [limitRecord()])
  switchAccount(fs, r, SWAP_AT)
  const clock = fakeClock(SWAP_AT + MIN)
  const calls: ExecCall[] = []
  const exec = async (file: string, args: string[]) => {
    calls.push({ file, args })
    return { code: 0, stdout: `HOAI-SCREEN ${'0'.repeat(64)} ${Buffer.from(picker(), 'utf8').toString('base64')}\r\n`, stderr: '', error: null, timedOut: false }
  }
  const { ctx } = ctxFor(r, fs, clock, exec)
  const out = await runLimitPass(ctx)
  assert.equal(calls.filter((c) => c.args.includes('press')).length, 0)
  assert.deepEqual([out.agents[0].outcome, noticeOf(fs, r)?.why], ['cannot_press', 'screen_unreadable'])
})

// -- the module's own guarantees ------------------------------------------------------------------------

test('structure: the only key the watcher modules can send is one Enter; no path types text', () => {
  for (const path of ['../lib/watcher-limit.mjs', '../lib/limit-keys.mjs']) {
    const source = readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8')
    assert.doesNotMatch(source, /send-keys'[^\n]*'-l'|'-l',/, `${path}: no literal typing`)
    assert.doesNotMatch(source, /\/login/, `${path}: never /login`)
    assert.doesNotMatch(source, /'Escape'|'C-[a-z]'|'BSpace'/, `${path}: no other key`)
  }
  const helper = readFileSync(fileURLToPath(new URL('../bin/win32-limit-screen.ps1', import.meta.url)), 'utf8')
  assert.equal((helper.match(/WriteConsoleInputW\(/g) ?? []).length, 2, 'one declaration and one call of the key writer')
  assert.match(helper, /VirtualKeyCode = 0x0D/)
  assert.doesNotMatch(helper, /SendKeys|keybd_event|SendInput/)
})

test('the watcher bundle carries the limit pass, its pure rules, the key module and the Windows helper', async () => {
  const { WATCHER_BUNDLE_FILES } = await import('../lib/watcher-bundle.mjs')
  for (const rel of ['lib/watcher-limit.mjs', 'lib/limit-refusals.mjs', 'lib/limit-screen.mjs', 'lib/claude-account-id.mjs', 'lib/limit-keys.mjs', 'bin/win32-limit-screen.ps1']) {
    assert.ok(WATCHER_BUNDLE_FILES.includes(rel), rel)
  }
})

test('house style: no em or en dashes in the new modules, the helper or this test', () => {
  for (const path of ['../lib/watcher-limit.mjs', '../lib/limit-refusals.mjs', '../lib/limit-keys.mjs', '../lib/claude-account-id.mjs', '../bin/win32-limit-screen.ps1', './watcher-limit.test.ts', './claude-account-id.test.ts']) {
    const source = readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8')
    assert.doesNotMatch(source, new RegExp('[\\u2013\\u2014]'), path)
  }
})

test('R2-L1 a read from before the limit is never the account AT the limit, and never presses', async () => {
  const { r, fs, clock, tmux } = firstLookRig()
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  // The folder is on seat A until 10 s before the limit, then on seat B, the seat that hits the limit.
  owner(fs, LIMIT_AT - 10_000, 'B')
  const reader = createStatusReader({ now: clock.now, read: async () => ({ read: true, signedIn: true, account: tokenOf(accountAt(fs, clock.now())) }) })
  ;(ctx as any).readAccount = peekAccount(reader)
  // The heartbeat's snapshot read this folder 20 s before the limit: seat A.
  clock.set(LIMIT_AT - 20_000)
  await reader.read(statusInput({ env: ctx.env, home: ctx.home, configDir: null, platform: ctx.platform }))
  clock.set(LIMIT_AT + 20_000)
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'limited')
  assert.equal(limitWatch(fs, r)?.limitAccount ?? null, null, 'a read from before the limit records nothing')
  clock.set(LIMIT_AT + 61_000)
  await runLimitPass(ctx)
  await new Promise((done) => setImmediate(done))
  clock.set(LIMIT_AT + 62_000)
  const out: any = await runLimitPass(ctx)
  assert.deepEqual(enters(tmux.calls), [], 'the account never changed since the limit: no key')
})

test('B1: a read with no time on it, or from before the limit, is never the account now either: no key', async () => {
  const { r, fs, clock, tmux } = firstLookRig()
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'limited')
  assert.equal(limitWatch(fs, r).limitAccount.token, tokenOf('A'))
  owner(fs, LIMIT_AT + MIN, 'B')
  for (const readAt of [undefined, LIMIT_AT - 1]) {
    ;(ctx as any).readAccount = () => ({ ok: true, token: tokenOf('B'), ...(readAt === undefined ? {} : { readAt }) })
    await runLimitPass(ctx)
    assert.deepEqual(enters(tmux.calls), [], String(readAt))
  }
})

test('n3: the watch record that holds the account token is written for this user only (0600)', async () => {
  const { r, fs, clock, tmux } = firstLookRig()
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  const modes: Array<number | undefined> = []
  const write = fs.writeFile.bind(fs)
  fs.writeFile = (path: string, text: string, opts?: { mode?: number }) => {
    if (path.includes(LIMIT_WATCH_FILE_NAME)) modes.push(opts?.mode)
    return write(path, text, opts)
  }
  await runLimitPass(ctx)
  assert.ok(modes.length > 0)
  assert.ok(modes.every((m) => m === 0o600), String(modes))
})

test('M2 (r4): a limit recorded as unknown stays unknown: the login going back and away again inside the window presses nothing', async () => {
  const { r, fs, clock, tmux } = firstLookRig()
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  owner(fs, LIMIT_AT + 5_000, 'B') // seat B five seconds after the limit on seat A: the reads differ
  clock.set(LIMIT_AT + 20_000)
  assert.equal((await runLimitPass(ctx)).agents[0].outcome, 'limited')
  const unknown = { limitAt: new Date(LIMIT_AT).toISOString(), token: null }
  assert.deepEqual(limitWatch(fs, r)?.limitAccount, unknown)
  owner(fs, LIMIT_AT + MIN, 'A') // back to seat A, now the same as the read from before the limit
  clock.set(LIMIT_AT + 2 * MIN)
  await runLimitPass(ctx)
  assert.deepEqual(limitWatch(fs, r)?.limitAccount, unknown, 'never read again into a known account')
  owner(fs, LIMIT_AT + 3 * MIN, 'B') // and away again
  clock.set(LIMIT_AT + 4 * MIN)
  await runLimitPass(ctx)
  assert.deepEqual(enters(tmux.calls), [], 'only the reset counts for this limit')
})


// -- the round 4 review's limit watch attacks (R4X), kept as tests -------------------------------------------

for (const [name, gap] of [['60.001 s apart, as the watcher loop spaces its looks', 60_001], ['59 s apart (control)', 59_000]] as const) {
  test(`R4X-L1 the limit watch records the account at a limit from its own reads, looks ${name}`, async () => {
    const { r, fs, clock, tmux } = firstLookRig()
    const { ctx } = ctxFor(r, fs, clock, tmux.exec)
    let cli = 0
    const reader = createStatusReader({ now: clock.now, read: async () => (cli++, { read: true, signedIn: true, account: tokenOf(accountAt(fs, clock.now())) }) })
    const readAccount: any = peekAccount(reader)
    ;(ctx as any).readAccount = readAccount
    // The read the limit watch kept of this folder while it had no limit (keepFresh), 2 min before the limit.
    clock.set(LIMIT_AT - 2 * MIN)
    readAccount.keepFresh({ env: ctx.env, home: ctx.home, configDir: null, platform: ctx.platform })
    await new Promise((d) => setImmediate(d))
    let at = LIMIT_AT + 20_000
    let looks = 0
    while (at - LIMIT_AT <= 5 * MIN && !limitWatch(fs, r)?.limitAccount) {
      clock.set(at)
      await runLimitPass(ctx)
      looks++
      await new Promise((d) => setImmediate(d)) // the CLI answers long before the next look
      at += gap
    }
    console.log(`PROBE gap ${gap}: looks ${looks}, CLI reads ${cli}, recorded ${limitWatch(fs, r)?.limitAccount ? 'yes' : 'no'}`)
    assert.equal(limitWatch(fs, r)?.limitAccount?.token, tokenOf('A'), 'seat A was signed in before and after the limit, and the watcher read it inside the window')
  })
}

// The later half: the account NOW (watcher-limit.mjs:334, readAccountSince) is read through the same peek.
for (const [name, gap] of [['60.001 s apart', 60_001], ['59 s apart (control)', 59_000]] as const) {
  test(`R4X-L1b after the account at the limit is known, a login change frees the agent, looks ${name}`, async () => {
    const { r, fs, clock, tmux } = firstLookRig()
    const { ctx } = ctxFor(r, fs, clock, tmux.exec)
    let cli = 0
    const reader = createStatusReader({ now: clock.now, read: async () => (cli++, { read: true, signedIn: true, account: tokenOf(accountAt(fs, clock.now())) }) })
    const readAccount: any = peekAccount(reader)
    ;(ctx as any).readAccount = readAccount
    clock.set(LIMIT_AT - 2 * MIN)
    readAccount.keepFresh({ env: ctx.env, home: ctx.home, configDir: null, platform: ctx.platform })
    await new Promise((d) => setImmediate(d))
    // Two looks 59 s apart record seat A as the account at the limit (the R4X-L1 control path).
    let at = LIMIT_AT + 20_000
    for (let i = 0; i < 3 && !limitWatch(fs, r)?.limitAccount; i++) {
      clock.set(at)
      await runLimitPass(ctx)
      await new Promise((d) => setImmediate(d))
      at += 59_000
    }
    const recorded = limitWatch(fs, r)?.limitAccount?.token === tokenOf('A')
    owner(fs, at, 'B') // the owner signs the agent's folder in to seat B
    let looks = 0
    let freed = false
    at += 1000
    while (looks < 6 && !freed) {
      clock.set(at)
      const out: any = await runLimitPass(ctx)
      looks++
      freed = out.agents[0].outcome === 'freed'
      await new Promise((d) => setImmediate(d))
      at += gap
    }
    console.log(`PROBE L1b gap ${gap}: recorded A ${recorded}, looks ${looks}, CLI reads ${cli}, freed ${freed}, enters ${enters(tmux.calls).length}`)
    assert.ok(recorded, 'setup: seat A recorded at the limit')
    assert.ok(freed, 'seat B is another account: usage is back on this login')
  })
}

test('R4X-B1 keeping the reads of 10 agents on 10 folders never has more than two CLI status reads out at once', async () => {
  let inFlight = 0
  let peak = 0
  let starts = 0
  const reader = createStatusReader({
    now: () => 1_000_000,
    read: () => {
      starts++
      inFlight++
      peak = Math.max(peak, inFlight)
      return new Promise((done) => setTimeout(() => (inFlight--, done({ read: true, signedIn: true, account: null })), 5))
    },
  })
  const readAccount: any = peekAccount(reader)
  // runLimitPass walks the agents in order and keepAccountRead never waits (lib/watcher-limit.mjs:613-615, 450).
  for (let i = 0; i < 10; i++) readAccount.keepFresh({ env: {}, home: '/home/user', configDir: `/home/user/agents/a${i}/.claude`, platform: 'linux' })
  await new Promise((d) => setTimeout(d, 30))
  console.log(`PROBE ten folders: reads started ${starts}, at once ${peak}`)
  assert.ok(peak <= 2, `no more status reads at once than the snapshot's batch of two; saw ${peak}`)
})

test('R5-W1 the limit watch: a read that began before the limit and answered after it is not the read from before it', async () => {
  const { r, fs, clock, tmux } = firstLookRig()
  const { ctx } = ctxFor(r, fs, clock, tmux.exec)
  let release: ((v: any) => void) | null = null
  const reader = createStatusReader({
    now: clock.now,
    read: async () => {
      const answer = { read: true, signedIn: true, account: tokenOf(accountAt(fs, clock.now())) }
      if (!release) return answer
      const held = await new Promise<any>((done) => (release = done))
      return held
    },
  })
  const readAccount: any = peekAccount(reader)
  ;(ctx as any).readAccount = readAccount
  const input = statusInput({ env: ctx.env, home: ctx.home, configDir: null, platform: ctx.platform })
  // Another path (the switcher's heartbeat) read this folder 2 min before the limit: seat A.
  clock.set(LIMIT_AT - 2 * MIN)
  await reader.read(input)
  // Its next read starts 1 s before the limit; the owner signs the folder in to seat B 1 s after it, and
  // that read answers B, 2 s after the limit.
  release = (() => {}) as any
  clock.set(LIMIT_AT - 1000)
  const late = reader.read(input)
  await new Promise((d) => setImmediate(d))
  owner(fs, LIMIT_AT + 1000, 'B')
  clock.set(LIMIT_AT + 2000)
  const hand = release as any
  release = null
  hand({ read: true, signedIn: true, account: tokenOf('B') })
  await late
  for (let at = LIMIT_AT + 20_000; at <= LIMIT_AT + 4 * MIN; at += 75_000) {
    clock.set(at)
    await runLimitPass(ctx)
    await new Promise((d) => setImmediate(d))
  }
  assert.equal(limitWatch(fs, r)?.limitAccount?.token, null, 'before the limit seat A, after it seat B: the account at it is not known')
})

/** The limit watch on the real reader and its log, over the fake account clock; `input` is the agent's folder. */
function realReaderCtx(r: Rig, fs: MemoryFs, clock: ReturnType<typeof fakeClock>, exec: any) {
  const { ctx } = ctxFor(r, fs, clock, exec)
  const reader = createStatusReader({ now: clock.now, read: async () => ({ read: true, signedIn: true, account: tokenOf(accountAt(fs, clock.now())) }) })
  ;(ctx as any).readAccount = peekAccount(reader)
  const input = statusInput({ env: ctx.env, home: ctx.home, configDir: null, platform: ctx.platform })
  return { ctx, reader, input }
}

test('R5-F2 the limit watch takes the FIRST read since the limit, not the newest: a login change after it frees the agent', async () => {
  const { r, fs, clock, tmux } = firstLookRig()
  const { ctx, reader, input } = realReaderCtx(r, fs, clock, tmux.exec)
  clock.set(LIMIT_AT - 2 * MIN)
  await reader.read(input) // the switcher's heartbeat, before the limit: seat A
  clock.set(LIMIT_AT + 10_000)
  await reader.read(input) // and 10 s after it: still seat A
  owner(fs, LIMIT_AT + MIN, 'B') // the owner signs this folder in to seat B to free the agent
  clock.set(LIMIT_AT + 70_000)
  await reader.read(input)
  clock.set(LIMIT_AT + 75_000)
  const out: any = await runLimitPass(ctx) // the limit watch's first look comes after both
  assert.equal(limitWatch(fs, r)?.limitAccount?.token, tokenOf('A'), 'seat A before the limit and on the first read after it')
  assert.deepEqual([out.agents[0].outcome, out.agents[0].how, enters(tmux.calls).length], ['freed', 'login_changed', 1])
})

test('R5-S1 a read begun inside the five minute window is still collected by a look after it', async () => {
  const { r, fs, clock, tmux } = firstLookRig()
  const { ctx, reader, input } = realReaderCtx(r, fs, clock, tmux.exec)
  clock.set(LIMIT_AT - 2 * MIN)
  await reader.read(input)
  clock.set(LIMIT_AT + 4 * MIN + 50_000)
  await reader.read(input) // the first read since the limit, 10 s before its window closes
  clock.set(LIMIT_AT + 6 * MIN + 5_000) // the next look, 75 s on
  await runLimitPass(ctx)
  assert.equal(limitWatch(fs, r)?.limitAccount?.token, tokenOf('A'))
})

for (const platform of ['win32', 'linux']) {
  for (const insert of ['This session', 'Copy this', 'pending']) {
    test('round 4 ' + platform + ' limit recovery pauses for ' + insert, async () => {
      const r = platform === 'win32' ? winRig() : linuxRig()
      const fs = agentFs(r)
      writeTranscript(fs, r, [limitRecord()])
      switchAccount(fs, r, SWAP_AT)
      const clock = fakeClock(SWAP_AT + MIN)
      if (insert === 'pending') fs.writeFile(r.stateDir + (platform === 'win32' ? '\\' : '/') + 'account-stop.json', '{}')
      const screen = () => insert === 'pending' ? picker() : picker().replace(/│ +│/, '│ ' + insert + ' │')
      const helper = platform === 'win32' ? fakeHelper(screen) : fakeTmux(socketOf(r), screen)
      const { ctx } = ctxFor(r, fs, clock, helper.exec)
      await runLimitPass(ctx)
      assert.deepEqual(enters(helper.calls), [])
    })
  }
}

for (const platform of ['win32', 'linux']) {
  test('rvplug533 4: ' + platform + ' an account stop of a claude that ended does not hold the limit watch back; one of a living claude does', async () => {
    for (const alive of [false, true]) {
      const r = platform === 'win32' ? winRig() : linuxRig()
      const fs = agentFs(r)
      writeTranscript(fs, r, [limitRecord()])
      switchAccount(fs, r, SWAP_AT)
      const clock = fakeClock(SWAP_AT + MIN)
      const stop = r.stateDir + (platform === 'win32' ? '\\' : '/') + 'account-stop.json'
      fs.writeFile(stop, JSON.stringify({ schemaVersion: 1, key: 'd'.repeat(32), claudePid: 6001, login: null, source: null, actionable: false, sessionId: null, sessionGeneration: null, frame: null, validFrom: 0 }))
      const helper = platform === 'win32' ? fakeHelper(() => picker()) : fakeTmux(socketOf(r), () => picker())
      const { ctx } = ctxFor(r, fs, clock, helper.exec)
      const pidAlive = ctx.pidAlive
      await runLimitPass({ ...ctx, pidAlive: (pid: number) => pid === 6001 ? alive : pidAlive(pid) })
      assert.equal(enters(helper.calls).length, alive ? 0 : 1, `alive: ${alive}`)
      assert.equal(fs.exists(stop), alive)
    }
  })
}

test('round 4 limit recovery rechecks a pending account choice as late as the key writer', async () => {
  for (const platform of ['linux', 'win32']) {
    const r = platform === 'win32' ? winRig() : linuxRig()
    const fs = agentFs(r)
    writeTranscript(fs, r, [limitRecord()])
    switchAccount(fs, r, SWAP_AT)
    const clock = fakeClock(SWAP_AT + MIN)
    const stop = r.stateDir + (platform === 'win32' ? '\\' : '/') + 'account-stop.json'
    const helper = platform === 'win32' ? fakeHelper(() => picker()) : fakeTmux(socketOf(r), () => picker())
    let captures = 0
    let checked = false
    const { ctx } = ctxFor(r, fs, clock, async (file: string, args: string[], opts: any) => {
      if (args.includes('capture-pane') && ++captures === 2) {
        fs.writeFile(stop, '{}')
        checked = true
      }
      if (args.includes('press')) {
        assert.equal(opts.env.HOAI_ACCOUNT_STOP_PATH, stop)
        checked = true
        return { code: 7, stdout: '' }
      }
      return helper.exec(file, args)
    })
    await runLimitPass(ctx)
    assert.equal(checked, true)
    assert.deepEqual(enters(helper.calls), [])
  }
  const ps = readFileSync(new URL('../bin/win32-limit-screen.ps1', import.meta.url), 'utf8')
  assert.match(ps, /if \(\$hash -cne \$ExpectHash\)[^]*Test-Path -LiteralPath \$env:HOAI_ACCOUNT_STOP_PATH[^]*exit 7[^]*::PressEnter\(\)/)
})

test('round 18: the key on tmux is one command that looks for the whole approved dialog, each row where it was, with the cursor where it was, and whatever would mean more there stands as any one character', () => {
  const socket = 'hoai-912-home-0a1b2c3d'
  const screen = (...rows: string[]) => ["  ⎿  You've hit your weekly limit", '────', 'What do you want to do?', '', ...rows, '', 'Enter to confirm · Esc to cancel'].join('\n')
  const command = (patterns: string[], rows: string) => ['-L', socket, 'if-shell', '-F', '-t', `=${socket}:`, `#{==:#{cursor_x} #{cursor_y} ${patterns.map((one) => `#{C:${one}}`).join(' ')},0 12 ${rows}}`, `send-keys -t =${socket}: Enter ; display-message -p sent`, 'display-message -p kept']
  const [limit, title, footer] = ["  ⎿  You've hit your weekly limit", 'What do you want to do?', 'Enter to confirm · Esc to cancel']
  for (const [shown, patterns, rows] of [
    [screen('  ❯ 1. Stop and wait for limit to reset  ', '    2. Upgrade'), [limit, title, '  ❯ 1. Stop and wait for limit to reset', '    2. Upgrade', footer, '❯ 2. Upgrade', '❯ [!1]. ', '❯ 1. [!S]'], '1 3 5 6 8 0 0 0'],
    // Another order, the other pointer, and a pointer of the chat above that is there now.
    [`> 1. buy milk\n${screen('  1. Add funds: #{x}, [*]; \\ ?', '> 2. Stop and wait for limit to reset')}`, [limit, title, '  1. Add funds? ??x?? ???? ? ?', '> 2. Stop and wait for limit to reset', footer, '> 1. Add funds? ??x?? ???? ? ?', '> [!2]. ', '> 2. [!S]'], '2 4 6 7 9 0 1 0'],
  ] as const) assert.deepEqual(tmuxEnterArgs(socket, approvedMarks(shown)!, '0 12'), command([...patterns], rows), shown)
  // Not the screen to press, or its approved row is there twice: nothing to look for, so no key.
  assert.deepEqual([safeRowOf('a\n  > 2. Stop and wait for limit to reset  '), safeRowOf('> 2. Stop and wait for limit to reset\n> 2. Stop and wait for limit to reset')], ['> 2. Stop and wait for limit to reset', null])
  const stop = '  ❯ 1. Stop and wait for limit to reset'
  for (const shown of ['', stop, screen('  1. Stop and wait for limit to reset', '❯ 2. Upgrade your plan'), screen('  1. Stop and wait for limit to reset'), `${stop}\n${screen(stop, '    2. Upgrade')}`, `Quoted: ${stop}\n${screen(stop, '    2. Upgrade')}`]) assert.equal(approvedMarks(shown), null, shown)
})

test('round 18: right before the key, by itself: a screen that shows the approved row twice gets none, nor does a tmux that cannot say where the cursor is, and one that ends with an error is never taken for a key that went out', async () => {
  const screen = limitScreen('week-picker-far')
  const row = screen.split('\n').find((line) => line.includes('Stop and wait'))!
  const keyPath = { ok: true, kind: 'tmux', tmux: '/usr/bin/tmux', sockets: ['hoai-912'] }
  const press = async (shown: string, answer: { code: number; stdout: string }, cursor = { code: 0, stdout: '0 14\n' }) => {
    const verbs: string[] = []
    const exec = async (_file: string, args: string[]) => {
      verbs.push(args[2]!)
      return args[2] === 'capture-pane' ? { code: 0, stdout: shown } : args[2] === 'display-message' ? cursor : answer
    }
    return { ...(await pressEnterOnce(keyPath, { text: shown, hash: '', socket: 'hoai-912' }, { exec })), verbs }
  }
  const sent = { code: 0, stdout: 'sent\n' }
  assert.deepEqual(await press(screen, sent), { sent: true, why: 'sent', verbs: ['display-message', 'capture-pane', 'if-shell'] })
  assert.deepEqual(await press(`${row}\n${screen}`, sent), { sent: false, why: 'screen_changed', verbs: [] }, 'shown twice')
  for (const answer of [{ code: 1, stdout: 'sent\n' }, { code: 0, stdout: '' }, { code: 1, stdout: '' }]) assert.deepEqual(await press(screen, answer), { sent: false, why: 'inject_failed', verbs: ['display-message', 'capture-pane', 'if-shell'] }, JSON.stringify(answer))
  assert.deepEqual((await press(screen, { code: 0, stdout: 'kept\n' })).why, 'screen_changed')
  for (const cursor of [{ code: 1, stdout: '0 14\n' }, { code: 0, stdout: '' }, { code: 0, stdout: '#{cursor_x} #{cursor_y}\n' }]) assert.deepEqual(await press(screen, sent, cursor), { sent: false, why: 'screen_unreadable', verbs: ['display-message'] }, JSON.stringify(cursor))
})
