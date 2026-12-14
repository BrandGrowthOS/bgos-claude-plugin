/**
 * The claude ancestor on a busy Windows PC, walked without WMI.
 *
 * The daemon signs every browser turn with the pid of the claude it serves
 * (lib/private-turn.mjs publishPrivateContext: live only with a claudePid), and
 * finds that pid once by walking its own parents (lib/agent-state.ts
 * readClaudeAncestorWin32). Every WMI route measured on a busy PC (860
 * processes, 13 percent CPU) failed its cap: the full Win32_Process listing
 * took 10.5 to 11.9 s, and even a keyed GetInstance by Handle cost about 9.6 s
 * PER HOP, so a two hop walk took 19.4 s. The walk is now ONE Toolhelp
 * snapshot walked in memory, plus one OpenProcess per hop for its start time
 * (and a node's command line): 870 ms for the same chain, 2.0 s with
 * PowerShell's own start and the Add-Type compile.
 *
 * Every exec here is faked and timed on a virtual clock: no test lists real
 * processes, and no test waits 10 s. test/agent-state.win-walk-pwsh.test.ts
 * runs the real PowerShell walk over a faked native layer where pwsh exists.
 *
 * Run: npx tsx --test test/agent-state.win-hop-walk.test.ts
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import * as agentState from '../lib/agent-state.ts'
import { publishPrivateContext } from '../lib/private-turn.mjs'
import { defaultExecSync } from '../lib/service-supervision.mjs'

const T0 = 1_700_000_000_000
const ABSENT_HOLD_MS = 10 * 60_000
const UNREADABLE_RETRY_MS = 30_000

type Proc = { ProcessId: number; ParentProcessId: number; Name: string; CreationDate: number | null; CommandLine: string | null }
const proc = (pid: number, ppid: number, name: string, command: string | null = null, createdMs: number | null = T0 - (100_000 - pid)): Proc => ({
  ProcessId: pid,
  ParentProcessId: ppid,
  Name: name,
  CreationDate: createdMs,
  CommandLine: command,
})

// A daemon under a native claude, then the rest of the tree up to wininit.
const DAEMON = proc(29760, 29736, 'bun.exe', 'C:\\Users\\u\\.bun\\bin\\bun.exe C:/Users/u/.claude/plugins/cache/hoai/hoai/0.91.22/server.ts')
const LAUNCH = proc(29736, 29700, 'node.exe', 'node C:/Users/u/.claude/plugins/cache/hoai/hoai/0.91.22/bin/bgos-launch.mjs C:/Users/u/.claude/plugins/cache/hoai/hoai/0.91.22/server.ts')
const CLAUDE = proc(29700, 29600, 'claude.exe', '"C:\\Users\\u\\.local\\bin\\claude.exe" --dangerously-load-development-channels server:bgos')
const ABOVE = [proc(29600, 29500, 'wsl.exe'), proc(29500, 29400, 'wsl.exe'), proc(29400, 29300, 'powershell.exe'), proc(29300, 29200, 'svchost.exe'), proc(29200, 29100, 'services.exe'), proc(29100, 29000, 'wininit.exe')]
// A busy PC: the chain plus enough unrelated processes to make 860, which is
// what any WMI read pays for and the snapshot lists in one kernel call.
const NOISE = Array.from({ length: 860 - 9 }, (_, i) => proc(40_000 + i, 29300, 'chrome.exe', `chrome.exe --type=renderer --id=${i}`))
const TABLE = [DAEMON, LAUNCH, CLAUDE, ...ABOVE, ...NOISE]

// What defaultExecSync (lib/service-supervision.mjs) returns when execFileSync
// kills a child at its timeout: status null reads as code 1, and stdout is
// whatever the child had written, which is nothing before ConvertTo-Json.
const TIMED_OUT = { code: 1, stdout: '' }
// What the script's top level catch answers: exit 1, nothing on stdout.
const FAILED = { code: 1, stdout: '' }
const DEFAULT_CAP_MS = 5000

const FAKE_CLI_RE = /[\\/]@anthropic-ai[\\/]claude-code[\\/]cli\.m?js(?=["'\s]|$)/i
const isNode = (p: Proc) => /^node(\.exe)?$/i.test(p.Name)
const fakeIsClaude = (p: Proc, command: string | null) => /^claude(\.exe)?$/i.test(p.Name) || (isNode(p) && FAKE_CLI_RE.test(String(command ?? '')))

type Quirks = {
  /** In the snapshot, gone by the time the walk opens it (ERROR_INVALID_PARAMETER). */
  gone?: number[]
  /** OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION) answers access denied. */
  denied?: number[]
  /** Opened, but the command line query (class 60) answers access denied. */
  commandDenied?: number[]
  /** CreateToolhelp32Snapshot answers INVALID_HANDLE_VALUE. */
  invalidSnapshot?: boolean
}

