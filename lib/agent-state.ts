/**
 * The daemon's published state: ~/.bgos-plugin-state/<id>/agent-state.json,
 * the contract between this daemon and the per-machine watcher (design
 * section 7).
 *
 * WHY (finding 9 and gap G10). The watcher's keep-alive sweep
 * restarts an agent onto a staged update, or onto an upgraded supervisor, but
 * only at a SAFE moment (design section 6), and the watcher is a different
 * process: it cannot see a turn in flight, a reply the agent still owes, an
 * open permission card or a delivery that is running. Only this daemon can.
 * Before this file nothing outside the daemon could tell a busy agent from an
 * idle one, so the only safe restart was one a human chose. The watcher also
 * needs the RUNNING version (an installed version is not a running version)
 * and the claude pid it would be restarting, and both are facts only the
 * daemon has first hand.
 *
 * The rules, each with its reason:
 *   - Exactly the section 7 fields, schemaVersion 1. The watcher parses this
 *     file; a field it does not know is noise and a missing one is a guess.
 *   - Atomic (temp file then rename): the watcher reads at any moment, and a
 *     torn read must never parse as "idle".
 *   - Written on every change of a published field and at least every 30 s,
 *     so `updatedAt` is a liveness signal: the watcher only trusts a file
 *     written in the last 120 s by a live pid.
 *   - Written by the pairing LOCK HOLDER only. Several daemons can resolve one
 *     assistant on a shared host (lib/pairing-lock.ts); a passive one (a
 *     subagent's, a `claude -p`'s) would publish its own idle state over the
 *     live agent's busy one and invite a restart mid turn.
 *   - Removed on a clean shutdown, and only when the file is still ours (a
 *     rival may have become the holder and written its own).
 *   - Never throws: publishing is telemetry, and a full disk must not take a
 *     live agent down.
 *
 * `turnInFlight` is the hook turn state (set at UserPromptSubmit, cleared at
 * Stop); server.ts also counts a turn whose child agent is still working
 * after its parent's Stop, because restarting then kills that child mid job
 * (finding 9). `lastActivityAt` is the newest of the activity times the
 * daemon knows AND the moment it was last seen going busy or going idle, so
 * the watcher's quiet window starts when the work ended, not when it began.
 *
 * `turnSignal` (code review F1) says whether `turnInFlight` means
 * anything: 'hooks' while this daemon's hook rail follows a live session of
 * its own (an event consumed, and the last one not that session's SessionEnd:
 * delta review F2, hookTurnSignal), else 'none'. A clone agent whose folder
 * registers no BGOS hooks (the whole fleet on KC's Mac when it was reviewed)
 * never sees one, so
 * its turnInFlight is false for good, and the watcher must not read that as
 * idle. The one field added to section 7, at schemaVersion 1: the watcher's
 * parser ignores a field it does not know, and the meaning of every other
 * field is unchanged. For the same agents `lastActivityAt` also counts the
 * transcript it is writing (readSessionTranscript), and `sessionId` falls
 * back to the transcript the binding chain proved, so the watcher can stat
 * the transcript and the spool itself.
 */

import { randomBytes } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

import { isSessionIdLike } from '../bin/hoai-core.mjs'
import { STALE_TURN_MS } from './keepalive-plan.mjs'
import { type BindingSource, POSITIVE_BINDING_SOURCES } from './session-binding.js'
import {
  isKeepaliveSessionProcess,
  readProcessAncestry,
  readProcessComm,
  type SyncExecResult,
  validAssistantId,
} from './update-readiness.js'

export const AGENT_STATE_FILE_NAME = 'agent-state.json'
/** The conversation the account card is about, for the next daemon of the same claude (createAccountSessionStore). */
export const ACCOUNT_SESSION_FILE_NAME = 'account-session.json'
export const AGENT_STATE_SCHEMA_VERSION = 1
/** The longest the file may go unwritten while this daemon holds the lock. */
export const AGENT_STATE_MAX_INTERVAL_MS = 30_000

/** The file, field for field and in this order (design section 7). */
export interface AgentState {
  schemaVersion: 1
  assistantId: string
  pid: number
  claudePid: number | null
  runningVersion: string | null
  pendingRestartVersion: string | null
  turnInFlight: boolean
  turnSignal: TurnSignal
  pendingMessages: number
  pendingPermissions: number
  activeOperations: number
  /** Thread turns, their background steps and By the way forks: what an update's restart would stop. */
  threadWork: number
  lastActivityAt: string | null
  /** When the first owner message the daemon still owes a reply to reached it (helperwedge finding 3). */
  ownerWaitingSince: string | null
  sessionId: string | null
  sessionGeneration?: string
  updatedAt: string
  /**
   * Whether this daemon would update by itself now (the owner's switch and BGOS_AUTO_UPDATE). The watcher's
   * update deadline never restarts an agent that says false. Absent from a daemon older than the field.
   */
  autoUpdateEnabled?: boolean
  /** Questions this agent has asked and not had answered (cards, plans, pending asks): the deadline waits on them. */
  openAsks?: number
}

/** Where turnInFlight comes from: the hook rail, or nothing at all. */
export type TurnSignal = 'hooks' | 'none'

/** What the daemon reads off its live state for one publish. */
export interface AgentStateSnapshot {
  assistantId: string | number | null | undefined
  claudePid: number | null
  runningVersion: string | null | undefined
  pendingRestartVersion: string | null | undefined
  turnInFlight: boolean
  turnSignal: TurnSignal
  pendingMessages: number
  pendingPermissions: number
  activeOperations: number
  threadWork?: number
  /** Every activity time the daemon knows (epoch ms; null when never). */
  activityAtMs: Array<number | null | undefined>
  /** oldestOwnerWaitMs over the pending inbounds: null when no owner message is owed. */
  ownerWaitingSinceMs?: number | null
  sessionId: string | null | undefined
  sessionGeneration?: string
  autoUpdateEnabled?: boolean
  openAsks?: number
}

