/**
 * lib/process-tree.mjs: the process table the keep-alive sweep reads to find an
 * agent's claude and its background jobs (design 6, finding 9). Every OS call
 * goes through an injected exec; the parsers are pinned on fixtures captured in
 * the formats the real tools print:
 *
 *   posix   ps pid=,ppid=,lstart=,command= (darwin -a -x -ww, linux -e -ww, LC_ALL=C)
 *   win32   PowerShell Get-CimInstance Win32_Process as compressed JSON
 *   cwd     lsof -a -d cwd -p <pids> -Fn (darwin), readlink /proc/<pid>/cwd (linux),
 *           none on win32
 *
 * A listing that cannot be fully parsed is UNREADABLE (null), never partial: a
 * skipped line could be the background job the safe moment must see.
 *
 * Run: npx tsx --test test/process-tree.test.ts
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  claudeCandidates,
  descendantsOf,
  findAgentClaudePids,
  findClaudePidsByCwd,
  nearestClaudeAncestor,
  parseCgroupProcs,
  parseSystemctlShow,
  strayCgroupMembers,
  isClaudeCommand,
  listProcesses,
  parseLsofCwd,
  parsePsOutput,
  parseWin32ProcessJson,
  psCommand,
  FOLDERS_AGAIN_TIMEOUT_MS,
  readFoldersTwice,
  readProcessCwds,
  win32ProcessCommand,
} from '../lib/process-tree.mjs'

const PS_FIXTURE = [
  '    1     0     0 Mon Oct  5 08:00:00 2026 /sbin/launchd',
  ' 4100     1   501 Tue Oct  6 17:59:58 2026 tmux new-session -d -s hoai-912',
  ' 4200  4100   501 Tue Oct  6 18:00:00 2026 claude --dangerously-skip-permissions --dangerously-load-development-channels plugin:hoai@hoai',
  ' 4242  4200   501 Tue Oct  6 18:00:05 2026 node /Users/kc/.claude/plugins/cache/hoai/hoai/0.62.0/server.ts',
  " 4300  4200   501 Tue Oct  6 18:30:00 2026 /bin/zsh -c source /Users/kc/.claude/shell-snapshots/snapshot-zsh-1759777000-abc.sh && eval 'tail -f /tmp/x.log' < /dev/null",
  ' 4301  4300   501 Tue Oct  6 18:30:01 2026 tail -f /tmp/x.log',
  ' 5000     1   502 Tue Oct  6 17:00:00 2026 /Users/kc/.local/bin/claude',
  ' 5001  5000   502 Tue Oct  6 17:00:01 2026 ',
  '',
].join('\n')

function recordingExec(answers: Record<string, { code: number; stdout: string }>) {
  const calls: Array<{ file: string; args: string[]; opts: any }> = []
  const exec = async (file: string, args: readonly string[], opts: any = {}) => {
    calls.push({ file, args: [...args], opts })
    const key = `${file} ${args.join(' ')}`
    const hit = Object.entries(answers).find(([prefix]) => key.startsWith(prefix))
    const answer = hit ? hit[1] : { code: 1, stdout: '' }
    return { code: answer.code, stdout: answer.stdout, stderr: '', error: null, timedOut: false }
  }
  return { calls, exec }
}

test('psCommand: one ps listing per platform, owner uid and start time included, wide so commands are never cut', () => {
  assert.deepEqual(psCommand('darwin'), { file: 'ps', args: ['-a', '-x', '-ww', '-o', 'pid=,ppid=,uid=,lstart=,command='] })
  // On linux -e is "every process"; on darwin -e means "show the environment", hence -a -x there.
  assert.deepEqual(psCommand('linux'), { file: 'ps', args: ['-e', '-ww', '-o', 'pid=,ppid=,uid=,lstart=,args='] })
})

test('parsePsOutput: pid, ppid, local start time and the full command line', () => {
  const rows = parsePsOutput(PS_FIXTURE)!
  assert.equal(rows.length, 8)
  assert.deepEqual(rows[2], {
    pid: 4200,
    ppid: 4100,
    uid: 501,
    startedAtMs: new Date(2026, 9, 6, 18, 0, 0).getTime(),
    command: 'claude --dangerously-skip-permissions --dangerously-load-development-channels plugin:hoai@hoai',
  })
  assert.equal(rows[4]!.command.includes('shell-snapshots/snapshot-zsh'), true)
  assert.equal(rows[0]!.startedAtMs, new Date(2026, 9, 5, 8, 0, 0).getTime())
  assert.equal(rows[7]!.command, '', 'a process with an empty command line is still a row')
})

test('parsePsOutput: any line that does not parse makes the whole listing unreadable (fail closed); empty is unreadable', () => {
  assert.equal(parsePsOutput(`${PS_FIXTURE}\nthis is not a ps line\n`), null)
  assert.equal(parsePsOutput(''), null)
  assert.equal(parsePsOutput('   \n'), null)
  // An unparseable start time is tolerated (the row stays, its time is unknown).
  const odd = parsePsOutput(' 7 1 501 Xyz Abc 99 99:99:99 2026 claude')!
  assert.deepEqual(odd, [{ pid: 7, ppid: 1, uid: 501, startedAtMs: null, command: 'claude' }])
  // The old four-column shape (no uid) is not this listing: unreadable, never misparsed.
  assert.equal(parsePsOutput(' 7 1 Tue Oct  6 18:00:00 2026 claude'), null)
})

test('win32: Get-CimInstance Win32_Process as JSON with ProcessId, ParentProcessId, CreationDate, CommandLine', () => {
  const cmd = win32ProcessCommand()
  assert.equal(cmd.file, 'powershell.exe')
  assert.deepEqual(cmd.args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command'])
  const script = cmd.args[3]!
  for (const part of ['Get-CimInstance Win32_Process', 'ProcessId', 'ParentProcessId', 'CreationDate', 'CommandLine', 'ToUnixTimeMilliseconds', 'ConvertTo-Json -Compress']) {
    assert.ok(script.includes(part), `the script names ${part}`)
  }
  const rows = parseWin32ProcessJson(
    JSON.stringify([
      { ProcessId: 4, ParentProcessId: 0, CreationDate: null, CommandLine: null },
      { ProcessId: 900, ParentProcessId: 4, CreationDate: 1759773600000, CommandLine: '"C:\\Users\\kc\\.local\\bin\\claude.exe" --x' },
      { ProcessId: 901, ParentProcessId: 900, CreationDate: '/Date(1759773605000)/', CommandLine: 'bash.exe -c source C:\\Users\\kc\\.claude\\shell-snapshots\\snapshot-bash-1.sh' },
      { ProcessId: 902, ParentProcessId: 900, CreationDate: '2026-10-06T18:00:10.000Z', CommandLine: 'node server.ts' },
    ]),
  )!
  assert.deepEqual(rows, [
    { pid: 4, ppid: 0, uid: null, startedAtMs: null, command: '' },
    { pid: 900, ppid: 4, uid: null, startedAtMs: 1759773600000, command: '"C:\\Users\\kc\\.local\\bin\\claude.exe" --x' },
    { pid: 901, ppid: 900, uid: null, startedAtMs: 1759773605000, command: 'bash.exe -c source C:\\Users\\kc\\.claude\\shell-snapshots\\snapshot-bash-1.sh' },
    { pid: 902, ppid: 900, uid: null, startedAtMs: Date.parse('2026-10-06T18:00:10.000Z'), command: 'node server.ts' },
  ])
  // ConvertTo-Json prints a lone object (not an array) when there is one process.
  assert.equal(parseWin32ProcessJson(JSON.stringify({ ProcessId: 5, ParentProcessId: 1, CreationDate: null, CommandLine: 'x' }))!.length, 1)
  for (const junk of ['', '{', '[]', JSON.stringify([{ ParentProcessId: 1 }]), JSON.stringify([{ ProcessId: 'x', ParentProcessId: 1 }])]) {
    assert.equal(parseWin32ProcessJson(junk), null, junk)
  }
})

test('listProcesses: posix runs ps under LC_ALL=C (English month names); a failed or unparseable ps is ok:false', async () => {
  const good = recordingExec({ 'ps -a -x -ww': { code: 0, stdout: PS_FIXTURE } })
  const res = await listProcesses({ platform: 'darwin', exec: good.exec, env: { PATH: '/usr/bin', LANG: 'de_DE.UTF-8' } })
  assert.equal(res.ok, true)
  assert.equal(res.processes!.length, 8)
  assert.equal(good.calls.length, 1)
  assert.equal(good.calls[0]!.opts.env.LC_ALL, 'C')
  assert.equal(good.calls[0]!.opts.env.PATH, '/usr/bin')
  const failed = recordingExec({ 'ps ': { code: 1, stdout: '' } })
  assert.deepEqual(await listProcesses({ platform: 'linux', exec: failed.exec, env: {} }), { ok: false, error: 'ps_failed:1' })
  const junk = recordingExec({ 'ps ': { code: 0, stdout: 'garbage' } })
  assert.deepEqual(await listProcesses({ platform: 'linux', exec: junk.exec, env: {} }), { ok: false, error: 'ps_unparseable' })
  const win = recordingExec({ 'powershell.exe': { code: 0, stdout: JSON.stringify({ ProcessId: 5, ParentProcessId: 1, CreationDate: null, CommandLine: 'x' }) } })
  const winRes = await listProcesses({ platform: 'win32', exec: win.exec, env: {} })
  assert.equal(winRes.ok, true)
  assert.equal(win.calls[0]!.file, 'powershell.exe')
})

test('descendantsOf: every process below the root (children of children), never the root, cycle safe', () => {
  const rows = parsePsOutput(PS_FIXTURE)!
  assert.deepEqual(
    descendantsOf(rows, 4200).map((p) => p.pid).sort(),
    [4242, 4300, 4301],
  )
  assert.deepEqual(descendantsOf(rows, 4301), [])
  const loop = [
    { pid: 10, ppid: 11, uid: null, startedAtMs: null, command: 'a' },
    { pid: 11, ppid: 10, uid: null, startedAtMs: null, command: 'b' },
  ]
  assert.deepEqual(descendantsOf(loop, 10).map((p) => p.pid), [11])
})

test('isClaudeCommand: the native binary by basename (posix or win32), the node-hosted cli.js; nothing that merely mentions claude', () => {
  const yes = [
    'claude',
    'claude --dangerously-skip-permissions',
    '/Users/kc/.local/bin/claude --resume 8c1f',
    '"C:\\Users\\kc\\.local\\bin\\claude.exe" --x',
    'C:\\Users\\kc\\.local\\bin\\claude.exe',
    'node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js --x',
    // win32 quotes the script path: the closing quote is not part of the name.
    '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\kc\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js" --x',
  ]
  const no = [
    'node /Users/kc/.claude/plugins/cache/hoai/hoai/0.62.0/server.ts',
    'tail -f /Users/kc/.claude/claude.log',
    'claude-helper --x',
    'vim claude',
    '',
  ]
  for (const c of yes) assert.equal(isClaudeCommand(c), true, c)
  for (const c of no) assert.equal(isClaudeCommand(c), false, c)
  assert.deepEqual(claudeCandidates(parsePsOutput(PS_FIXTURE)!).map((p) => p.pid), [4200, 5000])
})

test('parseLsofCwd: -Fn blocks (p<pid>, fcwd, n<path>) into pid -> cwd', () => {
  const out = 'p4200\nfcwd\nn/Users/kc/hoai-agents/ava\np5000\nfcwd\nn/Users/kc/projects/other dir\n'
  const map = parseLsofCwd(out)
  assert.equal(map.get(4200), '/Users/kc/hoai-agents/ava')
  assert.equal(map.get(5000), '/Users/kc/projects/other dir')
  assert.equal(parseLsofCwd('').size, 0)
})

test('RESTARTFIX9: readFoldersTwice asks once more for the folders it was not told, under a shorter limit, and names those that still run and stay untold', async () => {
  for (const platform of ['darwin', 'linux']) {
    const calls: Array<{ pids: number[]; timeoutMs: number }> = []
    /** What each question answers, in turn: on Linux one question is one program. */
    const computer = (told: Array<Record<number, string>>) => {
      calls.length = 0
      const asked = new Map<number, number>()
      return async (file: string, args: string[], { timeoutMs }: { timeoutMs: number }) => {
        const pids = file === 'lsof' ? args[args.indexOf('-p') + 1]!.split(',').map(Number) : [Number(args[0]!.split('/')[2])]
        calls.push({ pids, timeoutMs })
        const look = told[asked.get(pids[0]!) ?? 0] ?? {}
        for (const pid of pids) asked.set(pid, (asked.get(pid) ?? 0) + 1)
        const rows = pids.filter((pid) => look[pid] !== undefined)
        const stdout = file === 'lsof' ? rows.map((pid) => `p${pid}\nfcwd\nn${look[pid]}\n`).join('') : rows.map((pid) => `${look[pid]}\n`).join('')
        return { code: rows.length > 0 ? 0 : 1, stdout, stderr: '', timedOut: false, notFound: false }
      }
    }
    const ask = async (told: Array<Record<number, string>>, alive = [5, 6]) => {
      const res = await readFoldersTwice({ platform, exec: computer(told) as any, pids: [5, 6], pidAlive: (pid: number) => alive.includes(pid) })
      return { cwds: Object.fromEntries(res.cwds), untold: res.untold }
    }
    assert.deepEqual(await ask([{ 5: '/a', 6: '/b' }]), { cwds: { 5: '/a', 6: '/b' }, untold: [] }, platform)
    const once = calls.length
    assert.deepEqual(await ask([{}, { 5: '/a', 6: '/b' }]), { cwds: { 5: '/a', 6: '/b' }, untold: [] }, platform)
    assert.equal(calls.length, once * 2, `${platform}: told at once is not asked again`)
    assert.deepEqual(await ask([{ 5: '/a' }, { 6: '/b' }]), { cwds: { 5: '/a', 6: '/b' }, untold: [] }, platform)
    assert.deepEqual(calls.at(-1), { pids: [6], timeoutMs: FOLDERS_AGAIN_TIMEOUT_MS }, platform)
    assert.deepEqual(await ask([{ 5: '/a' }]), { cwds: { 5: '/a' }, untold: [6] }, platform)
    // The second question takes what the caller can spare, read after the first, and none at all without it.
    for (const [spare, asked] of [[4_000, 4_000], [60_000, FOLDERS_AGAIN_TIMEOUT_MS], [999, null], [-5, null]] as Array<[number, number | null]>) {
      const res = await readFoldersTwice({ platform, exec: computer([{ 5: '/a' }, { 6: '/b' }]) as any, pids: [5, 6], pidAlive: () => true, spareMs: () => spare })
      assert.deepEqual(res.untold, asked === null ? [6] : [], `${platform}, ${spare} ms to spare`)
      assert.equal(calls.length, once + (asked === null ? 0 : 1), `${platform}, ${spare} ms to spare`)
      if (asked !== null) assert.equal(calls.at(-1)!.timeoutMs, asked, `${platform}, ${spare} ms to spare`)
    }
    assert.deepEqual(await ask([{ 5: '/a' }], [5]), { cwds: { 5: '/a' }, untold: [] }, `${platform}: ended since, it runs nowhere`)
  }
})