/**
 * A faked powershell.exe with the cost shape measured on the busy PC:
 * starting powershell.exe ~900 ms, the Add-Type compile ~250 ms, the one
 * Toolhelp snapshot ~600 ms and ~90 ms per hop opened (the measured walk: 870
 * ms for three hops); any WMI read of Win32_Process ~9.6 s per keyed hop, or
 * ~11 s for a listing. Over the cap the call answers as defaultExecSync does on
 * a timeout. The fake prints what the script it was handed would print: the
 * snapshot route walks the table from the pid the script starts at, opens one
 * pid per hop (start time always, command line only for a node), and stops at
 * the first claude (self excluded), a reused pid, a gone pid, a process that
 * is its own parent, or 64 links; any failure is exit 1 with nothing printed.
 */
function busyWindows(table: Proc[], opts: Quirks & { startupMs?: number; compileMs?: number; snapshotMs?: number; perHopMs?: number } = {}) {
  const startupMs = opts.startupMs ?? 900
  const compileMs = opts.compileMs ?? 250
  const snapshotMs = opts.snapshotMs ?? 600
  const perHopMs = opts.perHopMs ?? 90
  const wmiPerHopMs = 9_600
  const wmiListingMs = 11_000
  const byPid = new Map(table.map((p) => [p.ProcessId, p]))
  const spent: number[] = []
  const caps: number[] = []
  const opened: number[] = []
  const commandReads: number[] = []
  const exec = (file: string, args: string[], execOpts?: { timeoutMs?: number }) => {
    assert.equal(file, 'powershell.exe')
    const script = String(args[args.length - 1] ?? '')
    const start = /^\$p = (\d+);/.exec(script)
    assert.ok(start, 'the script starts at one pid')
    const cap = execOpts?.timeoutMs ?? DEFAULT_CAP_MS
    caps.push(cap)
    const answer = (ms: number, result: { code: number; stdout: string }) => {
      spent.push(ms)
      return ms > cap ? TIMED_OUT : result
    }
    const keyedWmi = /Get-CimInstance -InputObject/.test(script)
    const tableWmi = /Get-CimInstance\s+(-ClassName\s+)?Win32_Process/.test(script)
    if (keyedWmi || tableWmi) {
      // Round 1 and before: the same chain, at WMI's price.
      const chain: Proc[] = []
      for (let pid = Number(start[1]), i = 0; i < 64 && pid > 0; i++) {
        const p = byPid.get(pid)
        if (!p) break
        chain.push(p)
        if (keyedWmi && i > 0 && fakeIsClaude(p, p.CommandLine)) break
        pid = p.ParentProcessId
      }
      return answer(startupMs + (keyedWmi ? wmiPerHopMs * chain.length : wmiListingMs), { code: 0, stdout: JSON.stringify(chain) })
    }
    assert.match(script, /\$m = \[HoaiAncestry\]::Snap\(\);/, 'one snapshot')
    let ms = startupMs + compileMs + snapshotMs
    if (opts.invalidSnapshot) return answer(ms, FAILED)
    const chain: Proc[] = []
    let prev: number | null = null
    for (let pid = Number(start[1]), i = 0; i < 64 && pid > 0; i++) {
      const p = byPid.get(pid)
      if (!p) break
      ms += perHopMs
      opened.push(pid)
      if (opts.gone?.includes(pid)) break
      if (opts.denied?.includes(pid)) return answer(ms, FAILED)
      const node = isNode(p)
      if (node) {
        commandReads.push(pid)
        if (opts.commandDenied?.includes(pid)) return answer(ms, FAILED)
      }
      const created = p.CreationDate
      assert.ok(typeof created === 'number', 'a process that opened has a start time')
      const command = node ? (p.CommandLine ?? '') : null
      chain.push({ ...p, CommandLine: command })
      if (i > 0 && fakeIsClaude(p, command)) break
      if (prev !== null && created > prev) break
      if (p.ParentProcessId === pid) break
      prev = created
      pid = p.ParentProcessId
    }
    return answer(ms, { code: 0, stdout: JSON.stringify(chain) })
  }
  return { exec, spent, caps, opened, commandReads }
}