export type AccountSession = { sessionId: string; sessionGeneration: string }

/** Where a tracker keeps its session for the daemon that comes after it under the same claude. */
export type AccountSessionStore = {
  /** The session the last daemon of THIS claude wrote, null for none, undefined while nobody can say yet. */
  read(): AccountSession | null | undefined
  write(session: AccountSession | null): void
}

/** The tracker's store: one small file beside agent-state.json. `claude` is the claude this daemon runs under, by its pid
 *  and its start (a pid alone may be another process's by now), null while nobody can say. */
export function createAccountSessionStore(deps: {
  path: string
  claude: () => { pid: number; startedAtMs: number | null } | null
}): AccountSessionStore {
  return {
    read() {
      const claude = deps.claude()
      if (claude === null) return undefined
      if (claude.startedAtMs === null) return null
      try {
        const kept = JSON.parse(readFileSync(deps.path, 'utf8'))
        return kept?.schemaVersion === 1 && kept.claudePid === claude.pid && kept.claudeStartedAtMs === claude.startedAtMs &&
          isSessionIdLike(kept.sessionId) && /^[0-9a-f]{32}$/.test(kept.sessionGeneration)
          ? { sessionId: kept.sessionId, sessionGeneration: kept.sessionGeneration } : null
      } catch {
        return null
      }
    },
    write(session) {
      const claude = deps.claude()
      if (session !== null && claude === null) return
      try {
        if (session === null || claude!.startedAtMs === null) return void unlinkSync(deps.path)
        const body = { schemaVersion: 1, claudePid: claude!.pid, claudeStartedAtMs: claude!.startedAtMs, ...session }
        writeFileSync(`${deps.path}.tmp`, JSON.stringify(body), { mode: 0o600 })
        renameSync(`${deps.path}.tmp`, deps.path)
      } catch {
        // Nothing kept, or it could not be: the next daemon gives the conversation a generation of its own.
      }
    },
  }
}

/** A conversation can resume under the same process and ID. Remember a
 * generation only until an observed end, start or ID change. While no ID is
 * known there is no session to answer for, and the same one coming back is
 * still the same: every end and start of one reaches onHook. A daemon that
 * starts again under the same claude goes on with the generation of the one
 * before it (`store`): the hook lines written in between are still to come. */
export function createAccountSessionTracker(store?: AccountSessionStore) {
  let active: AccountSession | null = null
  let ended = false
  let restored = store === undefined
  const restore = () => {
    if (restored) return true
    const kept = store!.read()
    if (kept === undefined) return false
    restored = true
    active = kept
    return true
  }
  const set = (session: AccountSession | null) => {
    active = session
    restored = true
    store?.write(session)
  }
  return {
    onHook(name: string, id: string) {
      const known = restore()
      ended = name === 'SessionEnd'
      if (ended || name === 'SessionStart' || (known && id && id !== active?.sessionId)) set(null)
    },
    current(sessionId: string | null | undefined): AccountSession | null {
      if (ended || !sessionId || !isSessionIdLike(sessionId) || !restore()) return null
      if (active?.sessionId !== sessionId) set({ sessionId, sessionGeneration: randomBytes(16).toString('hex') })
      return active
    },
  }
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function isoOrNull(ms: number | null | undefined): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null
  try {
    return new Date(ms).toISOString()
  } catch {
    return null
  }
}

/**
 * The file body, or null when there is no digits-only assistant id to key it
 * by (the watcher addresses agents by id; a cwd-hash state dir has none).
 */
export function buildAgentState(
  input: Omit<AgentStateSnapshot, 'activityAtMs'> & {
    pid: number
    lastActivityAtMs: number | null
    nowMs: number
  },
): AgentState | null {
  const assistantId = validAssistantId(input.assistantId)
  if (!assistantId) return null
  const claudePid =
    typeof input.claudePid === 'number' && Number.isInteger(input.claudePid) && input.claudePid > 1
      ? input.claudePid
      : null
  const session = text(input.sessionId)
  return {
    schemaVersion: AGENT_STATE_SCHEMA_VERSION,
    assistantId,
    pid: input.pid,
    claudePid,
    runningVersion: text(input.runningVersion),
    pendingRestartVersion: text(input.pendingRestartVersion),
    turnInFlight: input.turnInFlight === true,
    // Fail closed toward 'none': a turn signal the daemon cannot vouch for is
    // the reading under which turnInFlight proves nothing.
    turnSignal: input.turnSignal === 'hooks' ? 'hooks' : 'none',
    pendingMessages: count(input.pendingMessages),
    pendingPermissions: count(input.pendingPermissions),
    activeOperations: count(input.activeOperations),
    threadWork: count(input.threadWork),
    lastActivityAt: isoOrNull(input.lastActivityAtMs),
    ownerWaitingSince: isoOrNull(input.ownerWaitingSinceMs),
    sessionId: session && isSessionIdLike(session) ? session : null,
    ...(session && isSessionIdLike(session) && input.sessionGeneration && /^[a-f0-9]{32}$/.test(input.sessionGeneration)
      ? { sessionGeneration: input.sessionGeneration } : {}),
    updatedAt: isoOrNull(input.nowMs) ?? new Date(0).toISOString(),
    // The update deadline's facts, only when the daemon gives them: a caller that does not is read as unknown.
    ...(typeof input.autoUpdateEnabled === 'boolean' ? { autoUpdateEnabled: input.autoUpdateEnabled } : {}),
    ...(typeof input.openAsks === 'number' ? { openAsks: count(input.openAsks) } : {}),
  }
}