test('readProcessCwds: darwin asks lsof once for every pid; linux reads /proc/<pid>/cwd; a lookup that failed says so (never an empty answer that reads as "elsewhere")', async () => {
  const mac = recordingExec({ lsof: { code: 1, stdout: 'p4200\nfcwd\nn/Users/kc/hoai-agents/ava\n' } })
  const macRes = await readProcessCwds({ platform: 'darwin', exec: mac.exec, pids: [4200, 5000] })
  assert.deepEqual(mac.calls.map((c) => [c.file, ...c.args]), [['lsof', '-a', '-d', 'cwd', '-p', '4200,5000', '-Fn']])
  assert.equal(macRes.ok, true)
  assert.equal(macRes.cwds.get(4200), '/Users/kc/hoai-agents/ava', 'lsof exits 1 when one pid is gone and still prints the rest')
  // Nothing printed at all, a timeout (code null) or a throw: the lookup FAILED.
  for (const [name, answer] of [
    ['lsof exit 1 with no output', { code: 1, stdout: '' }],
    ['lsof timed out', { code: null as any, stdout: '' }],
    ['lsof killed on its timeout after printing part of the answer', { code: null as any, stdout: 'p4200\nfcwd\nn/Users/kc/hoai-agents/ava\n' }],
  ] as const) {
    const res = await readProcessCwds({ platform: 'darwin', exec: recordingExec({ lsof: answer as any }).exec, pids: [4200] })
    assert.equal(res.ok, false, name)
  }
  const throwing = async () => {
    throw new Error('spawn lsof ENOENT')
  }
  assert.equal((await readProcessCwds({ platform: 'darwin', exec: throwing as any, pids: [4200] })).ok, false)
  const linux = recordingExec({ 'readlink /proc/4200/cwd': { code: 0, stdout: '/home/kc/hoai-agents/ava\n' } })
  const linuxRes = await readProcessCwds({ platform: 'linux', exec: linux.exec, pids: [4200, 5000] })
  assert.deepEqual(linux.calls.map((c) => [c.file, ...c.args]), [['readlink', '/proc/4200/cwd'], ['readlink', '/proc/5000/cwd']])
  assert.equal(linuxRes.ok, true)
  assert.equal(linuxRes.cwds.get(4200), '/home/kc/hoai-agents/ava')
  assert.equal(linuxRes.cwds.has(5000), false)
  assert.equal((await readProcessCwds({ platform: 'linux', exec: recordingExec({}).exec, pids: [4200] })).ok, false, 'every readlink failed')
  const win = recordingExec({})
  const winRes = await readProcessCwds({ platform: 'win32', exec: win.exec, pids: [900] })
  assert.equal(winRes.ok, false, 'win32 has no cwd lookup: unknown, not "elsewhere"')
  assert.equal(win.calls.length, 0)
  const none = await readProcessCwds({ platform: 'darwin', exec: win.exec, pids: [] })
  assert.deepEqual([none.ok, none.cwds.size], [true, 0])
  assert.equal(win.calls.length, 0, 'no pids, no lsof')
})

