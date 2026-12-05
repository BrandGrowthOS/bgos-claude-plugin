/**
 * The claude ancestor on a Windows PC where listing every process is slow.
 *
 * The daemon signs every browser turn with the pid of the claude it serves
 * (lib/private-turn.mjs publishPrivateContext: live only with a claudePid), and
 * finds that pid once by walking its own parents (lib/agent-state.ts
 * readClaudeAncestorWin32). The walk used to be ONE PowerShell call that read
 * the whole Win32_Process table, CommandLine included, and walked it in memory.
 * On a busy PC that listing alone takes about 13 s, past the exec cap on every
 * try, so claudePid stayed null and every browser call answered "sender could
 * not be verified". The walk now reads one process per hop, by its key, and
 * stops at the first claude: a few reads of one process each.
 *
 * Every exec here is faked and timed on a virtual clock: no test lists real
 * processes, and no test waits 13 s.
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

const T0 = Date.parse('2026-10-15T19:00:00.000Z')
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
const DAEMON = proc(29760, 29736, 'bun.exe', 'C:\\Users\\u\\.bun\\bin\\bun.exe C:/Users/u/.claude/plugins/cache/hoai/hoai/0.91.20/server.ts')
const LAUNCH = proc(29736, 29700, 'node.exe', 'node C:/Users/u/.claude/plugins/cache/hoai/hoai/0.91.20/bin/bgos-launch.mjs C:/Users/u/.claude/plugins/cache/hoai/hoai/0.91.20/server.ts')
const CLAUDE = proc(29700, 29600, 'claude.exe', '"C:\\Users\\u\\.local\\bin\\claude.exe" --dangerously-load-development-channels server:bgos')
const ABOVE = [proc(29600, 29500, 'wsl.exe'), proc(29500, 29400, 'wsl.exe'), proc(29400, 29300, 'powershell.exe'), proc(29300, 29200, 'svchost.exe'), proc(29200, 29100, 'services.exe'), proc(29100, 29000, 'wininit.exe')]
// A busy PC: the chain plus a few hundred unrelated processes, which is what
// a full listing pays for and a per hop read never touches.
const NOISE = Array.from({ length: 400 }, (_, i) => proc(40_000 + i, 29300, 'chrome.exe', `chrome.exe --type=renderer --id=${i}`))
const TABLE = [DAEMON, LAUNCH, CLAUDE, ...ABOVE, ...NOISE]

// What defaultExecSync (lib/service-supervision.mjs) returns when execFileSync
// kills a child at its timeout: status null reads as code 1, and stdout is
// whatever the child had written, which is nothing before ConvertTo-Json.
const TIMED_OUT = { code: 1, stdout: '' }
const DEFAULT_CAP_MS = 5000

const FAKE_CLI_RE = /[\\/]@anthropic-ai[\\/]claude-code[\\/]cli\.m?js(?=["'\s]|$)/i
const fakeIsClaude = (p: Proc) => /^claude(\.exe)?$/i.test(p.Name) || (/^node(\.exe)?$/i.test(p.Name) && FAKE_CLI_RE.test(String(p.CommandLine ?? '')))

/**
 * A faked powershell.exe with the cost shape measured on the busy PC: starting
 * powershell.exe ~300 ms, any Get-CimInstance that lists or filters the
 * Win32_Process table ~13 s (the provider builds every process, CommandLine
 * included), and a read of ONE process by its key a few ms. Over the cap the
 * call answers as defaultExecSync does on a timeout. The fake decides only
 * what a script costs and prints what the walk it describes would print:
 * from the pid the script starts at, one process per hop, up to the first
 * claude (the script's own stop), a missing pid, or a process that is its own
 * parent. A table script prints the whole chain, as the old one did.
 */
