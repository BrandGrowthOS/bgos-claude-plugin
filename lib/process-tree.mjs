/**
 * process-tree: the process table the keep-alive sweep reads (design 6,
 * finding 9, G10).
 *
 * Three questions, all about an agent's `claude` process:
 *   1. Is a BACKGROUND JOB running under it? Claude Code runs every Bash and
 *      Monitor tool command as a child of claude whose command line carries
 *      `shell-snapshots/snapshot-` (lib/keepalive-plan.mjs isBackgroundJobCommand),
 *      and a backgrounded one outlives the turn. Guru's live monitor was one:
 *      restarting the agent blindly would have killed it. So the sweep lists
 *      the whole table once and walks the descendants of claude.
 *   2. Which claude IS the agent's, when the daemon published no claudePid
 *      (a daemon too old to write agent-state.json, or win32 where it could
 *      not)? The claude ABOVE the agent's live daemon (nearestClaudeAncestor:
 *      the daemon is claude's MCP child, on every platform), else the one whose
 *      working directory is the agent folder: lsof on darwin, /proc/<pid>/cwd
 *      on linux, compared by realpath (the kernel reports the physical path).
 *      A cwd lookup that FAILED is reported as failed, never as an empty
 *      answer: "no claude in the folder" would let the sweep restart over a
 *      live job (F1). win32 has no cheap cwd lookup: failed, i.e. unknown.
 *   3. Does a claude of the agent still run at all, when its Windows launcher
 *      is found dead (board row 69337efa)? With no cwd lookup there, by what a
 *      listing does carry (findAgentClaudePids): the agent's pinned session id
 *      or its folder on the command line, or a process of record (the claude
 *      or the daemon its state named, its pairing lock's holder) still running.
 *      A process of record alive with no claude visible above it rules nothing
 *      out (unsure).
 *
 * The listing carries each process's START TIME too: the legacy pending rule
 * ("claude started before the installed version landed") needs it.
 *
 *   posix  ps -a -x -ww -o pid=,ppid=,uid=,lstart=,command=   (darwin: -e means
 *          "show the environment" there) / ps -e -ww -o pid=,ppid=,uid=,lstart=,args=
 *          (linux), under LC_ALL=C so lstart has English month names. The owner
 *          uid says which claude could be this user's agent at all: another
 *          user's claude has no cwd we may read, and is never ours.
 *   win32  PowerShell Get-CimInstance Win32_Process as compressed JSON
 *          (ProcessId, ParentProcessId, CreationDate as epoch ms, CommandLine)
 *
 * FAIL CLOSED: a listing with any line that does not parse is unreadable as a
 * whole, never partial. A skipped line could be the very job the safe moment
 * must see, and the sweep reads "unreadable" as process_tree_unreadable, which
 * waits instead of restarting.
 *
 * Every OS call goes through an injected exec (lib/watcher-bundle.mjs Exec).
 * Plain JavaScript, node >= 18, import-safe.
 */

import { realpathSync } from 'node:fs'

/**
 * @typedef {{ pid: number, ppid: number, uid: number | null, startedAtMs: number | null, command: string }} ProcessRow
 * @typedef {(file: string, args: readonly string[], opts?: { env?: Record<string, string | undefined>,
 *   timeoutMs?: number, cwd?: string }) => Promise<{ code: number | null, stdout: string, stderr: string }>} Exec
 */

export const PROCESS_LIST_TIMEOUT_MS = 30_000
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// -- posix ps ---------------------------------------------------------------------------

/** The ps invocation for a posix platform: one listing, start time included, unlimited width. */
export function psCommand(platform) {
  if (platform === 'darwin') return { file: 'ps', args: ['-a', '-x', '-ww', '-o', 'pid=,ppid=,uid=,lstart=,command='] }
  return { file: 'ps', args: ['-e', '-ww', '-o', 'pid=,ppid=,uid=,lstart=,args='] }
}

/** lstart's five tokens ("Tue Oct  6 18:00:00 2026") as LOCAL epoch ms, or null. */
function lstartMs(month, day, time, year) {
  const mon = MONTHS.indexOf(month)
  const d = Number(day)
  const y = Number(year)
  const t = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(time)
  if (mon < 0 || !Number.isInteger(d) || d < 1 || d > 31 || !Number.isInteger(y) || !t) return null
  const [h, m, s] = [Number(t[1]), Number(t[2]), Number(t[3])]
  if (h > 23 || m > 59 || s > 60) return null
  const ms = new Date(y, mon, d, h, m, s).getTime()
  return Number.isFinite(ms) ? ms : null
}