test('findClaudePidsByCwd: every claude whose cwd is the agent folder (trailing slash tolerant), nothing else', () => {
  const rows = parsePsOutput(PS_FIXTURE)!
  const cwds = new Map([
    [4200, '/Users/kc/hoai-agents/ava'],
    [5000, '/Users/kc/projects/other'],
    [4242, '/Users/kc/hoai-agents/ava'],
  ])
  assert.deepEqual(findClaudePidsByCwd({ processes: rows, cwds, cwd: '/Users/kc/hoai-agents/ava/' }), [4200])
  assert.deepEqual(findClaudePidsByCwd({ processes: rows, cwds, cwd: '/Users/kc/hoai-agents/nobody' }), [])
  assert.deepEqual(findClaudePidsByCwd({ processes: rows, cwds, cwd: '' }), [])
  // The kernel reports the PHYSICAL path; the folder may be recorded through a
  // symlink or in another letter case: both sides compare by their realpath.
  const physical = new Map([[4200, '/Volumes/Data/kc/hoai-agents/ava']])
  const realpath = (p: string) => (p === '/Users/kc/hoai-agents/ava' ? '/Volumes/Data/kc/hoai-agents/ava' : p)
  assert.deepEqual(findClaudePidsByCwd({ processes: rows, cwds: physical, cwd: '/Users/kc/hoai-agents/ava' }), [], 'without realpath: no match')
  assert.deepEqual(findClaudePidsByCwd({ processes: rows, cwds: physical, cwd: '/Users/kc/hoai-agents/ava', realpath }), [4200])
  const throwing = () => {
    throw new Error('ENOENT')
  }
  assert.deepEqual(findClaudePidsByCwd({ processes: rows, cwds, cwd: '/Users/kc/hoai-agents/ava', realpath: throwing }), [4200], 'a realpath that fails falls back to the spelling')
})

