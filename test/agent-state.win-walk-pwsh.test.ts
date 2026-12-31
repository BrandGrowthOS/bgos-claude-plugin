/**
 * The Windows claude ancestor walk, run for real by PowerShell, over a faked
 * native layer.
 *
 * lib/agent-state.ts win32AncestryCommand is a PowerShell walk over a small
 * C# class (HoaiAncestry: Snap, one Toolhelp snapshot; Hop, one OpenProcess
 * per hop). Here pwsh runs the walk exactly as the product builds it, with
 * only that class swapped for one that answers from a fixture: no test lists
 * or opens a real process. What is under test is the PowerShell itself: its
 * stop rules, what it prints, and that every failure exits 1 with nothing on
 * stdout. A last test compiles the real C# with Add-Type and, off Windows,
 * watches the snapshot call fail closed.
 *
 * Skipped where pwsh is not installed. Every pwsh call starts at once, in
 * parallel, so the file costs about one PowerShell start and compile.
 *
 * Run: npx tsx --test test/agent-state.win-walk-pwsh.test.ts
 */
import { execFile, spawnSync } from 'node:child_process'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import * as agentState from '../lib/agent-state.ts'
import { WIN32_PROCESS_SCRIPT } from '../lib/process-tree.mjs'

const PWSH = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], { timeout: 60_000 }).status === 0
const skip = PWSH ? false : 'pwsh is not installed'

const T0 = 1_700_000_000_000
type Proc = { pid: number; ppid: number; name: string; created: number; command: string | null }
const proc = (pid: number, ppid: number, name: string, command: string | null = null, created = T0 - (100_000 - pid)): Proc => ({ pid, ppid, name, created, command })

const DAEMON = proc(29760, 29736, 'bun.exe', 'C:\\Users\\u\\.bun\\bin\\bun.exe C:/Users/u/.claude/plugins/cache/hoai/hoai/0.91.22/server.ts')
const LAUNCH = proc(29736, 29700, 'node.exe', 'node C:/Users/u/.claude/plugins/cache/hoai/hoai/0.91.22/bin/bgos-launch.mjs')
const CLAUDE = proc(29700, 29600, 'claude.exe', '"C:\\Users\\u\\.local\\bin\\claude.exe" --dangerously-load-development-channels server:bgos')
const ABOVE = [proc(29600, 29500, 'wsl.exe'), proc(29500, 29400, 'powershell.exe'), proc(29400, 29300, 'explorer.exe')]
const NPM = proc(29700, 29650, 'node.exe', '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js" --resume x')
const SHIM = proc(29650, 29600, 'cmd.exe', 'C:\\WINDOWS\\system32\\cmd.exe /d /s /c "claude --resume x"')

type Quirks = { gone?: number[]; denied?: number[]; commandDenied?: number[]; invalidSnapshot?: boolean }

/**
 * A HoaiAncestry with the real one's shape that answers from `table`. Written
 * as the real one is: no single quote, and ~ for every double quote (the
 * product script turns ~ into one before Add-Type). Strings travel as base64
 * so no fixture text needs escaping. Hop logs each open to stderr.
 */
function fakeNative(table: Proc[], quirks: Quirks): string {
  const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64')
  const snap = quirks.invalidSnapshot
    ? 'throw new Win32Exception(6);'
    : [
        'Dictionary<long, object[]> m = new Dictionary<long, object[]>();',
        ...table.map((p) => `m[${p.pid}L] = new object[] { ${p.ppid}L, D(~${b64(p.name)}~) };`),
        'return m;',
      ].join(' ')
  const hops = table.map((p) => {
    if (quirks.gone?.includes(p.pid)) return `if (pid == ${p.pid}L) return null;`
    if (quirks.denied?.includes(p.pid)) return `if (pid == ${p.pid}L) throw new Win32Exception(5);`
    const command = p.command === null ? 'String.Empty' : `D(~${b64(p.command)}~)`
    const refuse = quirks.commandDenied?.includes(p.pid) ? 'if (wantCommand) throw new Win32Exception(5); ' : ''
    return `if (pid == ${p.pid}L) { ${refuse}return new object[] { ${p.created}L, wantCommand ? ${command} : null }; }`
  })
  return [
    'using System; using System.Collections.Generic; using System.ComponentModel; using System.Text;',
    'public static class HoaiAncestry {',
    'static string D(string b) { return Encoding.UTF8.GetString(Convert.FromBase64String(b)); }',
    `public static Dictionary<long, object[]> Snap() { ${snap} }`,
    'public static object[] Hop(long pid, bool wantCommand) {',
    'Console.Error.WriteLine(~open ~ + pid + (wantCommand ? ~ command~ : ~~));',
    ...hops,
    'return null;',
    '}',
    '}',
  ].join(' ')
}

type Run = { code: number; stdout: string; stderr: string }