/**
 * Since when the daemon has owed the OWNER a reply: the first unanswered owner message of the oldest
 * chat (`firstTs`, kept when a newer message in the same chat replaces the entry; `ts` for an entry
 * from before that field). A peer's or the system's message is not the owner waiting. Null when
 * nothing is owed. The watcher's check up reads it as the delivery a frozen claude never recorded
 * (the guide's stop then send: no queue line, no user entry; helperwedge finding 3).
 */
export function oldestOwnerWaitMs(entries: Iterable<{ ts?: unknown; firstTs?: unknown; ownerInbound?: unknown }>): number | null {
  let oldest: number | null = null
  for (const entry of entries) {
    if (!entry || entry.ownerInbound !== true) continue
    const at = typeof entry.firstTs === 'number' && Number.isFinite(entry.firstTs) ? entry.firstTs : entry.ts
    if (typeof at !== 'number' || !Number.isFinite(at)) continue
    if (oldest === null || at < oldest) oldest = at
  }
  return oldest
}

/** Everything but `updatedAt`: two states with the same signature are the
 *  same news, and only the 30 s refresh may rewrite it. */
export function agentStateSignature(state: AgentState): string {
  const { updatedAt: _updatedAt, ...rest } = state
  return JSON.stringify(rest)
}

/**
 * The claude process this daemon serves: the NEAREST ancestor whose name is
 * claude (lib/update-readiness.ts isKeepaliveSessionProcess, the same name
 * rule the keepalive tier measured). `ancestry` is self first
 * (readProcessAncestry), and self is never the answer. Null when none is
 * found or the reading fails: the watcher then finds the agent's claude by its
 * working directory instead (design section 6).
 */
export function nearestClaudeAncestor(
  ancestry: number[],
  commOf: (pid: number) => string | null,
): number | null {
  try {
    if (!Array.isArray(ancestry)) return null
    for (const pid of ancestry.slice(1)) {
      if (!Number.isInteger(pid) || pid <= 1) continue
      if (isKeepaliveSessionProcess(commOf(pid))) return pid
    }
  } catch {
    return null
  }
  return null
}

// ── The claude pid on Windows (code review F2) ──────────────────────────────
//
// readProcessAncestry and readProcessComm spawn `ps`, which Windows does not
// have, and the posix name rule wants exactly 'claude' after the last '/'. So
// a Windows daemon published claudePid null forever; with no keepalive marker
// and no cwd lookup on win32 the watcher then had no way to read the agent's
// process tree, and every staged update waited in process_tree_unreadable.

/**
 * The exec cap for the Windows ancestor walk. The walk is powershell.exe's own
 * start (about 0.3 s, a few seconds on a loaded PC), one Add-Type compile
 * (about 0.25 s), one Toolhelp snapshot of the process table and one handle
 * per hop up to the first claude, usually three hops (the daemon, its
 * launcher, the claude): about 2 s in all on a busy PC. 10 s leaves that
 * several times over and still bounds how long a stuck probe can hold the
 * daemon's synchronous tick.
 */
export const WIN32_ANCESTRY_EXEC_TIMEOUT_MS = 10_000

/**
 * The C# half of the Windows ancestor walk, compiled once per call by
 * Add-Type. Three calls, no WMI anywhere:
 *
 *   Snap()   ONE CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS): every pid to
 *            [parent pid, image name]. INVALID_HANDLE_VALUE, a first entry
 *            that cannot be read, or a listing that ends on anything but
 *            ERROR_NO_MORE_FILES throws; the handle is closed in a finally.
 *   Hop()    ONE OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION) for a pid the
 *            walk reached: its creation time (GetProcessTimes, as epoch ms)
 *            and, when asked (a node hop), its command line
 *            (NtQueryInformationProcess class 60,
 *            ProcessCommandLineInformation). Null only when the pid is gone
 *            (OpenProcess answers ERROR_INVALID_PARAMETER). Access denied and
 *            every other failure throws, so the call exits non-zero and reads
 *            as no reading, never as "no claude". Both readings come off the
 *            same handle, so they belong to the same process, and the handle
 *            is closed in a finally.
 *
 * Written without a double quote: the two DLL names are spelled ~kernel32.dll~
 * and ~ntdll.dll~, and PowerShell turns ~ into a double quote before it
 * compiles (see win32AncestryCommand). No single quote either, since the whole
 * source sits in one single quoted PowerShell string. C# 5 syntax only: Windows
 * PowerShell compiles with the .NET Framework compiler.
 */