test('nearestClaudeAncestor: the claude above a pid (the agent daemon is claude\'s MCP child), on any platform; none is null; cycle safe', () => {
  const rows = parsePsOutput(PS_FIXTURE)!
  assert.equal(nearestClaudeAncestor(rows, 4242), 4200)
  assert.equal(nearestClaudeAncestor(rows, 4301), 4200, 'through the shell')
  assert.equal(nearestClaudeAncestor(rows, 4100), null)
  assert.equal(nearestClaudeAncestor(rows, 99999), null, 'not listed')
  const win = parseWin32ProcessJson(
    JSON.stringify([
      { ProcessId: 4100, ParentProcessId: 1, CreationDate: null, CommandLine: 'cmd.exe' },
      { ProcessId: 5912, ParentProcessId: 4100, CreationDate: null, CommandLine: '"C:\\Users\\kc\\.local\\bin\\claude.exe" --resume x' },
      { ProcessId: 6000, ParentProcessId: 5912, CreationDate: null, CommandLine: 'node bgos-launch.mjs server.ts' },
      { ProcessId: 4912, ParentProcessId: 6000, CreationDate: null, CommandLine: 'bun server.ts' },
    ]),
  )!
  assert.equal(nearestClaudeAncestor(win, 4912), 5912)
  const loop = [
    { pid: 10, ppid: 11, uid: 1, startedAtMs: null, command: 'a' },
    { pid: 11, ppid: 10, uid: 1, startedAtMs: null, command: 'b' },
  ]
  assert.equal(nearestClaudeAncestor(loop, 10), null)
})