function pwsh(script: string): Promise<Run> {
  return new Promise((resolve) => {
    execFile('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 120_000 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

/** The product's script for `ownPid`, its C# swapped for fakeNative. */
function walk(ownPid: number, table: Proc[], quirks: Quirks = {}): Promise<Run> {
  if (!PWSH) return Promise.resolve({ code: -1, stdout: '', stderr: '' })
  const script = agentState.win32AncestryCommand(ownPid)!.args[3]!
  let swapped = 0
  const faked = script.replace(/\$src = '[^']*'\.Replace\(/, () => {
    swapped += 1
    return `$src = '${fakeNative(table, quirks)}'.Replace(`
  })
  assert.equal(swapped, 1, 'the C# is one single quoted string')
  return pwsh(faked)
}

const printed = (run: Run) => (JSON.parse(run.stdout) as Array<{ ProcessId: number }>).map((row) => row.ProcessId)
const opened = (run: Run) => [...run.stderr.matchAll(/^open (\d+)( command)?$/gm)].map((m) => `${m[1]}${m[2] ?? ''}`)
const reading = (ownPid: number, run: Run) => agentState.readClaudeAncestorWin32(ownPid, () => ({ code: run.code, stdout: run.stdout }))

// Every scenario starts now, in parallel; each test awaits its own.
const runs = {
  native: walk(DAEMON.pid, [DAEMON, LAUNCH, CLAUDE, ...ABOVE]),
  npm: walk(DAEMON.pid, [DAEMON, { ...LAUNCH, ppid: NPM.pid }, NPM, SHIM, ...ABOVE]),
  orphan: walk(DAEMON.pid, [DAEMON, LAUNCH, ...ABOVE]),
  goneAtOpen: walk(DAEMON.pid, [DAEMON, LAUNCH, CLAUDE, ...ABOVE], { gone: [CLAUDE.pid] }),
  reusedClaude: walk(DAEMON.pid, [DAEMON, LAUNCH, { ...CLAUDE, created: LAUNCH.created + 60_000 }, ...ABOVE]),
  reusedShell: walk(DAEMON.pid, [DAEMON, LAUNCH, proc(29700, 29600, 'cmd.exe', null, LAUNCH.created + 60_000), { ...ABOVE[0]!, name: 'claude.exe' }, ...ABOVE.slice(1)]),
  self: walk(CLAUDE.pid, [CLAUDE, ...ABOVE]),
  denied: walk(DAEMON.pid, [DAEMON, LAUNCH, CLAUDE, ...ABOVE], { denied: [LAUNCH.pid] }),
  commandDenied: walk(DAEMON.pid, [DAEMON, LAUNCH, CLAUDE, ...ABOVE], { commandDenied: [LAUNCH.pid] }),
  invalidSnapshot: walk(DAEMON.pid, [DAEMON, LAUNCH, CLAUDE], { invalidSnapshot: true }),
  // The real C#, compiled; off Windows its snapshot call cannot work.
  real: PWSH && process.platform !== 'win32' ? pwsh(agentState.win32AncestryCommand(DAEMON.pid)!.args[3]!) : Promise.resolve(null),
}

test('pwsh: the walk prints the chain up to the first claude, opening each hop once and reading only a node command line', { skip }, async () => {
  const run = await runs.native
  assert.equal(run.code, 0, run.stderr)
  assert.deepEqual(printed(run), [DAEMON.pid, LAUNCH.pid, CLAUDE.pid])
  assert.deepEqual(opened(run), [`${DAEMON.pid}`, `${LAUNCH.pid} command`, `${CLAUDE.pid}`])
  const rows = JSON.parse(run.stdout)
  assert.deepEqual(rows[0], { ProcessId: DAEMON.pid, ParentProcessId: DAEMON.ppid, Name: 'bun.exe', CreationDate: DAEMON.created, CommandLine: null }, 'round 1 JSON')
  assert.equal(rows[1].CommandLine, LAUNCH.command)
  assert.deepEqual(reading(DAEMON.pid, run), { readable: true, pid: CLAUDE.pid, startedAtMs: CLAUDE.created })
})

test('pwsh: an npm claude (node running cli.js) stops the walk by its command line', { skip }, async () => {
  const run = await runs.npm
  assert.equal(run.code, 0, run.stderr)
  assert.deepEqual(printed(run), [DAEMON.pid, LAUNCH.pid, NPM.pid])
  assert.deepEqual(reading(DAEMON.pid, run), { readable: true, pid: NPM.pid, startedAtMs: NPM.created })
})

// The claude stamp (lib/claude-stamp.mjs) matches on pid AND start, exactly. On Windows the daemon's side
// is the walk's FILETIME, the watcher's side is the listing's CreationDate: a start the two cut differently
// would leave every claude unstamped. Both product expressions run here on the same creation times.
test("pwsh: the walk's start and the watcher's listing start are the same ms for one creation time", { skip }, async () => {
  const toMs = /long ms = [^;]+;/.exec(agentState.win32AncestryCommand(DAEMON.pid)!.args[3]!)?.[0]
  const listed = /CreationDate = (\$\(if .*? else \{ \$null \}\));/.exec(WIN32_PROCESS_SCRIPT)?.[1]
  assert.ok(toMs && listed, 'both product expressions are found')
  // FILETIMEs (100 ns ticks) just above, just below and between whole ms: rounding either side would show.
  const base = (BigInt(T0) + 11_644_473_600_000n) * 10_000n
  const ticks = [0n, 1n, 4_999n, 5_000n, 5_001n, 9_994n, 9_995n, 9_999n].map((t) => base + t)
  const run = await pwsh(
    [
      "$ErrorActionPreference = 'Stop';",
      `Add-Type -TypeDefinition 'public static class HoaiMs { public static long Of(long created) { ${toMs} return ms; } }';`,
      `$out = foreach ($ft in ${ticks.map((t) => `[int64]${t}`).join(',')}) {`,
      // A CIM date carries whole microseconds, in local time.
      '[pscustomobject]@{ CreationDate = [datetime]::FromFileTime($ft - ($ft % 10)) } | ForEach-Object {',
      `[pscustomobject]@{ walk = [HoaiMs]::Of($ft); listed = ${listed} } } };`,
      'ConvertTo-Json -Compress -InputObject @($out)',
    ].join(' '),
  )
  assert.equal(run.code, 0, run.stderr)
  assert.deepEqual(JSON.parse(run.stdout), ticks.map(() => ({ walk: T0, listed: T0 })))
})

test('pwsh: a pid gone mid walk ends the chain and the call still answers', { skip }, async () => {
  const orphan = await runs.orphan
  assert.equal(orphan.code, 0, orphan.stderr)
  assert.deepEqual(printed(orphan), [DAEMON.pid, LAUNCH.pid], 'not in the snapshot')
  assert.deepEqual(reading(DAEMON.pid, orphan), { readable: true, pid: null })
  const late = await runs.goneAtOpen
  assert.equal(late.code, 0, late.stderr)
  assert.deepEqual(printed(late), [DAEMON.pid, LAUNCH.pid], 'gone by the time it was opened: never printed')
  assert.deepEqual(reading(DAEMON.pid, late), { readable: true, pid: null })
})

test('pwsh: a parent created after its child ends the walk there', { skip }, async () => {
  const claude = await runs.reusedClaude
  assert.equal(claude.code, 0, claude.stderr)
  assert.deepEqual(reading(DAEMON.pid, claude), { readable: true, pid: null }, 'a reused pid named claude is refused')
  const shell = await runs.reusedShell
  assert.equal(shell.code, 0, shell.stderr)
  assert.deepEqual(printed(shell), [DAEMON.pid, LAUNCH.pid, 29700], 'stops at the reused pid')
  assert.ok(!opened(shell).includes('29600'), 'the claude above it is never opened')
  assert.deepEqual(reading(DAEMON.pid, shell), { readable: true, pid: null })
})

test('pwsh: self is excluded, the walk goes on past a process that is itself a claude', { skip }, async () => {
  const run = await runs.self
  assert.equal(run.code, 0, run.stderr)
  assert.deepEqual(printed(run), [CLAUDE.pid, ...ABOVE.map((p) => p.pid)])
  assert.deepEqual(reading(CLAUDE.pid, run), { readable: true, pid: null })
})

test('pwsh: access denied on a hop, or on a node command line, exits 1 with nothing printed', { skip }, async () => {
  for (const run of [await runs.denied, await runs.commandDenied]) {
    assert.equal(run.code, 1, run.stderr)
    assert.equal(run.stdout.trim(), '')
    // Win32Exception(5): its text is the platform's own for error 5.
    assert.match(run.stderr, /Exception calling .Hop./, 'the refusal came out of Hop, and was not swallowed')
    assert.deepEqual(reading(DAEMON.pid, run), { readable: false })
  }
})

test('pwsh: an invalid snapshot handle exits 1 with nothing printed', { skip }, async () => {
  const run = await runs.invalidSnapshot
  assert.equal(run.code, 1, run.stderr)
  assert.equal(run.stdout.trim(), '')
  assert.ok(!/open \d+/.test(run.stderr), 'no hop is opened')
  assert.deepEqual(reading(DAEMON.pid, run), { readable: false })
})

test('pwsh: the real C# compiles, and off Windows its snapshot call fails closed', { skip: skip || (process.platform === 'win32' ? 'would list real processes' : false) }, async () => {
  const run = (await runs.real)!
  assert.equal(run.code, 1)
  assert.equal(run.stdout.trim(), '')
  assert.ok(!/error CS\d+/.test(run.stderr), `compiled: ${run.stderr}`)
  assert.match(run.stderr, /Snap/, 'it failed at the snapshot call, after Add-Type')
  assert.deepEqual(reading(DAEMON.pid, run), { readable: false })
})