// Round 1's script, kept here so the fake's WMI price is pinned against it:
// one keyed Get-CimInstance per hop.
const ROUND1_KEYED_SCRIPT = (pid: number) =>
  `$p = ${pid}; $out = @(); for ($i = 0; $i -lt 64 -and $p -gt 0; $i++) { $k = New-CimInstance -ClassName Win32_Process -Namespace root/cimv2 -Property @{ Handle = [string]$p } -Key Handle -ClientOnly; try { $x = Get-CimInstance -InputObject $k -ErrorAction Stop } catch { break }; $p = [int64]$x.ParentProcessId }; ConvertTo-Json -Compress -InputObject $out`
const ROUND0_TABLE_SCRIPT = (pid: number) =>
  `$p = ${pid}; $all = @{}; Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate,CommandLine -ErrorAction Stop | ForEach-Object { $all[[int64]$_.ProcessId] = $_ }; ConvertTo-Json -Compress -InputObject $out`

const read = (exec: agentState.AncestryExec, pid = DAEMON.ProcessId) => agentState.readClaudeAncestorWin32(pid, exec)

test('the fake is the busy PC: every WMI route runs past the 10 s cap, even a two hop keyed walk', () => {
  const cap = { timeoutMs: agentState.WIN32_ANCESTRY_EXEC_TIMEOUT_MS }
  const { exec, spent } = busyWindows(TABLE)
  assert.deepEqual(exec('powershell.exe', ['-Command', ROUND0_TABLE_SCRIPT(DAEMON.ProcessId)], cap), TIMED_OUT)
  assert.deepEqual(exec('powershell.exe', ['-Command', ROUND1_KEYED_SCRIPT(DAEMON.ProcessId)], cap), TIMED_OUT)
  // The measured case: a daemon right under its claude, two hops, 19.4 s.
  const twoHops = busyWindows([{ ...DAEMON, ParentProcessId: CLAUDE.ProcessId }, CLAUDE, ...ABOVE])
  assert.deepEqual(twoHops.exec('powershell.exe', ['-Command', ROUND1_KEYED_SCRIPT(DAEMON.ProcessId)], cap), TIMED_OUT)
  assert.ok(twoHops.spent[0]! > 19_000, `${twoHops.spent[0]} ms`)
  assert.ok(spent.every((ms) => ms > agentState.WIN32_ANCESTRY_EXEC_TIMEOUT_MS), `${spent.join(', ')} ms`)
})

test('busy PC: the snapshot walk finds the claude pid in about 2 s, one call, well inside its cap', () => {
  const { exec, spent, caps, opened, commandReads } = busyWindows(TABLE)
  assert.deepEqual(read(exec), { readable: true, pid: CLAUDE.ProcessId, startedAtMs: CLAUDE.CreationDate })
  assert.equal(spent.length, 1, 'one PowerShell call')
  assert.equal(caps[0], agentState.WIN32_ANCESTRY_EXEC_TIMEOUT_MS, 'the call carries the ancestry cap')
  assert.ok(spent[0]! <= 2_100, `the call costs ${spent[0]} ms`)
  assert.ok(spent[0]! * 4 < agentState.WIN32_ANCESTRY_EXEC_TIMEOUT_MS, 'well under the cap')
  // The daemon, the launcher and the claude are opened; nothing above it.
  assert.deepEqual(opened, [DAEMON.ProcessId, LAUNCH.ProcessId, CLAUDE.ProcessId])
  assert.deepEqual(commandReads, [LAUNCH.ProcessId], 'a command line is read only for a node')
})

test('busy PC: an npm claude (node running cli.js) under a cmd.exe shim is found by its command line', () => {
  const npm = proc(29700, 29650, 'node.exe', '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js" --resume x')
  const shim = proc(29650, 29600, 'cmd.exe', 'C:\\WINDOWS\\system32\\cmd.exe /d /s /c "claude --resume x"')
  const { exec, spent, commandReads } = busyWindows([DAEMON, LAUNCH, npm, shim, ...ABOVE, ...NOISE])
  assert.deepEqual(read(exec), { readable: true, pid: npm.ProcessId, startedAtMs: npm.CreationDate })
  assert.deepEqual(commandReads, [LAUNCH.ProcessId, npm.ProcessId])
  assert.ok(spent[0]! <= 2_100)
  // A node that runs something else is not a claude, and the walk goes on.
  const tail = { ...npm, CommandLine: 'node C:/tools/claude-log-tail.js' }
  assert.deepEqual(read(busyWindows([DAEMON, LAUNCH, tail, shim, ...ABOVE]).exec), { readable: true, pid: null })
})