test('the unit cgroup (F5): systemctl show and cgroup.procs parse strictly; a member outside the supervisor and claude trees is a stray', () => {
  assert.deepEqual(parseSystemctlShow('MainPID=1000\nControlGroup=/user.slice/a.service\n'), { mainPid: 1000, controlGroup: '/user.slice/a.service' })
  assert.deepEqual(parseSystemctlShow('MainPID=0\nControlGroup=\n'), { mainPid: null, controlGroup: null }, 'an inactive unit')
  assert.deepEqual(parseSystemctlShow('ControlGroup=/a/../../etc\n').controlGroup, null, 'a path that climbs is never read')
  assert.deepEqual(parseCgroupProcs('1000\n1100\n\n'), [1000, 1100])
  assert.equal(parseCgroupProcs('1000\nx\n'), null)
  assert.equal(parseCgroupProcs(null as any), null)
  const proc = (pid: number, ppid: number) => ({ pid, ppid, uid: 501, startedAtMs: null, command: 'x' })
  const processes = [proc(900, 1), proc(1000, 900), proc(1100, 1000), proc(2900, 900), proc(3000, 2900), proc(7000, 900)]
  assert.deepEqual(strayCgroupMembers({ members: [1000, 1100, 2900, 3000, 7000, 8000], processes, roots: [1000, 2900] }), [7000], '8000 has exited (not listed)')
  assert.deepEqual(strayCgroupMembers({ members: [1000, 7000], processes, roots: [1000, 7000] }), [])
})