/**
 * One `ps -o lstart=` answer ("Tue Oct  6 18:00:00 2026", the weekday first) as LOCAL epoch ms, or null.
 * The same reading the listing below makes, so a start an agent's daemon stamped (lib/claude-stamp.mjs)
 * equals the one the watcher's listing shows for that process, to the second.
 * @param {string | null | undefined} text
 * @returns {number | null}
 */
export function parseLstart(text) {
  const m = /^\s*[A-Za-z]{3}\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s*$/.exec(String(text ?? ''))
  return m ? lstartMs(m[1], m[2], m[3], m[4]) : null
}

const PS_LINE_RE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([A-Za-z]{3})\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)(?:\s(.*))?$/

/**
 * Parse `ps pid=,ppid=,uid=,lstart=,command=` output. Null when ANY non-empty line
 * fails to parse, or when there is no process at all (a real table is never
 * empty). An unparseable start time keeps the row with startedAtMs null.
 * @param {string} text
 * @returns {ProcessRow[] | null}
 */
export function parsePsOutput(text) {
  const rows = []
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue
    const m = PS_LINE_RE.exec(line)
    if (!m) return null
    rows.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      uid: Number(m[3]),
      // m[4] is the weekday, which says nothing the date does not.
      startedAtMs: lstartMs(m[5], m[6], m[7], m[8]),
      command: String(m[9] ?? '').trim(),
    })
  }
  return rows.length > 0 ? rows : null
}

// -- win32 ------------------------------------------------------------------------------

/** Every Windows process as `<pid> <parent pid> <start ms or -> <name>` lines: Win32_Process through
 *  the System32 powershell, never a command line. */
export const WIN32_PROCESS_ROWS_SCRIPT =
  "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2} {3}' -f $_.ProcessId, $_.ParentProcessId, " +
  "$(if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { '-' }), $_.Name }"

/** WIN32_PROCESS_ROWS_SCRIPT's lines as `{ pid, ppid, startedAtMs, name }` (a name may hold spaces;
 *  an unknown start is null). Lines of any other shape are skipped. */
export function parseWin32ProcessRows(stdout) {
  const out = []
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+) (\d+) (\d+|-) (.+)$/)
    if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), startedAtMs: m[3] === '-' ? null : Number(m[3]), name: m[4] })
  }
  return out
}

/** What ending a claude started through a shim takes, besides the shim (`rootPid`) itself: the
 *  processes the shim started, and theirs through any further cmd.exe layer (a .cmd that runs another
 *  with cmd /c); never deeper. Claude's own children (its MCP servers) are in claude's kill-on-close
 *  job and end with it, as under a native claude.exe; what the daemon started DETACHED to outlive
 *  claude (its browser host, which closes Chrome cleanly once the daemon is gone; a person lane's
 *  supervisor) must live on, and `taskkill /T` would end it: a detached process still names its parent.
 *  A process that started before its named parent is no child (a pid Windows reused), and neither is
 *  one whose start is unknown.
 *  @param {{ pid: number, ppid: number, startedAtMs: number | null, name: string }[]} processes
 *  @param {number} rootPid
 *  @returns {number[]} */
export function win32ShimTargets(processes, rootPid) {
  const root = processes.find((p) => p.pid === rootPid)
  // Only a shim hides claude: a native claude.exe's children are its MCP servers and tools, in its own
  // kill-on-close job, ended with it as on main.
  if (!root || !/^cmd\.exe$/i.test(root.name)) return []
  const targets = []
  const seen = new Set([rootPid])
  let layer = [root]
  while (layer.length > 0) {
    const next = []
    for (const parent of layer) {
      for (const p of processes) {
        if (p.ppid !== parent.pid || seen.has(p.pid)) continue
        if (p.startedAtMs == null || parent.startedAtMs == null || p.startedAtMs < parent.startedAtMs) continue
        seen.add(p.pid)
        targets.push(p.pid)
        if (/^cmd\.exe$/i.test(p.name)) next.push(p)
      }
    }
    layer = next
  }
  return targets
}

/** CreationDate is converted to epoch ms inside PowerShell, so the JSON never
 *  carries Windows PowerShell 5.1's "/Date(...)/" or a locale formatted date. */
