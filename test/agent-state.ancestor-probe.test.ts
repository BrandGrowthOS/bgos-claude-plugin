/**
 * The claude ancestor probe on a busy Windows PC (HOAI board row 7046de2a,
 * mission 154 goal 10).
 *
 * The daemon finds its own claude once (lib/agent-state.ts), and the signed
 * browser context carries that pid (lib/private-turn.mjs publishPrivateContext:
 * live only with a claudePid); the managed browser shim refuses every call
 * while the context is not live (bin/hoai-browser-mcp.mjs readManagedContext,
 * acting_context_unavailable). On windows-pc-b under normal worker load the probe
 * took 4.0 to 6.3 s against defaultExecSync's 5 s cap (one Get-CimInstance per
 * parent link, nine links up to wininit), a timed out probe read as "no claude",
 * and the miss was held for 10 minutes: every browser call refused for 10
 * minutes. Here the probe is one CIM query, a probe that could not be read is
 * retried within 30 s, and a probe that read the chain and found no claude is
 * still held, and still refused.
 *
 * Every exec here is faked: no test lists real processes.
 *
 * Run: npx tsx --test test/agent-state.ancestor-probe.test.ts
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import * as agentState from '../lib/agent-state.ts'
import { publishPrivateContext } from '../lib/private-turn.mjs'

const T0 = 1_700_000_000_000
const ABSENT_HOLD_MS = 10 * 60_000
const UNREADABLE_RETRY_MS = 30_000

type WinRow = { ProcessId: number; ParentProcessId: number; Name: string; CreationDate: number | null; CommandLine: string | null }
const row = (pid: number, ppid: number, name: string, command: string | null = null): WinRow => ({
  ProcessId: pid,
  ParentProcessId: ppid,
  Name: name,
  CreationDate: T0 - (100_000 - pid),
  CommandLine: command,
})
// The chain measured on windows-pc-b: the daemon (bun), the launcher (node), the
// native claude, then everything above it up to wininit.
const DAEMON = row(29760, 29736, 'bun.exe', 'C:\\Users\\k\\.bun\\bin\\bun.exe C:/Users/k/.claude/plugins/cache/hoai/hoai/0.69.2/server.ts')
const LAUNCH = row(29736, 29700, 'node.exe', 'node C:/Users/k/.claude/plugins/cache/hoai/hoai/0.69.2/bin/bgos-launch.mjs C:/Users/k/.claude/plugins/cache/hoai/hoai/0.69.2/server.ts')
const CLAUDE = row(29700, 29600, 'claude.exe', '"C:\\Users\\k\\.local\\bin\\claude.exe" --dangerously-load-development-channels server:bgos')
const ABOVE = [row(29600, 29500, 'wsl.exe'), row(29500, 29400, 'wsl.exe'), row(29400, 29300, 'powershell.exe'), row(29300, 29200, 'svchost.exe'), row(29200, 29100, 'services.exe'), row(29100, 29000, 'wininit.exe')]
const CHAIN = [DAEMON, LAUNCH, CLAUDE, ...ABOVE]

// What defaultExecSync (lib/service-supervision.mjs) returns when execFileSync
// kills a child at its timeout: status null reads as code 1, and stdout is
// whatever the child had written, which is nothing until ConvertTo-Json runs.
const TIMED_OUT = { code: 1, stdout: '' }
const EXEC_CAP_MS = 5000
const timedOut = () => TIMED_OUT
const good = () => ({ code: 0, stdout: JSON.stringify(CHAIN) })
const noClaude = () => ({ code: 0, stdout: JSON.stringify([DAEMON, LAUNCH, { ...CLAUDE, Name: 'cmd.exe', CommandLine: 'cmd.exe /c x' }, ...ABOVE]) })

/**
 * A faked powershell.exe with this PC's cost shape, measured 10 times each:
 * starting powershell.exe ~270 ms, each Get-CimInstance Win32_Process table
 * query ~0.5 to 0.8 s whatever its -Filter (the provider builds every process
 * per query), so a table query inside the per-link loop is paid once per link.
 * A keyed read of ONE process (Get-CimInstance -InputObject) is priced in
 * milliseconds here, paid once per hop walked; on a busier PC it measured
 * 9.6 s per hop, which is why the walk now uses no WMI at all: a script with
 * no CIM read pays only the start here (test/agent-state.win-hop-walk.test.ts
 * prices the busy PC, snapshot and all). Over the cap it answers as
 * defaultExecSync does on a timeout. The rows are the fake's own; the script
 * decides only how much the call costs.
 */