test('the ancestry script: one Toolhelp snapshot, one handle per hop, no WMI, both handles closed', () => {
  const cmd = agentState.win32AncestryCommand(DAEMON.ProcessId)!
  assert.equal(cmd.file, 'powershell.exe')
  assert.deepEqual(cmd.args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command'])
  const script = cmd.args[3]!
  assert.match(script, /^\$p = 29760;/, 'starts at this process')
  assert.ok(!/Get-CimInstance|Get-WmiObject|Win32_Process|New-CimInstance/.test(script), 'no WMI at all')
  // The C#: one snapshot of every process, its handle checked and closed.
  const snap = /public static Dictionary<long, object\[\]> Snap\(\) \{(.*?)\} public static object\[\] Hop/.exec(script)?.[1]
  assert.ok(snap, 'Snap')
  assert.equal(script.split('CreateToolhelp32Snapshot(2, 0)').length - 1, 1, 'one TH32CS_SNAPPROCESS snapshot')
  assert.match(snap, /^ IntPtr h = CreateToolhelp32Snapshot\(2, 0\); if \(h == new IntPtr\(-1\) \|\| h == IntPtr\.Zero\) throw new Win32Exception\(Marshal\.GetLastWin32Error\(\)\); try \{/, 'INVALID_HANDLE_VALUE is an error')
  assert.match(snap, /if \(!Process32FirstW\(h, ref e\)\) throw/, 'a snapshot whose first entry cannot be read is an error')
  assert.match(snap, /int last = Marshal\.GetLastWin32Error\(\); if \(last != 18\) throw/, 'a listing that ends on anything but ERROR_NO_MORE_FILES is an error')
  assert.match(snap, /\} finally \{ CloseHandle\(h\); \} $/, 'the snapshot handle is closed in a finally')
  // One handle per hop: PROCESS_QUERY_LIMITED_INFORMATION, only a gone pid is
  // null, access denied and every other failure throws; closed in a finally.
  const hop = /public static object\[\] Hop\(long pid, bool wantCommand\) \{(.*)\} \}'\.Replace/.exec(script)?.[1]
  assert.ok(hop, 'Hop')
  assert.match(hop, /^ IntPtr h = OpenProcess\(0x1000, false, \(uint\)pid\); if \(h == IntPtr\.Zero\) \{ int e = Marshal\.GetLastWin32Error\(\); if \(e == 87\) return null; throw new Win32Exception\(e\); \} try \{/)
  assert.equal(hop.split('return null').length - 1, 1, 'gone is the one null; access denied is never one')
  assert.match(hop, /if \(!GetProcessTimes\(h, out created, out exited, out kernel, out user\)\) throw/)
  assert.match(hop, /long ms = \(created - 116444736000000000L\) \/ 10000L;/, 'FILETIME to epoch ms')
  assert.match(hop, /if \(wantCommand\) \{ .*int status = NtQueryInformationProcess\(h, 60, buf, len, out ret\); if \(status != 0\) throw/, 'ProcessCommandLineInformation, a failure throws')
  assert.match(hop, /\} finally \{ CloseHandle\(h\); \} $/, 'the process handle is closed in a finally')
  assert.equal(script.split('CloseHandle(h);').length - 1, 2, 'both handles are closed')
  // The PowerShell: the snapshot before the walk, a hop opened inside it.
  assert.ok(script.indexOf('[HoaiAncestry]::Snap()') < script.indexOf('for ('), 'the snapshot is not paid per link')
  assert.ok(script.indexOf('for (') < script.indexOf('[HoaiAncestry]::Hop('), 'one open per hop')
  assert.match(script, /\$i -lt 64 -and \$p -gt 0/, 'bounded at 64 links')
  assert.match(script, /if \(-not \$m\.ContainsKey\(\[int64\]\$p\)\) \{ break \};/, 'a pid not in the snapshot is gone: the chain ends')
  assert.match(script, /\$h = \[HoaiAncestry\]::Hop\(\[int64\]\$p, \$node\); if \(\$null -eq \$h\) \{ break \};/, 'a pid gone at open ends the chain')
  assert.match(script, /\$node = \$n -match '\^node\(\\\.exe\)\?\$';/, 'a command line only for a node')
  assert.match(script, /\$out \+= \[pscustomobject\]@\{ ProcessId = \[int64\]\$p; ParentProcessId = \$pp; Name = \$n; CreationDate = \$c; CommandLine = \$l \};/, 'round 1 JSON')
  assert.match(script, /if \(\$i -gt 0 -and \(\$n -match '\^claude\(\\\.exe\)\?\$' -or \$l -match '/, 'stops at the first claude, self excluded')
  assert.match(script, /if \(\$null -ne \$prev -and \$c -gt \$prev\) \{ break \};/, 'stops at a parent created after its child')
  assert.match(script, /if \(\$pp -eq \[int64\]\$p\) \{ break \};/, 'stops at its own parent')
  assert.match(script, /\$ErrorActionPreference = 'Stop'; try \{/)
  assert.match(script, /\} catch \{ \[Console\]::Error\.WriteLine\(\[string\]\$_\); exit 1 \}$/, 'any failure exits non-zero, nothing printed')
  // Quoting: no double quote anywhere, and the C# sits in one single quoted
  // string, so it holds no single quote either.
  assert.ok(!script.includes('"'), 'no double quote (Node escapes one on the Windows command line)')
  const cs = /\$src = '([^']*)'\.Replace\('~', \[string\]\[char\]34\);/.exec(script)?.[1]
  assert.ok(cs, 'the C# is one single quoted string, ~ turned into a double quote')
  assert.match(cs, /\[DllImport\(~kernel32\.dll~, SetLastError = true\)\] static extern IntPtr CreateToolhelp32Snapshot/)
  assert.equal(agentState.win32AncestryCommand(0), null)
  assert.equal(agentState.win32AncestryCommand(Number.NaN), null)
})

test('a pid gone mid walk ends the chain: read, and no claude', () => {
  // The launcher's parent is not in the snapshot at all.
  const orphan = busyWindows([DAEMON, LAUNCH, ...ABOVE])
  assert.deepEqual(read(orphan.exec), { readable: true, pid: null })
  assert.deepEqual(orphan.opened, [DAEMON.ProcessId, LAUNCH.ProcessId])
  // The claude was in the snapshot and exited before the walk opened it.
  const late = busyWindows(TABLE, { gone: [CLAUDE.ProcessId] })
  assert.deepEqual(read(late.exec), { readable: true, pid: null }, 'a claude that is gone is not adopted')
  assert.deepEqual(late.opened, [DAEMON.ProcessId, LAUNCH.ProcessId, CLAUDE.ProcessId])
})

test('a reused pid with a later start time is refused: read, and no claude', () => {
  // The daemon's real parent died and a claude.exe started later took its pid.
  const stranger = { ...CLAUDE, ProcessId: LAUNCH.ParentProcessId, CreationDate: LAUNCH.CreationDate! + 60_000 }
  assert.deepEqual(read(busyWindows([DAEMON, LAUNCH, stranger, ...ABOVE]).exec), { readable: true, pid: null })
  // A reused pid that is not a claude ends the walk too, before an older
  // claude above it is ever opened.
  const reusedShell = proc(29700, 29600, 'cmd.exe', null, LAUNCH.CreationDate! + 60_000)
  const olderClaude = { ...ABOVE[0]!, Name: 'claude.exe' }
  const walk = busyWindows([DAEMON, LAUNCH, reusedShell, olderClaude, ...ABOVE.slice(1)])
  assert.deepEqual(read(walk.exec), { readable: true, pid: null })
  assert.ok(!walk.opened.includes(olderClaude.ProcessId), 'the walk stopped at the reused pid')
  // The same chain with an honest start time is the claude.
  assert.deepEqual(read(busyWindows([DAEMON, LAUNCH, CLAUDE, ...ABOVE]).exec), { readable: true, pid: CLAUDE.ProcessId, startedAtMs: CLAUDE.CreationDate })
})

test('self is never the answer, even when this process is named claude', () => {
  const self = { ...CLAUDE }
  const walk = busyWindows([self, ...ABOVE])
  assert.deepEqual(read(walk.exec, self.ProcessId), { readable: true, pid: null })
  assert.deepEqual(walk.opened.slice(0, 2), [self.ProcessId, ABOVE[0]!.ProcessId], 'the walk went past itself')
  // A claude above a claude named self is the one.
  const outer = { ...ABOVE[0]!, Name: 'claude.exe' }
  assert.deepEqual(read(busyWindows([self, outer, ...ABOVE.slice(1)]).exec, self.ProcessId), { readable: true, pid: outer.ProcessId, startedAtMs: outer.CreationDate })
})

test('access denied on a hop the walk needs is unreadable, never "no claude"', () => {
  // OpenProcess refused on the launcher: its start time cannot be read.
  assert.deepEqual(read(busyWindows(TABLE, { denied: [LAUNCH.ProcessId] }).exec), { readable: false })
  assert.deepEqual(read(busyWindows(TABLE, { denied: [CLAUDE.ProcessId] }).exec), { readable: false })
  // Opened, but a node's command line is refused: it could be the npm claude.
  assert.deepEqual(read(busyWindows(TABLE, { commandDenied: [LAUNCH.ProcessId] }).exec), { readable: false })
  // A hop above the claude is never opened, so a refusal there costs nothing.
  assert.deepEqual(read(busyWindows(TABLE, { denied: [ABOVE[0]!.ProcessId] }).exec), { readable: true, pid: CLAUDE.ProcessId, startedAtMs: CLAUDE.CreationDate })
  // The reader holds the same line on its own: a link printed without its
  // start time, or a node printed without its command line, is no reading.
  const printed = (chain: Proc[]) => () => ({ code: 0, stdout: JSON.stringify(chain) })
  assert.deepEqual(read(printed([DAEMON, LAUNCH, { ...CLAUDE, CreationDate: null }])), { readable: false }, 'a parent without a start time')
  assert.deepEqual(read(printed([{ ...DAEMON, CreationDate: null }, LAUNCH, CLAUDE])), { readable: false }, 'a child without a start time')
  assert.deepEqual(read(printed([DAEMON, { ...LAUNCH, CommandLine: null }, CLAUDE])), { readable: false }, 'a node without its command line')
  assert.deepEqual(read(printed([DAEMON, LAUNCH, CLAUDE])), { readable: true, pid: CLAUDE.ProcessId, startedAtMs: CLAUDE.CreationDate })
})

test('an invalid snapshot handle is unreadable, retried at 30 s, not held for 10 minutes', () => {
  assert.deepEqual(read(busyWindows(TABLE, { invalidSnapshot: true }).exec), { readable: false })
  let now = T0
  let calls = 0
  const broken = busyWindows(TABLE, { invalidSnapshot: true }).exec
  const good = busyWindows(TABLE).exec
  const get = agentState.memoizeAncestorReading(ABSENT_HOLD_MS, UNREADABLE_RETRY_MS, () => now, () =>
    agentState.readClaudeAncestor({ platform: 'win32', ownPid: DAEMON.ProcessId, execSync: (f, a, o) => (calls++ === 0 ? broken : good)(f, a, o) }),
  )
  assert.equal(get(), null)
  now = T0 + UNREADABLE_RETRY_MS
  assert.equal(get(), CLAUDE.ProcessId)
  assert.equal(calls, 2)
})

test('JSON cut short, an empty chain, or a chain without this process is unreadable', () => {
  const full = JSON.stringify([DAEMON, LAUNCH, CLAUDE])
  for (const cut of [full.slice(0, 40), full.slice(0, full.length - 1), '[', '']) {
    assert.deepEqual(read(() => ({ code: 0, stdout: cut })), { readable: false }, JSON.stringify(cut))
  }
  assert.deepEqual(read(() => ({ code: 0, stdout: '[]' })), { readable: false })
  assert.deepEqual(read(() => ({ code: 0, stdout: JSON.stringify([LAUNCH, CLAUDE]) })), { readable: false })
  assert.deepEqual(read(() => ({ code: 0, stdout: '[{"ProcessId":29760,"ParentProcessId":"x"}]' })), { readable: false }, 'an id that is not a number')
  assert.deepEqual(read(() => ({ code: 0, stdout: full })), { readable: true, pid: CLAUDE.ProcessId, startedAtMs: CLAUDE.CreationDate })
})

test('a timeout fails closed: unreadable, no pid, and the browser turn is not signed', () => {
  // A PC so slow that even the snapshot walk runs past the cap.
  const { exec } = busyWindows(TABLE, { startupMs: agentState.WIN32_ANCESTRY_EXEC_TIMEOUT_MS + 1 })
  assert.deepEqual(read(exec), { readable: false })
  let now = T0
  const get = agentState.memoizeAncestorReading(ABSENT_HOLD_MS, UNREADABLE_RETRY_MS, () => now, () =>
    agentState.readClaudeAncestor({ platform: 'win32', ownPid: DAEMON.ProcessId, execSync: exec }),
  )
  assert.equal(get(), null)
  now = T0 + UNREADABLE_RETRY_MS
  assert.equal(get(), null)
  const dir = mkdtempSync(join(tmpdir(), 'win-hop-walk-'))
  try {
    const path = join(dir, 'private-context.json')
    const turn = { actingUserId: 'user_a', chatId: '7', turnId: 't', sessionId: 's', markerPath: join(dir, 'm'), promptHash: 'a'.repeat(64) }
    publishPrivateContext({ path, secret: 'k', assistantId: '1', ownerUserId: 'user_a', claudePid: get(), turn, now: T0 })
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).context.live, false, 'no claude pid, no live context')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('one failed try does not poison the rest: retried with backoff, logged once, then found and kept', () => {
  let now = T0
  let calls = 0
  const lines: string[] = []
  const denied = busyWindows(TABLE, { denied: [LAUNCH.ProcessId] }).exec
  const fast = busyWindows(TABLE).exec
  const get = agentState.memoizeAncestorReading(
    ABSENT_HOLD_MS,
    UNREADABLE_RETRY_MS,
    () => now,
    () =>
      agentState.readClaudeAncestor({
        platform: 'win32',
        ownPid: DAEMON.ProcessId,
        execSync: (file, args, opts) => (calls++ < 3 ? denied : fast)(file, args, opts),
      }),
    (line) => lines.push(line),
  )
  assert.equal(get(), null)
  now = T0 + UNREADABLE_RETRY_MS
  assert.equal(get(), null)
  now = T0 + UNREADABLE_RETRY_MS + 2 * UNREADABLE_RETRY_MS
  assert.equal(get(), null)
  assert.equal(calls, 3, 'retried at 30 s, then 60 s later')
  assert.equal(lines.length, 1, `the failures are logged once: ${JSON.stringify(lines)}`)
  assert.match(lines[0]!, /claude ancestor could not be read/)
  now += 4 * UNREADABLE_RETRY_MS
  assert.equal(get(), CLAUDE.ProcessId, 'the next try finds it')
  assert.equal(lines.length, 2, 'and says so once')
  assert.match(lines[1]!, new RegExp(`claude ancestor ${CLAUDE.ProcessId} found after 3 unreadable tries`))
  now += ABSENT_HOLD_MS * 10
  assert.equal(get(), CLAUDE.ProcessId)
  assert.equal(calls, 4, 'a found pid is never probed again')
  assert.equal(lines.length, 2)
})

test('defaultExecSync honours a per call timeout and reads a kill as a failure', () => {
  const started = Date.now()
  const result = defaultExecSync(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { timeoutMs: 300 })
  const took = Date.now() - started
  assert.notEqual(result.code, 0, 'killed at the cap')
  assert.ok(took < 4000, `returned after ${took} ms, not after the child's 5 s`)
  assert.deepEqual(defaultExecSync(process.execPath, ['-e', 'process.stdout.write("ok")']), { code: 0, stdout: 'ok' })
})

test('server.ts logs the ancestor probe through the daemon log', () => {
  const server = readFileSync(new URL('../server.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  const wiring = /const agentClaudePid = memoizeAncestorReading\(\s*CLAUDE_ANCESTOR_RETRY_MS,\s*CLAUDE_ANCESTOR_UNREADABLE_RETRY_MS,\s*Date\.now,\s*\(\) => \{\s*const reading = readClaudeAncestor\(\{ platform: process\.platform, ownPid: process\.pid, execSync: defaultExecSync \}\)\s[^}]*return reading\s*\},\s*\(line\) => process\.stderr\.write\(`\[bgos\] \$\{line\}\\n`\),?\s*\)/
  assert.ok(wiring.test(server), 'agentClaudePid is wired with the daemon log')
})