const WIN32_ANCESTRY_CS = [
  'using System; using System.Collections.Generic; using System.ComponentModel; using System.Runtime.InteropServices;',
  'public static class HoaiAncestry {',
  '[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct PE { public uint dwSize; public uint cntUsage; public uint pid; public IntPtr heap; public uint mod; public uint threads; public uint ppid; public int pri; public uint flags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string exe; }',
  '[StructLayout(LayoutKind.Sequential)] public struct US { public ushort Length; public ushort MaximumLength; public IntPtr Buffer; }',
  '[DllImport(~kernel32.dll~, SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);',
  '[DllImport(~kernel32.dll~, SetLastError = true, CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr h, ref PE e);',
  '[DllImport(~kernel32.dll~, SetLastError = true, CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr h, ref PE e);',
  '[DllImport(~kernel32.dll~, SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);',
  '[DllImport(~kernel32.dll~, SetLastError = true)] static extern bool GetProcessTimes(IntPtr h, out long created, out long exited, out long kernel, out long user);',
  '[DllImport(~kernel32.dll~, SetLastError = true)] static extern bool CloseHandle(IntPtr h);',
  '[DllImport(~ntdll.dll~)] static extern int NtQueryInformationProcess(IntPtr h, int cls, IntPtr buf, int len, out int ret);',
  '[DllImport(~ntdll.dll~)] static extern int RtlNtStatusToDosError(int status);',
  'public static Dictionary<long, object[]> Snap() {',
  'IntPtr h = CreateToolhelp32Snapshot(2, 0);',
  'if (h == new IntPtr(-1) || h == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());',
  'try {',
  'Dictionary<long, object[]> m = new Dictionary<long, object[]>();',
  'PE e = new PE(); e.dwSize = (uint)Marshal.SizeOf(typeof(PE));',
  'if (!Process32FirstW(h, ref e)) throw new Win32Exception(Marshal.GetLastWin32Error());',
  'do { m[(long)e.pid] = new object[] { (long)e.ppid, e.exe }; } while (Process32NextW(h, ref e));',
  'int last = Marshal.GetLastWin32Error(); if (last != 18) throw new Win32Exception(last);',
  'return m;',
  '} finally { CloseHandle(h); }',
  '}',
  'public static object[] Hop(long pid, bool wantCommand) {',
  'IntPtr h = OpenProcess(0x1000, false, (uint)pid);',
  'if (h == IntPtr.Zero) { int e = Marshal.GetLastWin32Error(); if (e == 87) return null; throw new Win32Exception(e); }',
  'try {',
  'long created, exited, kernel, user;',
  'if (!GetProcessTimes(h, out created, out exited, out kernel, out user)) throw new Win32Exception(Marshal.GetLastWin32Error());',
  'long ms = (created - 116444736000000000L) / 10000L;',
  'string command = null;',
  'if (wantCommand) {',
  'int len = 0x10100; IntPtr buf = Marshal.AllocHGlobal(len);',
  'try {',
  'int ret; int status = NtQueryInformationProcess(h, 60, buf, len, out ret);',
  'if (status != 0) throw new Win32Exception(RtlNtStatusToDosError(status));',
  'US us = (US)Marshal.PtrToStructure(buf, typeof(US));',
  'command = us.Buffer == IntPtr.Zero ? String.Empty : Marshal.PtrToStringUni(us.Buffer, us.Length / 2);',
  '} finally { Marshal.FreeHGlobal(buf); }',
  '}',
  'return new object[] { ms, command };',
  '} finally { CloseHandle(h); }',
  '}',
  '}',
].join(' ')

/**
 * One PowerShell call that takes ONE Toolhelp snapshot of the process table,
 * follows the parent pids up from `ownPid` in memory, and stops at the first
 * claude, so only the short chain is opened and printed.
 *
 * Why no WMI. Every Win32_Process read pays for a listing of the whole table
 * on the provider side: the full Get-CimInstance listing took 10.5 to 11.9 s
 * on a busy PC (860 processes), a `-Filter 'ProcessId=N'` per link costs as
 * much, and even a keyed GetInstance by Handle measured about 9.6 s per hop
 * there, so a two hop walk took 19.4 s and failed its 10 s cap every time. WMI
 * is the cost. A Toolhelp snapshot is one kernel call that lists every pid,
 * parent pid and image name, and walked the same chain in 870 ms (2.0 s with
 * PowerShell's own start and the 0.25 s compile).
 *
 * Per hop the walk opens the pid once with PROCESS_QUERY_LIMITED_INFORMATION
 * (WIN32_ANCESTRY_CS Hop): the start time always, for the reuse rule the
 * reader enforces, and the command line only for a node, the one image whose
 * command line decides whether it is a claude (the npm cli.js install).
 *
 * The walk stops at the first process, self excluded, whose name is claude or
 * claude.exe, or a node whose command line runs Claude Code's cli.js (the
 * isWin32ClaudeProcess rule; readClaudeAncestorWin32 re-checks every link and
 * every start time, so this stop only saves hops). It also stops at a parent
 * created after its child (a reused pid, refused by the reader), at a process
 * that is its own parent, at a pid that is gone (not in the snapshot, or gone
 * by the time it is opened), and after 64 links. Any other failure (an invalid
 * snapshot handle, access denied on a hop, a start time or command line that
 * cannot be read, the compile) is caught at the top and exits 1, so the call
 * reads as no reading, never as "no claude".
 *
 * The JSON is round 1's: ProcessId, ParentProcessId, Name, CreationDate (epoch
 * ms, converted from the FILETIME in C#, so never a locale formatted date) and
 * CommandLine (null but for a node). Ids are int64. No double quote anywhere
 * in the script: Node escapes one as \" on the Windows command line, and a
 * -Command must not depend on how that is read back (the C# spells its quotes
 * ~ and the cli.js lookahead spells them \x22 and \x27). Null for a pid that is
 * not a positive integer (it is the one value interpolated).
 */