export const WIN32_PROCESS_SCRIPT = [
  'Get-CimInstance Win32_Process | ForEach-Object {',
  '[pscustomobject]@{',
  'ProcessId = $_.ProcessId;',
  'ParentProcessId = $_.ParentProcessId;',
  'CreationDate = $(if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { $null });',
  'CommandLine = $_.CommandLine',
  '} } | ConvertTo-Json -Compress',
].join(' ')

export function win32ProcessCommand() {
  return { file: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', WIN32_PROCESS_SCRIPT] }
}

function win32Ms(value) {
  if (value == null) return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string') return null
  const legacy = /^\/Date\((-?\d+)\)\/$/.exec(value)
  if (legacy) return Number(legacy[1])
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

/**
 * Parse the PowerShell JSON (an array, or a lone object for one process).
 * Null when it is not JSON, is empty, or any entry lacks integer ids.
 * @param {string} text
 * @returns {ProcessRow[] | null}
 */
export function parseWin32ProcessJson(text) {
  let parsed
  try {
    parsed = JSON.parse(String(text ?? ''))
  } catch {
    return null
  }
  const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : []
  if (list.length === 0) return null
  const rows = []
  for (const item of list) {
    if (!item || typeof item !== 'object') return null
    const pid = item.ProcessId
    const ppid = item.ParentProcessId
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) return null
    // No owner here: Win32_Process carries none without a GetOwner call per process.
    rows.push({ pid, ppid, uid: null, startedAtMs: win32Ms(item.CreationDate), command: typeof item.CommandLine === 'string' ? item.CommandLine : '' })
  }
  return rows
}

// -- listing ----------------------------------------------------------------------------

/**
 * List every process on this machine through the injected exec.
 * @param {{ platform: string, exec: Exec, env?: Record<string, string | undefined> }} params
 * @returns {Promise<{ ok: true, processes: ProcessRow[] } | { ok: false, error: string }>}
 */
export async function listProcesses({ platform, exec, env = {} }) {
  const win = platform === 'win32'
  const cmd = win ? win32ProcessCommand() : psCommand(platform)
  // LC_ALL=C: lstart prints localized month names under another locale, and a
  // listing this module cannot parse is a listing the sweep must not act on.
  const runEnv = win ? { ...env } : { ...env, LC_ALL: 'C', LANG: 'C' }
  let res
  try {
    res = await exec(cmd.file, cmd.args, { env: runEnv, timeoutMs: PROCESS_LIST_TIMEOUT_MS })
  } catch (err) {
    return { ok: false, error: `${cmd.file}_failed:${String(err?.message ?? err)}` }
  }
  const tool = win ? 'powershell' : 'ps'
  if (!res || res.code !== 0) return { ok: false, error: `${tool}_failed:${res?.code ?? 'null'}` }
  const rows = win ? parseWin32ProcessJson(res.stdout) : parsePsOutput(res.stdout)
  if (!rows) return { ok: false, error: `${tool}_unparseable` }
  return { ok: true, processes: rows }
}

/**
 * Every process below `rootPid` (children, their children, ...), never the
 * root itself. A visited set makes a ppid cycle (pid reuse) terminate.
 * @param {ProcessRow[]} processes
 * @param {number} rootPid
 * @returns {ProcessRow[]}
 */
export function descendantsOf(processes, rootPid) {
  const byParent = new Map()
  for (const p of Array.isArray(processes) ? processes : []) {
    if (!byParent.has(p.ppid)) byParent.set(p.ppid, [])
    byParent.get(p.ppid).push(p)
  }
  const out = []
  const seen = new Set([rootPid])
  const queue = [rootPid]
  while (queue.length > 0) {
    const pid = queue.shift()
    for (const child of byParent.get(pid) ?? []) {
      if (seen.has(child.pid)) continue
      seen.add(child.pid)
      out.push(child)
      queue.push(child.pid)
    }
  }
  return out
}

// -- which claude is the agent's ----------------------------------------------------------

/** The first argv token of a command line, unquoted (win32 quotes a path with spaces). */
function argv0(command) {
  const text = String(command ?? '').trim()
  if (!text) return ''
  if (text.startsWith('"')) {
    const end = text.indexOf('"', 1)
    return end > 0 ? text.slice(1, end) : text.slice(1)
  }
  return text.split(/\s+/)[0]
}

const SUPERVISOR_SCRIPT_RE = /(?:^|[\\/\s"'])hoai-(?:core|lane)\.mjs(?=["'\s]|$)/
const SHELL_NAME_RE = /^-?(?:ba|z|da|k|fi)?sh$/

/**
 * Is this a supervisor that looks after a claude of its own: another agent's launcher
 * (bin/hoai-core.mjs), or the lane of another person who uses this agent (bin/hoai-lane.mjs, which the
 * agent's daemon starts detached, so that it lives on when the daemon ends)? A shell or a claude whose
 * text only mentions one of the two (`claude -p 'read hoai-core.mjs'`) is not one; a supervisor that a
 * shell runs is that shell's child, and is seen there.
 */
function isOtherSupervisor(command) {
  if (!SUPERVISOR_SCRIPT_RE.test(String(command ?? '')) || isClaudeCommand(command)) return false
  return !SHELL_NAME_RE.test(argv0(command).split('/').at(-1))
}

/**
 * Every claude that runs below one of the agent's own processes, the roots themselves left out
 * (RESTARTFIX7, the review's finding 4): a second claude the agent itself started, from its Bash tool
 * or as a helper, and whatever claude runs below that one.
 * Only what is provably the agent's own: reached from a process that is proven the agent's (`roots`,
 * each with its pid AND its start), link by link, every link's start read and never older than its
 * parent's. A number the computer handed out again started after its "parent" did not start it, and a
 * claude that sits under the computer's first process by now is nobody's child: neither is ever here.
 * And never through another supervisor (RESTARTFIX8, the review's finding 1): what runs below that is
 * its session, another person's turn or another agent, whoever started it.
 * Whose a claude is says nothing yet of whether a Restart may end it: ownClaudesInFolder does.
 * @param {Array<{ pid: number, ppid?: number | null, command: string, startedAtMs?: number | null }> | null | undefined} processes
 * @param {Array<{ pid: number, startedAtMs?: number | null }>} roots
 * @returns {Array<{ pid: number, ppid?: number | null, command: string, startedAtMs: number }>}
 */
export function ownClaudesBelow(processes, roots) {
  const list = Array.isArray(processes) ? processes : []
  const read = (p) => typeof p?.startedAtMs === 'number' && Number.isFinite(p.startedAtMs)
  const out = []
  const queue = []
  const seen = new Set()
  for (const root of roots ?? []) {
    const p = list.find((r) => r.pid === root.pid && read(r) && r.startedAtMs === root.startedAtMs)
    if (!p || seen.has(p.pid)) continue
    seen.add(p.pid)
    queue.push(p)
  }
  while (queue.length > 0) {
    const parent = queue.shift()
    for (const child of list) {
      if (child.ppid !== parent.pid || seen.has(child.pid) || !read(child) || child.startedAtMs < parent.startedAtMs) continue
      seen.add(child.pid)
      if (isOtherSupervisor(child.command)) continue
      if (isClaudeCommand(child.command)) out.push(child)
      queue.push(child)
    }
  }
  return out
}

/**
 * The claudes a Restart of the agent ends besides its session: the agent's own (ownClaudesBelow) that
 * run in the agent's own folder. Left running there, such a one outlives its parent, and the launcher
 * that is started next waits for it and gives up (bin/hoai-core.mjs waitForIncumbent), as its
 * service's run.sh does: the agent was ended and stayed down (RESTARTFIX7, the review's finding 4).
 * One in any other folder holds up nothing, so ending it brings the agent nothing and only cuts
 * somebody's work (RESTARTFIX8, the review's finding 1).
 * The folder is read off the computer. When it does not say, for one of them that still runs, the answer
 * is null: not known, never "elsewhere". That one may hold up the new start, whose launcher may well be
 * told a moment later (RESTARTFIX9, the review's finding 2: the agent was ended and stayed down), so the
 * caller ends nothing.
 * Never one on Windows: it has no such lookup (readProcessCwds), and no start there waits for another
 * claude. (What systemd ends with a unit it restarts is not decided here: KillMode=control-group takes
 * every process of the unit, a detached lane too.)
 * `known`: claudes whose folder an earlier look was told already; they are left out, and not asked again.
 * @param {{ processes: Parameters<typeof ownClaudesBelow>[0], roots: Parameters<typeof ownClaudesBelow>[1], cwd: string,
 *   platform: string, exec: Exec, realpath?: (path: string) => string, pidAlive: (pid: number) => boolean,
 *   known?: Array<{ pid: number, startedAtMs: number }>, spareMs?: () => number }} p
 * @returns {Promise<Array<{ pid: number, command: string, startedAtMs: number }> | null>}
 */
export async function ownClaudesInFolder({ processes, roots, cwd, platform, exec, realpath = realpathSync.native, pidAlive, known = [], spareMs }) {
  if (platform === 'win32') return []
  const below = ownClaudesBelow(processes, roots).filter((p) => !known.some((k) => k.pid === p.pid && k.startedAtMs === p.startedAtMs))
  if (below.length === 0) return []
  const { cwds, untold } = await readFoldersTwice({ platform, exec, pids: below.map((p) => p.pid), pidAlive, spareMs })
  if (untold.length > 0) return null
  const here = new Set(findClaudePidsByCwd({ processes: below, cwds, cwd, realpath }))
  return below.filter((p) => here.has(p.pid)).map((p) => ({ pid: p.pid, command: p.command, startedAtMs: p.startedAtMs }))
}

/**
 * Is this command line a claude session? The native binary by basename
 * (`claude`, `claude.exe`), or the node-hosted npm install's cli.js. A process
 * that merely mentions claude (a tail of a log, an editor) is not one.
 * @param {string | null | undefined} command
 */
export function isClaudeCommand(command) {
  const first = argv0(command)
  if (!first) return false
  const base = first.slice(Math.max(first.lastIndexOf('/'), first.lastIndexOf('\\')) + 1).toLowerCase()
  if (base === 'claude' || base === 'claude.exe') return true
  // A win32 command line quotes the script path, so a closing quote may follow.
  return /[\\/]@anthropic-ai[\\/]claude-code[\\/]cli\.m?js["']?(?:\s|$)/.test(String(command))
}

/** The claude processes in a listing. */
export function claudeCandidates(processes) {
  return (Array.isArray(processes) ? processes : []).filter((p) => isClaudeCommand(p.command))
}

/** `lsof -Fn` output (p<pid>, f<fd>, n<name> lines) into pid -> cwd. */
export function parseLsofCwd(text) {
  const map = new Map()
  let pid = null
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (line.startsWith('p')) {
      const n = Number(line.slice(1))
      pid = Number.isInteger(n) && n > 0 ? n : null
    } else if (line.startsWith('n') && pid !== null && !map.has(pid)) {
      map.set(pid, line.slice(1))
    }
  }
  return map
}

/**
 * The working directory of each pid. darwin: one lsof for all of them (it
 * exits 1 when one pid has gone, yet prints the rest, so the output is read
 * whatever the code). linux: readlink /proc/<pid>/cwd per pid. win32: none.
 *
 * `ok: false` when the lookup itself FAILED: lsof timed out, could not run, or
 * answered nothing at all; every readlink failed; win32. The caller must read
 * that as UNKNOWN. An empty map used to stand for both "failed" and "every
 * claude is elsewhere", and the first was read as the second: the agent
 * "stopped", and the sweep reinstalled its supervisor over a live job (F1).
 * A pid missing from an ok answer is one that vanished or could not be read;
 * the caller decides which by liveness.
 * @param {{ platform: string, exec: Exec, pids: number[], timeoutMs?: number }} params
 * @returns {Promise<{ ok: boolean, cwds: Map<number, string>, error?: string }>}
 */
export async function readProcessCwds({ platform, exec, pids, timeoutMs = PROCESS_LIST_TIMEOUT_MS }) {
  const list = (Array.isArray(pids) ? pids : []).filter((p) => Number.isInteger(p) && p > 0)
  if (platform === 'win32') return { ok: false, cwds: new Map(), error: 'no_cwd_lookup_on_win32' }
  if (list.length === 0) return { ok: true, cwds: new Map() }
  if (platform === 'darwin') {
    let res
    try {
      res = await exec('lsof', ['-a', '-d', 'cwd', '-p', list.join(','), '-Fn'], { timeoutMs })
    } catch (err) {
      return { ok: false, cwds: new Map(), error: `lsof_failed:${String(err?.message ?? err)}` }
    }
    const cwds = parseLsofCwd(res?.stdout)
    if (res?.code == null) return { ok: false, cwds: new Map(), error: 'lsof_timed_out' }
    if (res.code !== 0 && cwds.size === 0) return { ok: false, cwds, error: `lsof_failed:${res.code}` }
    return { ok: true, cwds }
  }
  const cwds = new Map()
  for (const pid of list) {
    try {
      const res = await exec('readlink', [`/proc/${pid}/cwd`], { timeoutMs })
      const cwd = String(res?.stdout ?? '').trim()
      if (res?.code === 0 && cwd) cwds.set(pid, cwd)
    } catch {
      // a vanished pid has no cwd
    }
  }
  if (cwds.size === 0) return { ok: false, cwds, error: 'readlink_failed' }
  return { ok: true, cwds }
}

/** How long the second question of readFoldersTwice may take: a first one that hung has used its time. */
export const FOLDERS_AGAIN_TIMEOUT_MS = 10_000

/**
 * The folder each of these programs runs in (readProcessCwds), asked once more for those it did not say.
 * `untold`: the ones that still run and whose folder neither answer said. One that has ended since is
 * not among them: it runs nowhere. For the owner's Restart, where one question that failed decided
 * whether an agent came back (RESTARTFIX9). `spareMs`: the time the caller can give the second question,
 * read once the first one is over; with less than a second to spare it is not asked.
 * @param {{ platform: string, exec: Exec, pids: number[], pidAlive: (pid: number) => boolean, spareMs?: () => number }} params
 * @returns {Promise<{ cwds: Map<number, string>, untold: number[] }>}
 */
export async function readFoldersTwice({ platform, exec, pids, pidAlive, spareMs = () => FOLDERS_AGAIN_TIMEOUT_MS }) {
  const { cwds } = await readProcessCwds({ platform, exec, pids })
  const untold = () => pids.filter((pid) => !cwds.has(pid) && pidAlive(pid))
  const again = untold()
  const timeoutMs = Math.min(FOLDERS_AGAIN_TIMEOUT_MS, spareMs())
  if (again.length === 0 || timeoutMs < 1_000) return { cwds, untold: again }
  const second = await readProcessCwds({ platform, exec, pids: again, timeoutMs })
  for (const [pid, cwd] of second.cwds) cwds.set(pid, cwd)
  return { cwds, untold: untold() }
}

function normDir(path) {
  return String(path ?? '').trim().replace(/[\\/]+$/, '')
}

/** The spellings a folder may be reported under: as given, and its realpath. */
function folderSpellings(cwd, realpath) {
  const out = new Set()
  const given = normDir(cwd)
  if (!given) return out
  out.add(given)
  if (typeof realpath === 'function') {
    try {
      const real = normDir(realpath(given))
      if (real) out.add(real)
    } catch {
      // a folder that cannot be resolved is compared as spelled
    }
  }
  return out
}

/**
 * The claude pids whose working directory is the agent folder. The kernel
 * reports the PHYSICAL path (symlinks resolved, the on-disk letter case);
 * the folder may be recorded through a symlink, so it is compared both as
 * spelled and by its realpath (F1).
 * @param {{ processes: ProcessRow[], cwds: Map<number, string>, cwd: string | null,
 *   realpath?: (path: string) => string }} params
 * @returns {number[]}
 */
export function findClaudePidsByCwd({ processes, cwds, cwd, realpath }) {
  const want = folderSpellings(cwd, realpath)
  if (want.size === 0) return []
  return claudeCandidates(processes)
    .filter((p) => cwds.has(p.pid) && want.has(normDir(cwds.get(p.pid))))
    .map((p) => p.pid)
}

/**
 * The nearest claude ABOVE a pid: the agent's daemon is claude's MCP child
 * (with a launcher such as bin/bgos-launch.mjs between them), so its claude is
 * found from the daemon's pid on every platform, win32 included, where neither
 * a cwd lookup nor (from an older daemon) a published claudePid exists (F2).
 * Null when none is listed above it; a ppid cycle (pid reuse) ends the walk.
 * Windows never reparents: a child keeps its DEAD parent's pid as its parent,
 * and Windows hands that number out again. A "parent" that started after its
 * child is a stranger on a reused pid, so the walk stops there (the rule of
 * lib/agent-state.ts readClaudeAncestorWin32). A dead parent is not listed and
 * stops it too.
 * @param {ProcessRow[]} processes
 * @param {number} pid
 * @returns {number | null}
 */
export function nearestClaudeAncestor(processes, pid) {
  return walkToClaude(processes, pid, { startsKnown: false }).pid
}

/**
 * The walk under nearestClaudeAncestor. With `startsKnown` (the check up's and the sweep's proof of a
 * process of record, findAgentClaudePids) a link whose start cannot be read stops it as well: it may be
 * a stranger on a reused pid, which only its start could tell. `startUnknown` says that is why it stopped.
 * @param {ProcessRow[]} processes
 * @param {number} pid
 * @param {{ startsKnown: boolean }} opts
 * @returns {{ pid: number | null, startUnknown: boolean }}
 */
function walkToClaude(processes, pid, { startsKnown }) {
  const byPid = new Map((Array.isArray(processes) ? processes : []).map((p) => [p.pid, p]))
  const seen = new Set([pid])
  const known = (p) => typeof p.startedAtMs === 'number' && Number.isFinite(p.startedAtMs)
  let current = byPid.get(pid)
  while (current) {
    const parent = byPid.get(current.ppid)
    if (!parent || seen.has(parent.pid)) return { pid: null, startUnknown: false }
    if (known(parent) && known(current) && parent.startedAtMs > current.startedAtMs) return { pid: null, startUnknown: false }
    if (startsKnown && (!known(parent) || !known(current))) return { pid: null, startUnknown: true }
    if (isClaudeCommand(parent.command)) return { pid: parent.pid, startUnknown: false }
    seen.add(parent.pid)
    current = parent
  }
  return { pid: null, startUnknown: false }
}

// -- a claude of the agent, without a cwd lookup (board row 69337efa) --------------------------

/** A Claude Code session id: what hoai-core pins and passes (bin/hoai-core.mjs sessionArgsFor). */
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** Text compared case-insensitively, with '/' for either slash (a win32 path is spelled both ways). */
function folded(text) {
  return String(text ?? '').replace(/\\/g, '/').toLowerCase()
}

/**
 * Does this command line name the (folded) folder as a WHOLE argument, quoted
 * or not, or as `--flag=<folder>`, trailing slashes allowed? Never a path below
 * it: a claude installed under the folder (`<home>\.local\bin\claude.exe` for an
 * agent paired in the home folder) is not a claude run in it.
 */
function namesFolder(command, folder) {
  const text = folded(command)
  for (let at = text.indexOf(folder); at >= 0; at = text.indexOf(folder, at + 1)) {
    const before = at === 0 ? '' : text[at - 1]
    let end = at + folder.length
    while (text[end] === '/') end += 1
    const after = text[end] ?? ''
    if ((before === '' || /["'\s=]/.test(before)) && (after === '' || /["'\s]/.test(after))) return true
  }
  return false
}

/**
 * The claude pids this listing shows to be the agent's WITHOUT a cwd lookup,
 * which win32 does not have (readProcessCwds). The keep-alive sweep asks when a
 * Windows agent's launcher is found dead: a crashed agent is started at once
 * only when none is listed and nothing is unsure (lib/watcher-keepalive.mjs,
 * board row 69337efa).
 *   - its pinned session id on the command line: hoai-core starts claude with
 *     `--resume <pin>` or `--session-id <pin>`, and so does a person resuming
 *     it by hand. Only a real session id is looked for: a short one would
 *     match anything;
 *   - its folder on the command line (`--add-dir <folder>`, a wrapper's
 *     argument), as a whole argument (namesFolder); a drive root names no agent;
 *   - a process of record (the claudePid or the daemon its last state named,
 *     its pairing lock's holder) that is still the SAME process: listed with a
 *     start no later than the instant it was last known to be the agent's (a
 *     later start is a reused pid, which is neither). Itself when it is a
 *     claude, else the claude above it. With no claude visible above it (an
 *     orphaned or hung daemon, or a claude whose command line this watcher
 *     cannot read) the agent's lock holder is alive, not dead: `unsure`. The
 *     walk up stops at a dead parent and at one that started after its child
 *     (a reused pid on Windows), and at a link whose start cannot be read.
 *     One whose start cannot be read (or a record with no time) proves nothing
 *     and rules nothing out: `unsure` and `startUnknown`, so a caller that
 *     would start the agent after a quiet window holds instead.
 * Case-insensitive, either slash: over-matching only ever makes the sweep WAIT.
 * @param {{ processes: ProcessRow[], sessionIds?: Array<string | null | undefined>, cwd?: string | null,
 *   known?: Array<{ pid: number | null | undefined, atMs: number | null | undefined }> }} params
 * @returns {{ pids: number[], unsure: boolean, startUnknown: boolean }}
 */
export function findAgentClaudePids({ processes, sessionIds = [], cwd = null, known = [] }) {
  const list = Array.isArray(processes) ? processes : []
  const ids = (Array.isArray(sessionIds) ? sessionIds : []).map((id) => String(id ?? '').trim().toLowerCase()).filter((id) => SESSION_ID_RE.test(id))
  const folder = folded(cwd).trim().replace(/\/+$/, '')
  const hasFolder = folder.length > 0 && !/^[a-z]:$/.test(folder)
  const out = new Set()
  for (const p of claudeCandidates(list)) {
    const command = folded(p.command)
    if (ids.some((id) => command.includes(id)) || (hasFolder && namesFolder(p.command, folder))) out.add(p.pid)
  }
  const byPid = new Map(list.map((p) => [p.pid, p]))
  let unsure = false
  let startUnknown = false
  for (const entry of Array.isArray(known) ? known : []) {
    const pid = entry?.pid
    const p = typeof pid === 'number' && Number.isInteger(pid) && pid > 1 ? byPid.get(pid) : undefined
    if (!p) continue
    // A start this watcher cannot read, or a record with no time, proves nothing: not this agent's
    // claude (so a check up signals nothing), and no session ruled out either. `startUnknown` tells a
    // caller that would start the agent once it is quiet (the Windows task start) to hold instead.
    if (typeof p.startedAtMs !== 'number' || typeof entry.atMs !== 'number') {
      unsure = true
      startUnknown = true
      continue
    }
    if (p.startedAtMs > entry.atMs) continue
    if (isClaudeCommand(p.command)) {
      out.add(p.pid)
      continue
    }
    // The claude above it, by a walk that stops at a dead or reused parent (Windows keeps a dead
    // parent's pid and hands it out again) and at a link whose start cannot be read, which says so.
    const above = walkToClaude(list, p.pid, { startsKnown: true })
    if (above.pid !== null) out.add(above.pid)
    else {
      unsure = true
      if (above.startUnknown) startUnknown = true
    }
  }
  return { pids: [...out], unsure, startUnknown }
}

// -- a systemd unit's cgroup (F5) ----------------------------------------------------------

/**
 * `systemctl --user show -p MainPID -p ControlGroup <unit>` (key=value lines)
 * as {mainPid, controlGroup}; an inactive unit has MainPID=0 and no group.
 * @param {string} text
 * @returns {{ mainPid: number | null, controlGroup: string | null }}
 */
export function parseSystemctlShow(text) {
  const out = { mainPid: null, controlGroup: null }
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const eq = line.indexOf('=')
    if (eq < 0) continue
    const key = line.slice(0, eq).trim()
    const value = line.slice(eq + 1).trim()
    if (key === 'MainPID' && /^\d+$/.test(value) && Number(value) > 0) out.mainPid = Number(value)
    // A cgroup path is absolute and never climbs: anything else is not read.
    if (key === 'ControlGroup' && value.startsWith('/') && !value.split('/').includes('..')) out.controlGroup = value
  }
  return out
}

/** cgroup.procs (one pid per line) as pids, or null when it is not one. */
export function parseCgroupProcs(text) {
  if (typeof text !== 'string') return null
  const pids = []
  for (const line of text.split(/\r?\n/)) {
    const value = line.trim()
    if (!value) continue
    if (!/^\d+$/.test(value)) return null
    pids.push(Number(value))
  }
  return pids
}

/**
 * The members of a unit's cgroup that belong to NEITHER the supervisor nor the
 * agent's claude: what a `systemctl --user restart` kills along with them
 * (KillMode=control-group, the default both unit generations keep), and the
 * job scan under claude cannot see. A Bash tool's `nohup job &` is exactly
 * this once its shell has exited: reparented to systemd --user, out of
 * claude's tree, without the shell-snapshots marker, still in the cgroup (F5).
 * `roots` are the unit's main pid, the agent's claude and its ancestors in the
 * group, and the agent's own tmux server and run.sh: they and every process
 * under them are accounted for. A member no longer listed has exited.
 * @param {{ members: number[], processes: ProcessRow[], roots: number[] }} input
 * @returns {number[]}
 */
export function strayCgroupMembers({ members, processes, roots }) {
  const listed = new Set((Array.isArray(processes) ? processes : []).map((p) => p.pid))
  const accounted = new Set()
  for (const root of roots) {
    if (!Number.isInteger(root) || root <= 0) continue
    accounted.add(root)
    for (const p of descendantsOf(processes, root)) accounted.add(p.pid)
  }
  return (Array.isArray(members) ? members : []).filter((pid) => listed.has(pid) && !accounted.has(pid))
}