// Board row 69337efa: win32 has no cwd lookup, so when a Windows agent's
// launcher is found dead the sweep asks the listing itself whether a claude of
// that agent still runs. It finds one by what a Windows listing DOES carry:
// the command line and the start time.
test('findAgentClaudePids (board row 69337efa): a claude of the agent by its pinned session id or its folder on the command line, or a process of record still alive', () => {
  const PIN = '8c1f0000-0000-4000-8000-000000000912'
  const T = Date.parse('2026-10-11T07:54:15.000Z')
  const win = (rows: Array<[number, number, number | null, string]>) =>
    parseWin32ProcessJson(JSON.stringify(rows.map(([ProcessId, ParentProcessId, CreationDate, CommandLine]) => ({ ProcessId, ParentProcessId, CreationDate, CommandLine }))))!
  const base: Array<[number, number, number | null, string]> = [
    [4100, 1, T - 600_000, 'C:\\Windows\\System32\\cmd.exe'],
    [8100, 4100, T - 600_000, `"C:\\Users\\kc\\.local\\bin\\claude.exe" --resume 8c1f0000-0000-4000-8000-000000000077`],
    [8200, 8100, T - 600_000, 'bun C:\\x\\server.ts'],
  ]
  const look = (rows: Array<[number, number, number | null, string]>, extra: Record<string, unknown> = {}) =>
    findAgentClaudePids({ processes: win([...base, ...rows]), sessionIds: [PIN], cwd: 'C:\\Users\\kc\\hoai-agents\\ava', ...extra } as any)
  const find = (rows: Array<[number, number, number | null, string]>, extra: Record<string, unknown> = {}) => look(rows, extra).pids

  assert.deepEqual(find([]), [], 'another agent\'s claude (its own pin) is not this agent\'s')
  // hoai-core starts claude with --resume <pin> or --session-id <pin> (bin/hoai-core.mjs sessionArgsFor).
  assert.deepEqual(find([[5912, 4100, T, `"C:\\Users\\kc\\.local\\bin\\claude.exe" --resume ${PIN} --dangerously-load-development-channels server:hoai`]]), [5912])
  assert.deepEqual(find([[5912, 4100, T, `claude.exe --session-id ${PIN.toUpperCase()}`]]), [5912], 'case-insensitive')
  assert.deepEqual(find([[5912, 4100, T, `node C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js --resume=${PIN}`]]), [5912], 'the npm install, --flag=value')
  assert.deepEqual(find([[6100, 4100, T, `notepad.exe C:\\Users\\kc\\.claude\\projects\\x\\${PIN}.jsonl`]]), [], 'only a claude counts')
  assert.deepEqual(find([[5912, 4100, T, `claude.exe --resume ${PIN}`]], { sessionIds: [null, '', 'not-a-session', '8c1f'] }), [], 'only a real session id is looked for (a short one would match anything)')
  // Its folder on the command line, either slash, any case, as a whole path.
  assert.deepEqual(find([[5913, 4100, T, '"C:\\Users\\kc\\.local\\bin\\claude.exe" --add-dir "c:/users/kc/hoai-agents/ava"']]), [5913])
  assert.deepEqual(find([[5913, 4100, T, 'claude.exe --add-dir=C:\\Users\\kc\\hoai-agents\\ava\\']]), [5913])
  assert.deepEqual(find([[5913, 4100, T, 'claude.exe --add-dir "C:\\Users\\kc\\hoai-agents\\ava\\\\"']]), [5913], 'trailing slashes, then the quote')
  assert.deepEqual(find([[5913, 4100, T, 'claude.exe --add-dir C:\\Users\\kc\\hoai-agents\\ava2']]), [], 'another folder that only starts the same')
  assert.deepEqual(find([[5913, 4100, T, 'claude.exe --add-dir C:\\Users\\kc\\hoai-agents\\ava\\notes']]), [], 'a folder below it is another folder')
  // Review: an agent whose folder holds a claude install (a home folder agent, the pairing default
  // before 2026-09-21) is not "run" by every claude under it: only a whole argument names the folder.
  assert.deepEqual(find([], { cwd: 'C:\\Users\\kc' }), [], 'claude.exe installed under C:\\Users\\kc is not a claude run in it')
  assert.deepEqual(find([[5916, 4100, T, 'node C:\\Users\\kc\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js']], { cwd: 'C:\\Users\\kc' }), [])
  assert.deepEqual(find([[5913, 4100, T, 'claude.exe --add-dir D:\\backup\\C:\\Users\\kc\\hoai-agents\\ava']]), [], 'nor one that only ends the same')
  assert.deepEqual(find([[5913, 4100, T, 'claude.exe C:\\']], { cwd: 'C:\\' }), [], 'a drive root names no agent folder')
  // A process of record (its last state's claudePid or daemon, its lock holder) that still runs:
  // the claude itself, or the claude above the daemon.
  const hung: Array<[number, number, number | null, string]> = [
    [5914, 4100, T - 120_000, 'claude.exe --dangerously-skip-permissions'],
    [6000, 5914, T - 110_000, 'node C:\\x\\bin\\bgos-launch.mjs C:\\x\\server.ts'],
    [4912, 6000, T - 100_000, 'bun C:\\x\\server.ts'],
  ]
  assert.deepEqual(find(hung, { known: [{ pid: 4912, atMs: T - 50_000 }] }), [5914], 'the daemon that stamped its lock still runs, under its claude')
  assert.deepEqual(find(hung, { known: [{ pid: 5914, atMs: T - 50_000 }] }), [5914], 'the claudePid its state named')
  assert.deepEqual(find(hung, { known: [{ pid: 4912, atMs: T - 105_000 }] }), [], 'started after it was last known: a reused pid, not the agent\'s')
  assert.deepEqual(find(hung, { known: [{ pid: 4999, atMs: T }, { pid: null, atMs: T }, { pid: 1, atMs: T }] }), [], 'not listed, none, init')
  // A process of record that still runs as itself with no claude visible above it (an orphaned or hung
  // daemon, or a claude this watcher cannot read): no claude found, and no session ruled out either.
  const orphan = look([[4912, 4100, T - 100_000, 'bun C:\\x\\server.ts']], { known: [{ pid: 4912, atMs: T }] })
  assert.deepEqual(orphan, { pids: [], unsure: true, startUnknown: false }, 'the lock holder lives: the caller keeps the quiet window')
  assert.deepEqual(look(hung, { known: [{ pid: 4912, atMs: T - 50_000 }] }), { pids: [5914], unsure: false, startUnknown: false })
  assert.deepEqual(look(hung, { known: [{ pid: 4912, atMs: T - 105_000 }] }), { pids: [], unsure: false, startUnknown: false }, 'a reused pid is neither')
  assert.deepEqual(look([], { known: [{ pid: 4999, atMs: T }] }), { pids: [], unsure: false, startUnknown: false }, 'gone is gone')
  assert.deepEqual(look([], { sessionIds: undefined, cwd: undefined, known: undefined }), { pids: [], unsure: false, startUnknown: false }, 'nothing to look for')
  // A process of record whose start cannot be read (a null CreationDate), or a record with no time:
  // the start rule cannot tell it from a reused pid, so it proves nothing, rules nothing out, and says
  // so (startUnknown), for a caller that must HOLD rather than wait out a quiet window.
  const unreadable = hung.map(([pid, ppid, at, cmd]): [number, number, number | null, string] => [pid, ppid, pid === 4912 || pid === 5914 ? null : at, cmd])
  assert.deepEqual(look(unreadable, { known: [{ pid: 4912, atMs: T }] }), { pids: [], unsure: true, startUnknown: true }, 'the daemon of record, start unreadable')
  assert.deepEqual(look(unreadable, { known: [{ pid: 5914, atMs: T }] }), { pids: [], unsure: true, startUnknown: true }, 'the claude of record, start unreadable')
  assert.deepEqual(look(hung, { known: [{ pid: 4912, atMs: null }] }), { pids: [], unsure: true, startUnknown: true }, 'a record with no time')
})