function busyPowerShell(rows: WinRow[], opts: { startupMs?: number; perQueryMs?: number; perKeyedReadMs?: number; capMs?: number } = {}) {
  const startupMs = opts.startupMs ?? 270
  const perQueryMs = opts.perQueryMs ?? 600
  const perKeyedReadMs = opts.perKeyedReadMs ?? 15
  const capMs = opts.capMs ?? EXEC_CAP_MS
  const spent: number[] = []
  const exec = (file: string, args: string[]) => {
    assert.equal(file, 'powershell.exe')
    const script = String(args[args.length - 1] ?? '')
    // A query written after the loop opens is paid once per link.
    const loopAt = script.indexOf('for (')
    const parts = script.split('Get-CimInstance')
    const claudeAt = rows.findIndex((r, i) => i > 0 && /^claude(\.exe)?$/i.test(r.Name))
    const hops = claudeAt > 0 ? claudeAt + 1 : rows.length
    let ms = startupMs
    let at = 0
    for (let i = 0; i < parts.length - 1; i++) {
      at += parts[i]!.length
      const keyed = parts[i + 1]!.startsWith(' -InputObject $k')
      const perLink = loopAt >= 0 && at > loopAt
      ms += keyed ? perKeyedReadMs * (perLink ? hops : 1) : perQueryMs * (perLink ? rows.length : 1)
      at += 'Get-CimInstance'.length
    }
    spent.push(ms)
    if (ms > capMs) return TIMED_OUT
    return { code: 0, stdout: JSON.stringify(rows) }
  }
  return { exec, spent }
}

test('a slow probe: on a nine link chain of a busy PC the walk still answers inside the 5 s exec cap', () => {
  const { exec, spent } = busyPowerShell(CHAIN)
  assert.equal(agentState.nearestClaudeAncestorWin32(DAEMON.ProcessId, exec), CLAUDE.ProcessId)
  assert.equal(spent.length, 1, 'one PowerShell call')
  assert.ok(spent[0]! <= EXEC_CAP_MS, `the call costs ${spent[0]} ms, inside the cap`)
})

test('the ancestry script makes no WMI query at all: one Toolhelp snapshot, walked from this process by its parent pids', () => {
  const cmd = agentState.win32AncestryCommand(DAEMON.ProcessId)!
  const script = cmd.args[3]!
  assert.deepEqual(cmd.args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command'])
  assert.equal(script.split('Get-CimInstance').length - 1, 0, 'no CIM read: every one pays for a listing of the table')
  assert.ok(!script.includes('-Filter'), 'no filtered query')
  assert.equal(script.split('[HoaiAncestry]::Snap()').length - 1, 1, 'one snapshot')
  assert.ok(script.indexOf('[HoaiAncestry]::Snap()') < script.indexOf('for ('), 'taken before the walk, not per link')
  assert.match(script, /\} catch \{ \[Console\]::Error\.WriteLine\(\[string\]\$_\); exit 1 \}$/, 'any failure ends the call non-zero')
  assert.match(script, /^\$p = 29760;/)
  assert.match(script, /\$pp = \[int64\]\$e\[0\];/)
  assert.match(script, /\$p = \$pp \};/, 'follows the parent pid')
  assert.match(script, /\$i -lt 64/, 'still bounded at 64 links')
  assert.ok(!script.includes('"'), 'no double quote (Node escapes one on the Windows command line)')
  // A PowerShell literal is Int32 and the snapshot is keyed by Int64, so every
  // id that is looked up, compared or printed is cast.
  assert.match(script, /\$m\.ContainsKey\(\[int64\]\$p\)/)
  assert.match(script, /ProcessId = \[int64\]\$p; ParentProcessId = \$pp/)
  assert.match(script, /if \(\$pp -eq \[int64\]\$p\) \{ break \}/)
})