function busyWindows(table: Proc[], opts: { startupMs?: number; fullListingMs?: number; perHopMs?: number } = {}) {
  const startupMs = opts.startupMs ?? 300
  const fullListingMs = opts.fullListingMs ?? 13_000
  const perHopMs = opts.perHopMs ?? 15
  const byPid = new Map(table.map((p) => [p.ProcessId, p]))
  const spent: number[] = []
  const caps: number[] = []
  const exec = (file: string, args: string[], execOpts?: { timeoutMs?: number }) => {
    assert.equal(file, 'powershell.exe')
    const script = String(args[args.length - 1] ?? '')
    const start = /^\$p = (\d+);/.exec(script)
    assert.ok(start, 'the script starts at one pid')
    const cimCalls = script.match(/Get-CimInstance\b[^;]*/g) ?? []
    const tableCalls = cimCalls.filter((call) => !/^Get-CimInstance -InputObject \$k\b/.test(call))
    const hopReads = cimCalls.length - tableCalls.length
    const chain: Proc[] = []
    let pid = Number(start[1])
    for (let i = 0; i < 64 && pid > 0; i++) {
      const p = byPid.get(pid)
      if (!p) break
      chain.push(p)
      if (hopReads > 0 && i > 0 && fakeIsClaude(p)) break
      if (p.ParentProcessId === p.ProcessId) break
      pid = p.ParentProcessId
    }
    const ms = startupMs + fullListingMs * tableCalls.length + perHopMs * hopReads * chain.length
    const cap = execOpts?.timeoutMs ?? DEFAULT_CAP_MS
    spent.push(ms)
    caps.push(cap)
    if (ms > cap) return TIMED_OUT
    return { code: 0, stdout: JSON.stringify(chain) }
  }
  return { exec, spent, caps }
}

// The script that was replaced, kept here so the fake's cost shape is pinned
// against it: one table read, walked in PowerShell.
const OLD_TABLE_SCRIPT = (pid: number) =>
  `$p = ${pid}; $all = @{}; Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate,CommandLine -ErrorAction Stop | ForEach-Object { $all[[int64]$_.ProcessId] = $_ }; ConvertTo-Json -Compress -InputObject $out`