// Review follow-up 1 of the lone repair: Windows never reparents. A child keeps its dead parent's pid as
// its ParentProcessId, and Windows hands that number out again, so the walk up from the agent's daemon
// can step onto a stranger. A parent that started after its child is not its parent: the walk stops
// there. A link whose start cannot be read cannot be told from one, so the check up's walk stops there
// too and says why (startUnknown). Stubbed Windows listings: no Windows machine runs this.
test('Windows ancestor walk: a dead parent whose pid a later process holds ends the walk; an unreadable start ends the check up walk', () => {
  const T = Date.parse('2026-10-11T07:54:15.000Z')
  const OTHER_PIN = '8c1f0000-0000-4000-8000-000000000077'
  const win = (rows: Array<[number, number, number | null, string]>) =>
    parseWin32ProcessJson(JSON.stringify(rows.map(([ProcessId, ParentProcessId, CreationDate, CommandLine]) => ({ ProcessId, ParentProcessId, CreationDate, CommandLine }))))!
  const shell: [number, number, number | null, string] = [4100, 1, T - 900_000, 'C:\\Windows\\System32\\cmd.exe']
  // The agent's daemon (4912) outlived its launcher (6000) and its claude; it still names 6000 as its parent.
  const daemon: [number, number, number | null, string] = [4912, 6000, T - 100_000, 'bun C:\\x\\server.ts']
  const known = [{ pid: 4912, atMs: T - 50_000 }]
  const look = (rows: Array<[number, number, number | null, string]>) => findAgentClaudePids({ processes: win([shell, ...rows, daemon]), known })

  // 6000 now belongs to ANOTHER agent's claude, started after the daemon: never this agent's claude.
  const reusedByClaude: Array<[number, number, number | null, string]> = [[6000, 4100, T - 20_000, `"C:\\Users\\person\\.local\\bin\\claude.exe" --resume ${OTHER_PIN}`]]
  assert.equal(nearestClaudeAncestor(win([shell, ...reusedByClaude, daemon]), 4912), null, 'a claude that started after the daemon is not above it')
  assert.deepEqual(look(reusedByClaude), { pids: [], unsure: true, startUnknown: false }, 'nothing proven; the live daemon still rules no session out')

  // 6000 now belongs to some later process that runs under another claude: the walk must not climb through it.
  const reusedUnderClaude: Array<[number, number, number | null, string]> = [
    [5914, 4100, T - 700_000, `"C:\\Users\\person\\.local\\bin\\claude.exe" --resume ${OTHER_PIN}`],
    [6000, 5914, T - 20_000, 'node C:\\other\\tool.js'],
  ]
  assert.equal(nearestClaudeAncestor(win([shell, ...reusedUnderClaude, daemon]), 4912), null, 'never the claude above a stranger that took the dead parent\'s pid')
  assert.deepEqual(look(reusedUnderClaude), { pids: [], unsure: true, startUnknown: false })

  // Control: the real chain (claude, launcher, daemon, each started before its child) is still walked.
  const real: Array<[number, number, number | null, string]> = [
    [5914, 4100, T - 120_000, 'claude.exe --dangerously-skip-permissions'],
    [6000, 5914, T - 110_000, 'node C:\\x\\bin\\bgos-launch.mjs C:\\x\\server.ts'],
  ]
  assert.equal(nearestClaudeAncestor(win([shell, ...real, daemon]), 4912), 5914)
  assert.deepEqual(look(real), { pids: [5914], unsure: false, startUnknown: false })
  // A parent started in the same millisecond as its child is still its parent.
  const sameMs: Array<[number, number, number | null, string]> = [[5914, 4100, T - 120_000, 'claude.exe'], [6000, 5914, T - 100_000, 'node C:\\x\\bin\\bgos-launch.mjs']]
  assert.deepEqual(look(sameMs), { pids: [5914], unsure: false, startUnknown: false })

  // A link whose start cannot be read (a null CreationDate) may be a stranger on a reused pid: the check
  // up's walk stops there, proves nothing and says why, like an unreadable start of the record itself.
  const blindLink = real.map(([pid, ppid, at, cmd]): [number, number, number | null, string] => [pid, ppid, pid === 6000 ? null : at, cmd])
  assert.deepEqual(look(blindLink), { pids: [], unsure: true, startUnknown: true }, 'the launcher between them has no readable start')
  const blindClaude = real.map(([pid, ppid, at, cmd]): [number, number, number | null, string] => [pid, ppid, pid === 5914 ? null : at, cmd])
  assert.deepEqual(look(blindClaude), { pids: [], unsure: true, startUnknown: true }, 'the claude itself has no readable start')
})