export function win32AncestryCommand(ownPid: number): { file: string; args: string[] } | null {
  if (!Number.isInteger(ownPid) || ownPid <= 0) return null
  const cliRe = String.raw`'[\\/]@anthropic-ai[\\/]claude-code[\\/]cli\.m?js(?=[\x22\x27\s]|$)'`
  const script = [
    `$p = ${ownPid};`,
    "$ErrorActionPreference = 'Stop';",
    'try {',
    `$src = '${WIN32_ANCESTRY_CS}'.Replace('~', [string][char]34);`,
    'Add-Type -TypeDefinition $src;',
    '$m = [HoaiAncestry]::Snap();',
    '$out = @();',
    '$prev = $null;',
    'for ($i = 0; $i -lt 64 -and $p -gt 0; $i++) {',
    'if (-not $m.ContainsKey([int64]$p)) { break };',
    '$e = $m[[int64]$p];',
    '$pp = [int64]$e[0];',
    '$n = [string]$e[1];',
    String.raw`$node = $n -match '^node(\.exe)?$';`,
    '$h = [HoaiAncestry]::Hop([int64]$p, $node);',
    'if ($null -eq $h) { break };',
    '$c = [int64]$h[0];',
    '$l = $(if ($node) { [string]$h[1] } else { $null });',
    '$out += [pscustomobject]@{ ProcessId = [int64]$p; ParentProcessId = $pp; Name = $n; CreationDate = $c; CommandLine = $l };',
    String.raw`if ($i -gt 0 -and ($n -match '^claude(\.exe)?$' -or $l -match ${cliRe})) { break };`,
    'if ($null -ne $prev -and $c -gt $prev) { break };',
    'if ($pp -eq [int64]$p) { break };',
    '$prev = $c;',
    '$p = $pp',
    '};',
    'ConvertTo-Json -Compress -InputObject $out',
    '} catch { [Console]::Error.WriteLine([string]$_); exit 1 }',
  ].join(' ')
  return { file: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', script] }
}

interface Win32ProcessLink {
  pid: number
  ppid: number
  name: string
  command: string | null
  createdAtMs: number | null
}

function parseWin32Ancestry(stdout: string): Win32ProcessLink[] | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(String(stdout ?? ''))
  } catch {
    return null
  }
  const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : []
  const out: Win32ProcessLink[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') return null
    const row = item as Record<string, unknown>
    if (!Number.isInteger(row.ProcessId) || !Number.isInteger(row.ParentProcessId)) return null
    out.push({
      pid: row.ProcessId as number,
      ppid: row.ParentProcessId as number,
      name: typeof row.Name === 'string' ? row.Name : '',
      command: typeof row.CommandLine === 'string' ? row.CommandLine : null,
      createdAtMs: typeof row.CreationDate === 'number' && Number.isFinite(row.CreationDate) ? row.CreationDate : null,
    })
  }
  return out
}