test('the fake is the busy PC: a full listing costs about 13 s and is killed at any cap under that', () => {
  const { exec, spent } = busyWindows(TABLE)
  assert.deepEqual(exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', OLD_TABLE_SCRIPT(DAEMON.ProcessId)]), TIMED_OUT)
  assert.deepEqual(exec('powershell.exe', ['-Command', OLD_TABLE_SCRIPT(DAEMON.ProcessId)], { timeoutMs: agentState.WIN32_ANCESTRY_EXEC_TIMEOUT_MS }), TIMED_OUT)
  assert.ok(spent.every((ms) => ms >= 13_000), `${spent.join(', ')} ms`)
})

test('busy PC: the per hop walk finds the claude pid, well inside its cap', () => {
  const { exec, spent, caps } = busyWindows(TABLE)
  assert.deepEqual(agentState.readClaudeAncestorWin32(DAEMON.ProcessId, exec), { readable: true, pid: CLAUDE.ProcessId })
  assert.equal(spent.length, 1, 'one PowerShell call')
  assert.equal(caps[0], agentState.WIN32_ANCESTRY_EXEC_TIMEOUT_MS, 'the call carries the ancestry cap')
  // The daemon, the launcher and the claude: three reads of one process each.
  assert.ok(spent[0]! < 1000, `the walk costs ${spent[0]} ms`)
  assert.ok(spent[0]! * 4 < agentState.WIN32_ANCESTRY_EXEC_TIMEOUT_MS, 'well under the cap')
})

test('busy PC: an npm claude (node running cli.js) under a cmd.exe shim is found the same way', () => {
  const npm = proc(29700, 29650, 'node.exe', '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js" --resume x')
  const shim = proc(29650, 29600, 'cmd.exe', 'C:\\WINDOWS\\system32\\cmd.exe /d /s /c "claude --resume x"')
  const { exec, spent } = busyWindows([DAEMON, LAUNCH, npm, shim, ...ABOVE, ...NOISE])
  assert.deepEqual(agentState.readClaudeAncestorWin32(DAEMON.ProcessId, exec), { readable: true, pid: npm.ProcessId })
  assert.ok(spent[0]! < 1000)
})

test('the ancestry script reads one process per hop by its key and never lists the table', () => {
  const cmd = agentState.win32AncestryCommand(DAEMON.ProcessId)!
  assert.equal(cmd.file, 'powershell.exe')
  assert.deepEqual(cmd.args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command'])
  const script = cmd.args[3]!
  assert.match(script, /^\$p = 29760;/, 'starts at this process')
  const cim = script.match(/Get-CimInstance\b[^;]*/g) ?? []
  assert.equal(cim.length, 1, 'one CIM read in the script')
  assert.match(cim[0]!, /^Get-CimInstance -InputObject \$k -ErrorAction Stop/, 'a read of one instance, by its key')
  assert.ok(!/Get-CimInstance\s+(-ClassName\s+)?Win32_Process/.test(script), 'no table query, filtered or not')
  assert.ok(script.indexOf('for (') < script.indexOf('Get-CimInstance'), 'the read is inside the walk')
  assert.match(script, /New-CimInstance -ClassName Win32_Process -Namespace root\/cimv2 -Property @\{ Handle = \[string\]\$p \} -Key Handle -ClientOnly/)
  assert.match(script, /\$i -lt 64/, 'bounded at 64 links')
  assert.match(script, /\$p = \[int64\]\$x\.ParentProcessId/, 'follows ParentProcessId')
  // Only the fields the walk checks leave PowerShell; CommandLine only for a
  // node, the one image whose command line says whether it is a claude.
  assert.match(script, /ProcessId = \[int64\]\$x\.ProcessId; ParentProcessId = \[int64\]\$x\.ParentProcessId; Name = \$n; CreationDate = \$c; CommandLine = \$l/)
  assert.match(script, /\$l = \$\(if \(\$n -match '\^node\(\\\.exe\)\?\$'\) \{ \[string\]\$x\.CommandLine \} else \{ \$null \}\)/)
  // Stops at the first claude, self excluded, so the walk is a few hops.
  assert.match(script, /if \(\$i -gt 0 -and \(\$n -match '\^claude\(\\\.exe\)\?\$' -or \$l -match '/)
  // A pid that is gone ends the walk; any other CIM error ends the call non-zero.
  assert.match(script, /catch \{ if \(\$_\.CategoryInfo\.Category -eq 'ObjectNotFound'\) \{ break \}; throw \}/)
  assert.ok(!script.includes('"'), 'no double quote (Node escapes one on the Windows command line)')
  assert.equal(agentState.win32AncestryCommand(0), null)
  assert.equal(agentState.win32AncestryCommand(Number.NaN), null)
})

test('a reused pid with a later start time is refused: read, and no claude', () => {
  // The daemon's real parent died and a claude.exe started later took its pid.
  const stranger = { ...CLAUDE, ProcessId: LAUNCH.ParentProcessId, CreationDate: LAUNCH.CreationDate! + 60_000 }
  const { exec } = busyWindows([DAEMON, LAUNCH, stranger, ...ABOVE])
  assert.deepEqual(agentState.readClaudeAncestorWin32(DAEMON.ProcessId, exec), { readable: true, pid: null })
  // The same chain with an honest start time is the claude.
  assert.deepEqual(agentState.readClaudeAncestorWin32(DAEMON.ProcessId, busyWindows([DAEMON, LAUNCH, CLAUDE, ...ABOVE]).exec), { readable: true, pid: CLAUDE.ProcessId })
  // A name that only looks like claude is not one.
  const tail = { ...CLAUDE, Name: 'node.exe', CommandLine: 'node C:/tools/claude-log-tail.js' }
  assert.deepEqual(agentState.readClaudeAncestorWin32(DAEMON.ProcessId, busyWindows([DAEMON, LAUNCH, tail, ...ABOVE]).exec), { readable: true, pid: null })
})

test('a timeout fails closed: unreadable, no pid, and the browser turn is not signed', () => {
  // A PC so slow that even the per hop walk runs past the cap.
  const { exec } = busyWindows(TABLE, { startupMs: agentState.WIN32_ANCESTRY_EXEC_TIMEOUT_MS + 1 })
  assert.deepEqual(agentState.readClaudeAncestorWin32(DAEMON.ProcessId, exec), { readable: false })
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

test('one timed out try does not poison the rest: retried with backoff, logged once, then found and kept', () => {
  let now = T0
  let calls = 0
  const lines: string[] = []
  const slow = busyWindows(TABLE, { startupMs: agentState.WIN32_ANCESTRY_EXEC_TIMEOUT_MS + 1 }).exec
  const fast = busyWindows(TABLE).exec
  const get = agentState.memoizeAncestorReading(
    ABSENT_HOLD_MS,
    UNREADABLE_RETRY_MS,
    () => now,
    () =>
      agentState.readClaudeAncestor({
        platform: 'win32',
        ownPid: DAEMON.ProcessId,
        execSync: (file, args, opts) => (calls++ < 3 ? slow : fast)(file, args, opts),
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
  const wiring = /const agentClaudePid = memoizeAncestorReading\(\s*CLAUDE_ANCESTOR_RETRY_MS,\s*CLAUDE_ANCESTOR_UNREADABLE_RETRY_MS,\s*Date\.now,\s*\(\) => readClaudeAncestor\(\{ platform: process\.platform, ownPid: process\.pid, execSync: defaultExecSync \}\),\s*\(line\) => process\.stderr\.write\(`\[bgos\] \$\{line\}\\n`\),?\s*\)/
  assert.ok(wiring.test(server), 'agentClaudePid is wired with the daemon log')
})