test('a probe that could not be read is unreadable, never "no claude"', () => {
  const read = (exec: (file: string, args: string[]) => { code: number; stdout: string }) =>
    agentState.readClaudeAncestorWin32(DAEMON.ProcessId, exec)
  assert.deepEqual(read(busyPowerShell(CHAIN, { capMs: 100 }).exec), { readable: false }, 'timed out')
  assert.deepEqual(read(() => ({ code: 1, stdout: JSON.stringify(CHAIN) })), { readable: false }, 'non-zero exit')
  assert.deepEqual(read(() => ({ code: 0, stdout: '[{"ProcessId":29760,"Paren' })), { readable: false }, 'cut short')
  assert.deepEqual(read(() => { throw new Error('spawn EPERM') }), { readable: false }, 'spawn failed')
  // Review M1: a CIM error that does not stop the script (a WMI quota or a
  // cancelled call on a busy PC) leaves the table empty, and the script still
  // prints [] and exits 0. The daemon is alive, so a chain without its own pid
  // is no reading of anything.
  assert.deepEqual(read(() => ({ code: 0, stdout: '[]' })), { readable: false }, 'an empty chain')
  assert.deepEqual(read(() => ({ code: 0, stdout: JSON.stringify([LAUNCH, CLAUDE]) })), { readable: false }, 'a chain without this process')
  // A chain that was read is an answer, either way.
  // The claude's start rides along (lib/claude-stamp.mjs): the stamp needs it, and this walk already read it.
  assert.deepEqual(read(() => ({ code: 0, stdout: JSON.stringify(CHAIN) })), { readable: true, pid: CLAUDE.ProcessId, startedAtMs: CLAUDE.CreationDate })
  assert.deepEqual(read(noClaude), { readable: true, pid: null })
  assert.deepEqual(read(() => ({ code: 0, stdout: JSON.stringify([DAEMON, LAUNCH, { ...CLAUDE, CreationDate: T0 + 1 }]) })), { readable: true, pid: null }, 'a reused parent pid ends the walk: read, no claude')
  assert.equal(agentState.readClaudeAncestorWin32(0, () => ({ code: 0, stdout: '[]' })).readable, true, 'no pid to walk from: nothing to retry')
})

test('readClaudeAncestor: PowerShell on win32; elsewhere ps, whose every answer is read as before', () => {
  const { exec } = busyPowerShell(CHAIN)
  assert.deepEqual(agentState.readClaudeAncestor({ platform: 'win32', ownPid: DAEMON.ProcessId, execSync: exec }), { readable: true, pid: CLAUDE.ProcessId, startedAtMs: CLAUDE.CreationDate })
  const ppid: Record<number, number> = { 500: 400, 400: 300, 300: 1 }
  const comm: Record<number, string> = { 400: 'bun', 300: '/Users/x/.local/bin/claude' }
  const ps = (_file: string, args: string[]) => {
    const pid = Number(args[args.length - 1])
    return args[1] === 'ppid=' ? { code: 0, stdout: `${ppid[pid] ?? 0}\n` } : { code: 0, stdout: `${comm[pid] ?? 'launchd'}\n` }
  }
  assert.deepEqual(agentState.readClaudeAncestor({ platform: 'darwin', ownPid: 500, execSync: ps }), { readable: true, pid: 300 })
  // macOS and Linux keep their behaviour: a failed ps was a miss held for the
  // full retry window, and still is.
  const failing = () => ({ code: 1, stdout: '' })
  assert.deepEqual(agentState.readClaudeAncestor({ platform: 'linux', ownPid: 500, execSync: failing }), { readable: true, pid: null })
  assert.equal(agentState.findClaudeAncestor({ platform: 'win32', ownPid: DAEMON.ProcessId, execSync: exec }), CLAUDE.ProcessId)
})

/** The daemon's wiring, on a fake clock: server.ts agentClaudePid. */
function probeOnClock(script: Array<(file: string, args: string[]) => { code: number; stdout: string }>) {
  let now = T0
  let calls = 0
  const get = agentState.memoizeAncestorReading(ABSENT_HOLD_MS, UNREADABLE_RETRY_MS, () => now, () =>
    agentState.readClaudeAncestor({
      platform: 'win32',
      ownPid: DAEMON.ProcessId,
      execSync: (file, args) => script[Math.min(calls++, script.length - 1)]!(file, args),
    }),
  )
  return { get, at: (ms: number) => { now = T0 + ms }, calls: () => calls }
}

test('a timeout followed by a good answer: the claude pid is back within 30 s, not 10 minutes, and then kept', () => {
  const p = probeOnClock([timedOut, good])
  assert.equal(p.get(), null, 'the probe timed out: no pid yet')
  p.at(UNREADABLE_RETRY_MS - 1)
  assert.equal(p.get(), null)
  assert.equal(p.calls(), 1, 'not retried every second')
  p.at(UNREADABLE_RETRY_MS)
  assert.equal(p.get(), CLAUDE.ProcessId, 'retried after 30 s, not after 10 minutes')
  p.at(ABSENT_HOLD_MS * 50)
  assert.equal(p.get(), CLAUDE.ProcessId)
  assert.equal(p.calls(), 2, 'a found claude is never probed again')
})