/** Claude Code's npm entry point on a command line, quoted or not. */
const CLAUDE_CODE_CLI_RE = /[\\/]@anthropic-ai[\\/]claude-code[\\/]cli\.m?js(?=["'\s]|$)/i

/** node or node.exe: the one image whose command line says whether it is a claude. */
const WIN32_NODE_IMAGE_RE = /^node(\.exe)?$/i

/**
 * Is this Windows process a claude session? The native binary by its image
 * name (claude.exe, or claude), or a node running Claude Code's cli.js, which
 * is what the npm install's claude.cmd shim starts (the path is quoted there,
 * so the match allows a closing quote). Anything that merely mentions claude
 * is not one.
 */
export function isWin32ClaudeProcess(proc: { name: string | null | undefined; command: string | null | undefined }): boolean {
  const name = String(proc.name ?? '').trim().toLowerCase()
  if (name === 'claude.exe' || name === 'claude') return true
  if (name !== 'node.exe' && name !== 'node') return false
  return CLAUDE_CODE_CLI_RE.test(String(proc.command ?? ''))
}

/**
 * One look for the claude ancestor. `readable: false` when the process list
 * could not be read at all (the probe timed out, exited non-zero, printed
 * something cut short or a chain without this process, or could not start),
 * which says nothing about whether
 * a claude is there; otherwise the pid, or null when the chain was read and
 * holds no claude (HOAI board row 7046de2a: a timed out probe used to read as
 * the second, and was held for 10 minutes).
 */
export type ClaudeAncestorReading = { readable: true; pid: number | null; startedAtMs?: number | null } | { readable: false }

/** A synchronous exec (lib/service-supervision.mjs defaultExecSync) that may
 *  be handed its own cap; an exec that ignores the cap is still accepted. */
export type AncestryExec = (file: string, args: string[], opts?: { timeoutMs?: number }) => SyncExecResult

/**
 * The claude this daemon serves on Windows: the NEAREST ancestor that
 * isWin32ClaudeProcess accepts, self excluded. Windows reuses pids, so a
 * "parent" created after its child is a stranger that inherited a dead
 * parent's pid, and the walk stops there rather than adopt it: a chain that
 * was read, with no claude in it. The one PowerShell call is capped at
 * WIN32_ANCESTRY_EXEC_TIMEOUT_MS; a call killed at the cap is no reading
 * (fail closed: no pid, so no signed browser turn), and so is a link the walk
 * needs printed without its start time, or a node printed without its command
 * line. Never throws.
 */
export function readClaudeAncestorWin32(
  ownPid: number,
  execSync: AncestryExec,
): ClaudeAncestorReading {
  try {
    const cmd = win32AncestryCommand(ownPid)
    if (!cmd) return { readable: true, pid: null }
    const result = execSync(cmd.file, cmd.args, { timeoutMs: WIN32_ANCESTRY_EXEC_TIMEOUT_MS })
    if (result.code !== 0) return { readable: false }
    const links = parseWin32Ancestry(result.stdout)
    if (!links) return { readable: false }
    const byPid = new Map(links.map((link) => [link.pid, link]))
    // This process is alive, so a chain without it read nothing (a snapshot
    // that somehow missed this pid ends the walk at once and prints []).
    if (!byPid.has(ownPid)) return { readable: false }
    const seen = new Set<number>()
    let child = byPid.get(ownPid)
    while (child && !seen.has(child.pid)) {
      seen.add(child.pid)
      const parent = byPid.get(child.ppid)
      if (!parent || parent.pid <= 0 || parent.pid === child.pid) break
      // The script exits non-zero when it cannot read a start time or a node's
      // command line, so a link printed without one is a reading cut short: a
      // missing start time cannot be checked for reuse, and a node without its
      // command line cannot be told from the npm claude.
      if (parent.createdAtMs === null || child.createdAtMs === null) return { readable: false }
      if (parent.createdAtMs > child.createdAtMs) break
      if (WIN32_NODE_IMAGE_RE.test(parent.name.trim()) && parent.command === null) return { readable: false }
      // Its start rides along: the daemon stamps its claude with it (lib/claude-stamp.mjs), so no second
      // call is needed. GetProcessTimes here and CreationDate in the watcher's listing (lib/process-tree.mjs
      // WIN32_PROCESS_SCRIPT) are the same creation time, both cut to whole ms; were they ever to differ,
      // the claude would read as unstamped and the watcher would hold.
      if (isWin32ClaudeProcess(parent)) return { readable: true, pid: parent.pid, startedAtMs: parent.createdAtMs }
      child = parent
    }
    return { readable: true, pid: null }
  } catch {
    return { readable: false }
  }
}

/** readClaudeAncestorWin32's pid, null for no claude and for no reading. */
export function nearestClaudeAncestorWin32(
  ownPid: number,
  execSync: AncestryExec,
): number | null {
  const reading = readClaudeAncestorWin32(ownPid, execSync)
  return reading.readable ? reading.pid : null
}

/**
 * The claude ancestor on this platform: PowerShell on win32, ps elsewhere.
 * Only the win32 walk tells a failed read from an absence; a ps walk's every
 * answer is a reading, as it always was, so macOS and Linux keep their hold.
 */
export function readClaudeAncestor(input: {
  platform: string
  ownPid: number
  execSync: AncestryExec
}): ClaudeAncestorReading {
  if (input.platform === 'win32') return readClaudeAncestorWin32(input.ownPid, input.execSync)
  const pid = nearestClaudeAncestor(readProcessAncestry(input.ownPid, input.execSync), (p) =>
    readProcessComm(p, input.execSync),
  )
  return { readable: true, pid }
}

/** readClaudeAncestor's pid, null for no claude and for no reading. */
export function findClaudeAncestor(input: {
  platform: string
  ownPid: number
  execSync: AncestryExec
}): number | null {
  const reading = readClaudeAncestor(input)
  return reading.readable ? reading.pid : null
}

/**
 * The turn signal the hook rail can vouch for: 'hooks' only while it follows
 * a LIVE session of this daemon's own. `lastEventAtMs` is the last consumed
 * event (null: none yet, so nothing backs turnInFlight); `endedSessionId` is
 * the session whose SessionEnd was the last event consumed, null once any
 * other event was admitted after it.
 *
 * WHY (delta review F2). The signal used to turn 'hooks' at the first event
 * and stay so for the process's life. A /clear ends the bound session: the
 * intake unbinds, and the binder's hook binding still names the OLD
 * transcript and outranks every other proof, so the new session's events are
 * refused as unproven until a delivered prompt binds it. Through all of that
 * turnInFlight stayed false and the file still said 'hooks', so the watcher
 * applied its 10 min window to a keyboard job the rail could not see.
 */
export function hookTurnSignal(rail: { lastEventAtMs: number | null; endedSessionId: string | null }): TurnSignal {
  return rail.lastEventAtMs !== null && rail.endedSessionId === null ? 'hooks' : 'none'
}

/** The two reads readSessionTranscript makes, injectable. */
export interface TranscriptActivityFs {
  mtimeMs: (path: string) => number | null
  listDir: (dir: string) => string[]
}

const nodeTranscriptActivityFs: TranscriptActivityFs = {
  mtimeMs: (path) => {
    try {
      return statSync(path).mtimeMs
    } catch {
      return null
    }
  },
  listDir: (dir) => {
    try {
      return readdirSync(dir)
    } catch {
      return []
    }
  },
}

/** How many dirs below <session id>/subagents/ readSessionTranscript looks
 *  for agent files: workflows/<run id>/ is two, one more is slack. */
export const SUBAGENT_DIR_DEPTH = 3

/** What the transcripts say about this agent (code review F1). */
export interface SessionTranscriptReading {
  /** The newest write to this session's transcript files, or null. */
  activityMs: number | null
  /** The session the binding chain PROVED, or null. */
  sessionId: string | null
}

/**
 * Read the activity and the session off the transcripts, for an agent whose
 * hook rail may be silent (F1). `resolve` is the session binder's answer
 * (lib/session-binding.ts resolve()) with ANY binding source. Only a POSITIVE
 * binding narrows the reading to that one transcript; anything less (a
 * newest-mtime guess, its sticky keep, a binding to a session that ended, no
 * binding at all) ADDS the whole
 * folder, so a wrong guess only makes the agent look busier, which is the
 * safe direction for a restart (delta review F3: a guess used to REPLACE the
 * folder with a neighbour's file, and the agent's own long subagent job read
 * as quiet). The session id is published only from a positive binding: it
 * names a transcript and a spool the watcher stats, and the pin rules key on
 * it. The activity is the newest of:
 *   - the transcript itself;
 *   - its subagents' files, which Claude Code 2.1 writes beside it, so a long
 *     Task subagent or workflow moves no byte of the main transcript: a Task
 *     subagent at <project dir>/<session id>/subagents/agent-<id>.jsonl, a
 *     workflow's agents two levels further down, at
 *     subagents/workflows/<run id>/agent-<id>.jsonl (both seen on disk under
 *     2.1.292). Every .jsonl up to SUBAGENT_DIR_DEPTH dirs below subagents/
 *     counts;
 *   - while the binder cannot PROVE which transcript is ours, every transcript
 *     in the project dir and the subagents of each one written in the last
 *     STALE_TURN_MS: someone in this agent's folder is writing, and it may be
 *     the agent. The window bounds the walk (a long lived folder holds
 *     hundreds of transcripts) at the watcher's own stale turn horizon.
 * Never throws; a missing file or dir is simply no reading.
 */
export function readSessionTranscript(input: {
  /** The binder's answer, asked inside this function so a throw from it
   *  costs the reading, never the publish. */
  resolve: () => { path: string; binding: { source: BindingSource } } | null
  projectDir: string
  fs?: TranscriptActivityFs
  /** Epoch ms the subagent window is measured from (Date.now()). */
  now?: number
  /** The session whose SessionEnd the hook rail consumed last (hookTurnSignal).
   *  A binding naming it proves only a session that is over (delta review F2:
   *  after a /clear the hook binding still names it, and the new session's
   *  transcript was never read), so it is read as a guess: the folder counts
   *  and no session is published. */
  endedSessionId?: string | null
}): SessionTranscriptReading {
  const fs = input.fs ?? nodeTranscriptActivityFs
  try {
    const now = input.now ?? Date.now()
    const times: number[] = []
    const note = (ms: number | null) => {
      if (typeof ms === 'number' && Number.isFinite(ms)) times.push(ms)
    }
    const jsonl = (dir: string) => fs.listDir(dir).filter((name) => name.endsWith('.jsonl'))
    // The .meta.json beside each agent file is a file: never walked into.
    const walk = (dir: string, depth: number): void => {
      for (const name of fs.listDir(dir)) {
        if (name.endsWith('.jsonl')) note(fs.mtimeMs(join(dir, name)))
        else if (depth > 0 && !name.endsWith('.json')) walk(join(dir, name), depth - 1)
      }
    }
    const subagentsOf = (transcript: string) =>
      walk(join(dirname(transcript), basename(transcript).replace(/\.jsonl$/, ''), 'subagents'), SUBAGENT_DIR_DEPTH)
    const resolved = input.resolve()
    let sessionId: string | null = null
    let proven = false
    if (resolved && resolved.path) {
      note(fs.mtimeMs(resolved.path))
      subagentsOf(resolved.path)
      const id = basename(resolved.path).replace(/\.jsonl$/, '')
      proven = POSITIVE_BINDING_SOURCES.includes(resolved.binding.source) && id !== input.endedSessionId
      if (proven && isSessionIdLike(id)) sessionId = id
    }
    if (!proven && input.projectDir) {
      for (const name of jsonl(input.projectDir)) {
        const path = join(input.projectDir, name)
        const ms = fs.mtimeMs(path)
        note(ms)
        if (path !== resolved?.path && typeof ms === 'number' && now - ms < STALE_TURN_MS) subagentsOf(path)
      }
    }
    return { activityMs: times.length > 0 ? Math.max(...times) : null, sessionId }
  } catch {
    return { activityMs: null, sessionId: null }
  }
}

/** The filesystem calls the writer makes, injectable so a test can prove the
 *  order (temp file first, rename last) rather than only the end result. */
export interface AgentStateFs {
  mkdir: (dir: string) => void
  writeFile: (path: string, body: string) => void
  rename: (from: string, to: string) => void
  unlink: (path: string) => void
}

const nodeAgentStateFs: AgentStateFs = {
  mkdir: (dir) => {
    mkdirSync(dir, { recursive: true })
  },
  writeFile: (path, body) => writeFileSync(path, body, { mode: 0o600 }),
  rename: (from, to) => renameSync(from, to),
  unlink: (path) => unlinkSync(path),
}

/** Write `body` through `<path>.<pid>.tmp` and a rename, creating the
 *  directory, so a reader sees the old file or the new one and never half of
 *  either. False on any failure (the temp file is cleaned up); never throws.
 *  Shared with the session pin (lib/session-pin.ts). */
export function writeTextAtomic(path: string, body: string, fs: AgentStateFs = nodeAgentStateFs): boolean {
  const tmp = `${path}.${process.pid}.tmp`
  try {
    fs.mkdir(dirname(path))
    fs.writeFile(tmp, body)
    fs.rename(tmp, path)
    return true
  } catch {
    try {
      fs.unlink(tmp)
    } catch {
      /* never created, or already gone */
    }
    return false
  }
}

/** The agent-state.json body, written atomically (writeTextAtomic). */
export function writeAgentStateAtomic(
  path: string,
  state: AgentState,
  fs: AgentStateFs = nodeAgentStateFs,
): boolean {
  return writeTextAtomic(path, `${JSON.stringify(state, null, 2)}\n`, fs)
}

/** Remove the file when it names `pid`; a file another daemon wrote is left
 *  for that daemon. True only when something was removed. Never throws. */
export function removeAgentStateIfOurs(path: string, pid: number): boolean {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { pid?: unknown } | null
    if (!parsed || parsed.pid !== pid) return false
    unlinkSync(path)
    return true
  } catch {
    return false
  }
}

/** A value recomputed at most once per `ttlMs` (a file read the 1 s publish
 *  tick must not repeat every second). */
export function memoizeFor<T>(ttlMs: number, now: () => number, compute: () => T): () => T {
  let at = Number.NEGATIVE_INFINITY
  let value: T
  return () => {
    const t = now()
    if (t - at >= ttlMs) {
      value = compute()
      at = t
    }
    return value
  }
}

/**
 * A reading kept FOREVER once it answers, and retried at most once per
 * `retryMs` while it does not. For the claude ancestor: it cannot change under
 * a live daemon (when that claude dies our stdin closes and we exit), the
 * ancestry walk is a chain of synchronous `ps` spawns (one PowerShell call
 * on Windows), and a host where it cannot answer (a claude under another
 * process name) must not pay for it every second.
 */
export function memoizeUntilFound<T>(
  retryMs: number,
  now: () => number,
  compute: () => T | null,
): () => T | null {
  let found: T | null = null
  let triedAt = Number.NEGATIVE_INFINITY
  return () => {
    if (found !== null) return found
    const t = now()
    if (t - triedAt < retryMs) return null
    triedAt = t
    try {
      found = compute()
    } catch {
      found = null
    }
    return found
  }
}

/**
 * memoizeUntilFound for the claude ancestor, telling a failed read from an
 * absence (HOAI board row 7046de2a). A found pid is kept forever; a reading
 * that found no claude is held for `retryMs`, as before, and so is a read that
 * throws; a reading that could not be taken (on a busy Windows PC the probe can
 * run past its exec cap) is retried after `unreadableRetryMs`, doubling while
 * it keeps failing and never held longer than `retryMs`, so one slow probe no
 * longer reads as "no claude" for 10 minutes, and a PC where the probe never
 * answers does not pay for it every half minute.
 *
 * `log` hears about it ONCE: the first read that could not be taken (the
 * reason every browser call is unsigned until a retry answers), and then the
 * pid when a later try finds it. A PC where the probe keeps failing does not
 * fill the log with one line per retry. A log that throws changes nothing.
 */
export function memoizeAncestorReading(
  retryMs: number,
  unreadableRetryMs: number,
  now: () => number,
  read: () => ClaudeAncestorReading,
  log: (line: string) => void = () => {},
): () => number | null {
  let found: number | null = null
  let triedAt = Number.NEGATIVE_INFINITY
  let holdMs = 0
  let unreadable = 0
  let failures = 0
  const say = (line: string) => {
    try {
      log(line)
    } catch {
      // the log is a courtesy; the reading stands without it
    }
  }
  return () => {
    if (found !== null) return found
    const t = now()
    if (t - triedAt < holdMs) return null
    triedAt = t
    let reading: ClaudeAncestorReading
    try {
      reading = read()
    } catch {
      reading = { readable: true, pid: null }
    }
    if (reading.readable) {
      unreadable = 0
      found = reading.pid
      holdMs = retryMs
      if (found !== null && failures > 0) say(`claude ancestor ${found} found after ${failures} unreadable tries; browser turns can be signed`)
    } else {
      unreadable += 1
      failures += 1
      holdMs = Math.min(unreadableRetryMs * 2 ** Math.min(unreadable - 1, 30), retryMs)
      if (failures === 1) {
        say(`claude ancestor could not be read (the process probe failed or ran past its cap); browser turns stay unsigned, retrying in ${Math.round(holdMs / 1000)} s with backoff`)
      }
    }
    return found
  }
}

export type AgentStateTick = 'written' | 'unchanged' | 'skipped' | 'failed'

/**
 * The publish loop's state machine. The caller ticks it often (server.ts:
 * every second, plus a poke on every hook event); it writes only when the
 * published fields changed or the 30 s refresh is due, so a tick costs one
 * small object and a string compare.
 */
export class AgentStatePublisher {
  private readonly deps: {
    path: string
    pid: number
    now: () => number
    snapshot: () => AgentStateSnapshot
    shouldPublish: () => boolean
    write?: (path: string, state: AgentState) => boolean
    maxIntervalMs?: number
  }
  private lastSignature: string | null = null
  private lastWriteAt = Number.NEGATIVE_INFINITY
  private lastBusyAt: number | null = null
  private wasBusy = false
  private stopped = false

  constructor(deps: AgentStatePublisher['deps']) {
    this.deps = deps
  }

  tick(): AgentStateTick {
    if (this.stopped) return 'skipped'
    try {
      if (!this.deps.shouldPublish()) {
        // Lost (or never had) the lock: the holder publishes. Forget what we
        // wrote, so regaining the lock publishes at once.
        this.lastSignature = null
        return 'skipped'
      }
      const now = this.deps.now()
      const snap = this.deps.snapshot()
      const busy =
        snap.turnInFlight === true ||
        count(snap.pendingMessages) > 0 ||
        count(snap.pendingPermissions) > 0 ||
        count(snap.activeOperations) > 0
      // Stamp the EDGES of busy, not every busy tick: the start and the end
      // are the news (while busy the counts themselves keep the watcher off),
      // and a stamp that moved every second would rewrite the file every
      // second for the whole length of a turn.
      if (busy !== this.wasBusy) this.lastBusyAt = now
      this.wasBusy = busy
      const times = [...(Array.isArray(snap.activityAtMs) ? snap.activityAtMs : []), this.lastBusyAt].filter(
        (t): t is number => typeof t === 'number' && Number.isFinite(t),
      )
      const state = buildAgentState({
        ...snap,
        pid: this.deps.pid,
        lastActivityAtMs: times.length > 0 ? Math.max(...times) : null,
        nowMs: now,
      })
      if (!state) return 'skipped'
      const signature = agentStateSignature(state)
      const maxInterval = this.deps.maxIntervalMs ?? AGENT_STATE_MAX_INTERVAL_MS
      if (signature === this.lastSignature && now - this.lastWriteAt < maxInterval) return 'unchanged'
      const write = this.deps.write ?? writeAgentStateAtomic
      if (!write(this.deps.path, state)) return 'failed'
      this.lastSignature = signature
      this.lastWriteAt = now
      return 'written'
    } catch {
      return 'failed'
    }
  }

  /** Clean shutdown: stop publishing and take our file away. */
  shutdown(): void {
    this.stopped = true
    removeAgentStateIfOurs(this.deps.path, this.deps.pid)
  }
}