test('a real absence is still refused: no claude in a chain that was read is held for 10 minutes, and the browser context is not live', () => {
  const p = probeOnClock([noClaude, good])
  assert.equal(p.get(), null)
  p.at(UNREADABLE_RETRY_MS)
  assert.equal(p.get(), null, 'an absence is not retried at the unreadable pace')
  p.at(ABSENT_HOLD_MS - 1)
  assert.equal(p.get(), null)
  assert.equal(p.calls(), 1)
  // What the shim reads: a context without a claude pid is never live.
  const dir = mkdtempSync(join(tmpdir(), 'ancestor-probe-'))
  try {
    const path = join(dir, 'private-context.json')
    const turn = { actingUserId: 'user_a', chatId: '7', turnId: 't', sessionId: 's', markerPath: join(dir, 'm'), promptHash: 'a'.repeat(64) }
    publishPrivateContext({ path, secret: 'k', assistantId: '1', ownerUserId: 'user_a', claudePid: p.get(), turn, now: T0 })
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).context.live, false)
    publishPrivateContext({ path, secret: 'k', assistantId: '1', ownerUserId: 'user_a', claudePid: CLAUDE.ProcessId, turn, now: T0 })
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).context.live, true, 'the same turn with the pid is live')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the cached answers expire: an absence after 10 minutes, a failed read after 30 s, then 60 s, 120 s, never past 10 minutes', () => {
  const absent = probeOnClock([noClaude, good])
  absent.get()
  absent.at(ABSENT_HOLD_MS)
  assert.equal(absent.get(), CLAUDE.ProcessId, 'the absence expired and was read again')
  assert.equal(absent.calls(), 2)

  // A probe that keeps timing out backs off, so a PC where it never answers
  // does not block the daemon for 5 s every 30 s, and never waits longer
  // than an absence would.
  const failing = probeOnClock([timedOut])
  const retries: number[] = []
  let t = 0
  failing.get()
  for (let step = 0; step < 40 * 60 && retries.length < 8; step++) {
    t += 1000
    failing.at(t)
    const before = failing.calls()
    failing.get()
    if (failing.calls() > before) retries.push(t)
  }
  const gaps = retries.map((at, i) => at - (i === 0 ? 0 : retries[i - 1]!))
  assert.deepEqual(gaps.slice(0, 6), [30_000, 60_000, 120_000, 240_000, 480_000, 600_000])
  assert.ok(gaps.every((gap) => gap <= ABSENT_HOLD_MS), 'never held past the absence window')

  // A read that throws is the old miss: held for the full window.
  let now = T0
  let tries = 0
  const throwing = agentState.memoizeAncestorReading(ABSENT_HOLD_MS, UNREADABLE_RETRY_MS, () => now, () => {
    tries += 1
    throw new Error('ps')
  })
  assert.equal(throwing(), null)
  now = T0 + UNREADABLE_RETRY_MS
  throwing()
  assert.equal(tries, 1)
  now = T0 + ABSENT_HOLD_MS
  throwing()
  assert.equal(tries, 2)
})

test('server.ts wires the probe with a short retry for a failed read and the 10 minute hold for an absence', () => {
  const server = readFileSync(new URL('../server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  assert.match(server, /const CLAUDE_ANCESTOR_RETRY_MS = 10 \* 60_000\n/)
  assert.match(server, /const CLAUDE_ANCESTOR_UNREADABLE_RETRY_MS = 30_000\n/)
  // The walk's reading is handed on whole, and the claude's start is kept beside it for the stamp.
  const wiring = /const agentClaudePid = memoizeAncestorReading\(\s*CLAUDE_ANCESTOR_RETRY_MS,\s*CLAUDE_ANCESTOR_UNREADABLE_RETRY_MS,\s*Date\.now,\s*\(\) => \{\s*const reading = readClaudeAncestor\(\{ platform: process\.platform, ownPid: process\.pid, execSync: defaultExecSync \}\)\s*claudeAncestorStartedAtMs = reading\.readable && reading\.pid !== null \? reading\.startedAtMs \?\? null : null\s*return reading\s*\},/
  assert.ok(wiring.test(server), 'agentClaudePid: a short retry for a failed read, the 10 minute hold for an absence')
})
