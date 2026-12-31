/**
 * The floor's two small files on the host (0.53.0): the ATTACHED marker and
 * the FLOOR RECORD. Plain JavaScript, node >= 18 builtins only, because the
 * blocking hook (bin/hoai-floor-hook.mjs) loads it on a bare `node`, and the
 * daemon (server.ts, under bun) loads the same file, so both sides derive
 * every path and key from one implementation.
 *
 * WHY THE HOOK NEEDS TO KNOW A DAEMON IS ATTACHED. The hook runs in EVERY
 * Claude Code session on a machine that has the plugin enabled, including a
 * person's own `claude` in some other folder and a headless `claude -p` job.
 * With no HOAI daemon behind the session there is no relay to take the ask,
 * so an `ask` becomes a terminal prompt nobody expected (or, headless, a call
 * nothing can answer). Spec 2 moment 1 and spec 8 promise that with the
 * owner's switch off nothing changes, and a HOAI agent's session is the only
 * place the switch can be on. So the daemon, while it holds its pairing lock,
 * writes a marker keyed by its PROJECT FOLDER:
 *
 *   <state>/floor/attached/<key>.json      { v, pid, at, rulesVersion }
 *
 * and the hook asks only when it finds a marker for its own session's folder
 * (CLAUDE_PROJECT_DIR, BGOS_LAUNCH_CWD, the payload's cwd, or a folder above
 * that cwd) whose pid is still alive and whose rules match. The daemon keys
 * it by its LAUNCH folder first (daemonFloorFolders), because bin/bgos-launch.mjs moves its working
 * folder to the plugin folder. A crashed daemon leaves a marker with a dead pid, which
 * reads as not attached. The key is the folder normalised (slashes, a WSL
 * `/mnt/<d>/` read as `<d>:/`, case) and hashed, so a Windows daemon behind a
 * WSL session and the session itself name the same folder the same way.
 *
 * WHY THE RELAY NEEDS THE HOOK'S RECORD. The permission request the CLI
 * sends the relay carries the tool input only as `input_preview`, and the CLI
 * CUTS a long value in the middle (truncateForPreview in Claude Code
 * 2.1.281: over 3500 code points keeps the first 2000 and the last 1500).
 * A listed action in the middle of a long command is therefore invisible to
 * the relay, and a relay that decided from the preview alone auto approved
 * it (the review's `echo <2500 a> ; rm -rf ~/work ; echo <2000 b>`). The
 * hook saw the WHOLE input, so on a match it writes, before it asks:
 *
 *   <state>/floor/asks/<key>/<at>-<pid>-<rand>.json
 *   { v, at, toolName, ruleId, ruleIds, rulesVersion, evidence, evidences,
 *     permissionMode, sessionId, toolUseId, probe: { head, tail } }
 *
 * EVERY KIND, THE MOST DANGEROUS FIRST (0.88.1). `ruleIds` names every kind
 * the call falls under, the most dangerous first, and `evidences` holds every
 * kind's command, each once, in that order. `ruleId` and `evidence` stay
 * exactly what the hook wrote before: the first kind in the list's order and
 * its own command, cut from its head. A relay a version behind reads only
 * those, so it sends exactly what it always sent; this one reads all of them.
 *
 * and the relay, synchronously and before its auto approve branch, takes the
 * record for the request (spec part 24, decision 3(b)). The request carries no
 * tool_use_id, so a record is matched by tool name, age and a PROBE: a short
 * hash of the first and of the last 40 letters and digits of the value's JSON
 * rendering, which survive the CLI's middle cut, its whitespace folding and
 * its replacement of odd characters (the probe keeps letters and digits
 * only), and which keep the command's own text out of the record. A redaction can
 * change them, so a record the probe cannot confirm is still taken when it is
 * the oldest one for that tool: a wrong pairing only ever ASKS about the
 * other request, it never lets one through unasked.
 *
 * THE EMAIL A TAP APPROVES (outgoing email modes, wire-shapes.md "Server
 * approval for a send", the reviewer, 2026-10-13). For this channel's own email_send
 * the record also carries `emailSend`, the binding the owner's card must name
 * (lib/email-send-binding.mjs): the trimmed address and subject or the email
 * id, the exact body (wire-shapes.md v6 puts it on the card), its SHA-256 and
 * its raw start. Only the hook has the whole text (the preview folds and cuts
 * it), so only the record can give the card its body. That body IS the
 * email, the same data the forwarder's spool already holds under this root,
 * so the files are written owner only, and the relay takes (deletes) the
 * record as it reads it. Its probe is the TEXT's, so a record pairs with its
 * own request and not with an older one left by a call that never asked
 * (floorRecordProbeFits).
 *
 * Every function here swallows its own filesystem errors: a floor that fails
 * because a directory is missing is worse than one that falls back.
 */

import { createHash, randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  FLOOR_EDIT_TOOLS,
  FLOOR_EVIDENCE_SEPARATOR,
  FLOOR_SHELL_TOOLS,
  HARD_FLOOR_RULES_VERSION,
  classifyFloorAll,
  isOwnSendingTool,
  isTopFloorRuleId,
} from './hard-floor-core.mjs'
import { fitFloorEvidence } from './floor-evidence.mjs'
import { emailSendBinding } from './email-send-binding.mjs'

/** The directory under the plugin state root that holds both files. */
export const FLOOR_STATE_DIR_NAME = 'floor'

/** A record the relay has not taken within this long is not for any request now. */
export const FLOOR_RECORD_MATCH_WINDOW_MS = 120_000

/** A record older than this is swept on the next read. */
export const FLOOR_RECORD_STALE_MS = 10 * 60_000

/**
 * The evidence kept in a record: the WHOLE matched simple command, up to this.
 *
 * It used to be 3500, cut from the head, and that was a hole: the part that
 * makes a command listed is often at its END (the redirect of
 * `echo "K=<4000 characters>" > .env`, the `--force` after three hundred
 * branch names), so the record kept a head the list no longer read, the
 * server answered `hold: false` and, with the owner's switch ON, the relay
 * auto approved it. The record is a local file the relay deletes when it takes
 * it, so it keeps the command whole, and the RELAY fits it to each limit by
 * dropping arguments, never the operator (lib/floor-evidence.mjs). The cut is
 * not done here because the hook has a 1.5 second budget and a hook that
 * overruns is a floor that is off. A command over this is cut from its head,
 * as before; and `evidences` (0.88.1) keeps every kind's command within this
 * much in all (recordLines): whole when they fit; else each fitted to the
 * words the list needs (lib/floor-evidence.mjs, reading at most
 * FLOOR_FIT_READ_BUDGET characters in all) or cut where it still reads its
 * kinds, whichever reads more of them. The relay still routes a body the list cannot read to the owner
 * instead of auto approving it (lib/floor-check.ts).
 */
export const FLOOR_RECORD_EVIDENCE_MAX = 64 * 1024

/** How many letters and digits each end of the probe keeps. */
export const FLOOR_PROBE_CHARS = 40

/** How many folders up from the payload's cwd the hook looks for a marker. */
export const FLOOR_ATTACH_MAX_ANCESTORS = 24

/** The plugin state root, derived exactly as lib/hook-intake.ts and the forwarder do. */
export function floorStateRoot(env = process.env, home = homedir()) {
  return (env && env.BGOS_PLUGIN_STATE_DIR) || join(home, '.bgos-plugin-state')
}

/**
 * A folder as both sides of a session name it: slashes forward, a WSL
 * `/mnt/<d>/` read as the Windows drive, no trailing slash, lower case.
 */
export function normalizeFloorFolder(folder) {
  let path = String(folder ?? '').trim().replace(/\\/g, '/')
  if (!path) return ''
  path = path.replace(/^\/\/[?.]\//, '')
  path = path.replace(/^\/mnt\/([a-z])(?=\/|$)/i, '$1:')
  path = path.replace(/\/{2,}/g, '/')
  if (path.length > 1) path = path.replace(/\/+$/, '')
  if (/^[a-z]:$/i.test(path)) path += '/'
  return path.toLowerCase()
}

/** The key a folder's marker and records live under, or '' for no folder. */
export function floorKey(folder) {
  const normalized = normalizeFloorFolder(folder)
  if (!normalized) return ''
  return createHash('sha256').update(normalized).digest('hex').slice(0, 32)
}

export function attachedMarkerPath(root, key) {
  return join(root, FLOOR_STATE_DIR_NAME, 'attached', `${key}.json`)
}

export function floorAsksDir(root, key) {
  return join(root, FLOOR_STATE_DIR_NAME, 'asks', key)
}

/** A folder and every folder above it, nearest first, bounded. */
export function folderAndAncestors(folder, max = FLOOR_ATTACH_MAX_ANCESTORS) {
  const out = []
  let path = String(folder ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '')
  while (path && out.length <= max) {
    out.push(path)
    const cut = path.lastIndexOf('/')
    if (cut <= 0) {
      if (cut === 0 && path.length > 1) out.push('/')
      break
    }
    const parent = path.slice(0, cut)
    if (/^[A-Za-z]:$/.test(parent)) {
      out.push(`${parent}/`)
      break
    }
    path = parent
  }
  return out
}

/** Each folder once by its key, empty and unkeyable ones dropped, order kept. */
function distinctFolders(folders) {
  const seen = new Set()
  return folders.filter((f) => {
    if (typeof f !== 'string' || !f.trim()) return false
    const key = floorKey(f)
    if (!key || seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** An env value when it is a non blank string, else ''. */
function envFolder(env, name) {
  const value = env && typeof env[name] === 'string' ? env[name] : ''
  return value.trim() ? value : ''
}

/**
 * The folders the DAEMON keys its attached marker and reads the hook's
 * records by, most specific first:
 *
 *   launchCwd           the folder the operator launched from (server.ts
 *                       LAUNCH_CWD: BGOS_LAUNCH_CWD, else its own cwd).
 *                       bin/bgos-launch.mjs moves bun's working folder to the
 *                       PLUGIN folder so bun can resolve the server's
 *                       dependencies and passes the original through as
 *                       BGOS_LAUNCH_CWD, so this, and not `cwd`, is the
 *                       session's project folder on a launcher start.
 *   CLAUDE_PROJECT_DIR  when the CLI passed it down. The live proof of wave
 *                       B1b lost it across the WSL hop, and with the marker
 *                       keyed by it and `cwd` alone the floor silently did
 *                       not ask; the launch folder is the key that survives.
 *   cwd                 the process's own folder, as before.
 */
export function daemonFloorFolders({ launchCwd = '', cwd = '', env = process.env } = {}) {
  return distinctFolders([launchCwd, envFolder(env, 'CLAUDE_PROJECT_DIR'), cwd])
}

/**
 * The folders a hook payload's session may be keyed by, most specific first:
 * CLAUDE_PROJECT_DIR, BGOS_LAUNCH_CWD when the hook's environment carries it
 * (the same key the daemon writes first), then the payload's cwd and the
 * folders above it.
 */
export function sessionFolders(payload, env = process.env) {
  const folders = []
  const project = envFolder(env, 'CLAUDE_PROJECT_DIR')
  if (project) folders.push(project)
  const launch = envFolder(env, 'BGOS_LAUNCH_CWD')
  if (launch) folders.push(launch)
  const cwd = payload && typeof payload.cwd === 'string' ? payload.cwd : ''
  if (cwd.trim()) folders.push(...folderAndAncestors(cwd))
  return distinctFolders(folders)
}

/** Is a pid alive? A permission error means it is, somebody else's. */
export function pidIsAlive(pid) {
  const n = Number(pid)
  if (!Number.isSafeInteger(n) || n <= 0) return false
  try {
    process.kill(n, 0)
    return true
  } catch (err) {
    return Boolean(err && err.code === 'EPERM')
  }
}

const defaultFs = {
  exists: (p) => existsSync(p),
  read: (p) => readFileSync(p, 'utf8'),
  // Owner only: a record can carry the start of an email (see the header).
  write: (p, text) => writeFileSync(p, text, { mode: 0o600 }),
  rename: (from, to) => renameSync(from, to),
  mkdir: (p) => mkdirSync(p, { recursive: true, mode: 0o700 }),
  list: (p) => readdirSync(p),
  remove: (p) => unlinkSync(p),
}

/**
 * The daemon life an attached entry names (its `at`, the hook's daemon life with
 * its pid, lib/private-turn.mjs privateTurnRecord): one per daemon process, the
 * moment this module was loaded. Every attach of the process names it again
 * (each armDelivery, each reclaim of the lock), so a CLI turn never seems to
 * meet a new daemon with no Stop (the review of c69224fe); a new process, a new
 * claude process with it, is a new life.
 */
export const FLOOR_DAEMON_LIFE_AT = Date.now()

/**
 * The session an attached entry names (markFloorAttached `sessionId`): the CLI session the daemon's hook intake is
 * bound to, or none once that session's SessionEnd was the last event it consumed. After the operator's /clear the new
 * session binds only through its first delivered prompt, whose private turn hook runs before its line is read: an entry
 * still naming the ended session made that prompt write no marker, so a card it carried named nobody in its CLI turn
 * (the fourth review of c69224fe). Unbound, as at a daemon's start, until the next session binds.
 * @param {string | null | undefined} liveSessionId
 * @param {string | null | undefined} endedSessionId
 */
export const floorEntrySession = (liveSessionId, endedSessionId) => (endedSessionId ? '' : String(liveSessionId ?? '').trim())

/**
 * The daemon's half: mark this project folder attached. Answers the keys
 * written (one per distinct folder), [] when nothing could be written.
 * `projectDir` (0.68.4) is the folder this daemon's session transcripts live
 * in, the one its hook intake admits sessions by: the private turn hook writes
 * its marker only under an entry whose projectDir holds its own transcript
 * (findOwnAttachedKey), so it can tell its own daemon from another agent's.
 * `baseDir` is the folder the intake reads a relative transcript_path against
 * (server.ts LAUNCH_CWD), so the hook reads one the same way. `now` is the
 * entry's `at`, the daemon life: this process's own unless a test names one.
 * `sessionId` is the CLI session the daemon's hook intake is bound to, once it
 * is (server.ts liveSessionId): the hook of another session of the same folder
 * then passes the entry over (findOwnAttachedKey), so it never writes the
 * agent's marker (the third review of c69224fe).
 * @param {{ root: string, folders: string[], projectDir?: string, baseDir?: string, sessionId?: string, pid?: number,
 *   now?: number, fs?: { read: (p: string) => string, write: (p: string, text: string) => void,
 *   rename?: (from: string, to: string) => void, mkdir: (p: string) => unknown, remove: (p: string) => void } }} input
 */
export function markFloorAttached({ root, folders, projectDir = '', baseDir = '', sessionId = '', pid = process.pid, now = FLOOR_DAEMON_LIFE_AT, fs = defaultFs }) {
  const keys = []
  const text = (value) => (typeof value === 'string' && value.trim() ? value : '')
  const entry = {
    v: 1, pid, at: now, rulesVersion: HARD_FLOOR_RULES_VERSION,
    ...(text(projectDir) ? { projectDir } : {}),
    ...(text(baseDir) ? { baseDir } : {}),
    ...(text(sessionId) ? { sessionId: sessionId.trim() } : {}),
  }
  for (const folder of folders) {
    const key = floorKey(folder)
    if (!key || keys.includes(key)) continue
    try {
      const path = attachedMarkerPath(root, key)
      fs.mkdir(join(root, FLOOR_STATE_DIR_NAME, 'attached'))
      // Written only when it changes, and then whole beside it and moved over it: a rewrite in place truncates the file
      // before it writes it again, and a private turn hook that read it in between found no daemon attached and closed
      // the session's marker (the re-review of c69224fe). The entry changes when the daemon binds its session.
      const line = `${JSON.stringify(entry)}\n`
      let same = false
      try { same = fs.read(path) === line } catch { /* none yet */ }
      if (!same) {
        const beside = `${path}.${pid}.tmp`
        try {
          if (typeof fs.rename !== 'function') throw new Error('no rename')
          fs.write(beside, line)
          fs.rename(beside, path)
        } catch {
          try { fs.remove(beside) } catch { /* never written */ }
          fs.write(path, line)
        }
      }
      keys.push(key)
    } catch {
      /* a marker that cannot be written leaves the hook silent, as before 0.53.0 */
    }
  }
  return keys
}

/** Take this daemon's markers down (only the ones that still name this pid). */
export function clearFloorAttached({ root, keys, pid = process.pid, fs = defaultFs }) {
  for (const key of keys) {
    try {
      const path = attachedMarkerPath(root, key)
      const marker = JSON.parse(fs.read(path))
      if (marker && Number(marker.pid) === Number(pid)) fs.remove(path)
    } catch {
      /* gone already */
    }
  }
}

/**
 * The first live marker identifies the attached daemon. The floor hook also
 * requires matching rules. A later folder could belong to another daemon.
 */
export function findAttachedKey({ root, folders, fs = defaultFs, isAlive = pidIsAlive, requireMatchingRules = false }) {
  for (const folder of folders) {
    const key = floorKey(folder)
    if (!key) continue
    try {
      const path = attachedMarkerPath(root, key)
      if (!fs.exists(path)) continue
      const marker = JSON.parse(fs.read(path))
      if (marker && isAlive(marker.pid)) {
        if (requireMatchingRules && marker.rulesVersion !== HARD_FLOOR_RULES_VERSION) return null
        return key
      }
    } catch {
      /* unreadable: not attached */
    }
  }
  return null
}

/**
 * An absolute path in one spelling, by string work alone: forward slashes, a
 * WSL `/mnt/<d>/` read as the Windows drive, `.` and empty segments dropped,
 * `..` applied, lower case (as normalizeFloorFolder). '' for a relative path.
 */
export function comparableFolder(path) {
  let raw = String(path ?? '').trim().replace(/\\/g, '/')
  raw = raw.replace(/^\/\/[?.]\//, '').replace(/^\/mnt\/([a-z])(?=\/|$)/i, '$1:')
  const unc = raw.startsWith('//')
  const drive = unc ? '' : /^[a-z]:/i.exec(raw)?.[0] ?? ''
  const rest = raw.slice(drive.length)
  if (!rest.startsWith('/')) return ''
  const out = []
  for (const segment of rest.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') out.pop()
    else out.push(segment)
  }
  const lead = unc ? '//' : drive ? drive + '/' : '/'
  return (lead + out.join('/')).toLowerCase()
}

/** Is `child` the folder `dir` or inside it? A relative `child` is read against `base`. */
export function folderHolds(dir, child, base = '') {
  const d = comparableFolder(dir)
  const c = comparableFolder(child) || (String(base ?? '').trim() ? comparableFolder(`${base}/${child}`) : '')
  if (!d || !c) return false
  return c === d || c.startsWith(d.endsWith('/') ? d : d + '/')
}

/**
 * The private turn hook's half (0.68.4): the key of a live attached entry
 * whose daemon serves THIS session, or null, with what each of the session's
 * folders held, so the hook can say why it wrote nothing.
 *
 * findAttachedKey takes the first live entry whichever daemon wrote it. On a
 * computer running several agents under one home that was another agent's
 * daemon whenever one of this session's folders was that agent's (a cwd moved
 * into its folder, a launch folder inherited from its process, its folder above
 * this one), and the private turn hook wrote this session's turn under the
 * other agent's key: neither daemon could use it (agent 909's under agent 888's,
 * 2026-10-13). A daemon serves a session when its entry's projectDir holds the
 * session's transcript. An older daemon's entry names no projectDir and is
 * taken only at the key of this session's own project folder (`projectFolder`,
 * the CLI's CLAUDE_PROJECT_DIR), the folder that daemon was started for. A
 * relative transcript_path is read against the entry's baseDir, else `base`. `daemon`: the daemon life the entry
 * names (its pid and when it attached), so a private turn marker can say which daemon life served it. An entry that
 * names the session its daemon is bound to serves that session alone (`sessionId`, the hook's own): another claude
 * session in the same folder sees it as `other-session` (the third review of c69224fe). Unless the private turn marker
 * at its key says that session ended (`endedSession`, the session its synchronous SessionEnd hook closed): the daemon
 * names no session once it reads that SessionEnd line, which can land after the next session's first prompt, so until
 * then such an entry serves the next session as an unbound one does, and the key comes back with `ended` (the final
 * review of c69224fe).
 * @returns {{ key: string | null, seen: Array<{ key: string, state: string, pid?: unknown, projectDir?: string }>, daemon?: { pid: number, at: number }, ended?: string }}
 */
export function findOwnAttachedKey({ root, folders, transcriptPath = '', projectFolder = '', base = '', sessionId = '', fs = defaultFs, isAlive = pidIsAlive, endedSession = (_key) => '' }) {
  const projectKey = floorKey(projectFolder)
  const seen = []
  for (const folder of folders) {
    const key = floorKey(folder)
    if (!key) continue
    let entry = null
    try {
      const path = attachedMarkerPath(root, key)
      if (!fs.exists(path)) continue
      entry = JSON.parse(fs.read(path))
    } catch {
      seen.push({ key, state: 'unreadable' })
      continue
    }
    const pid = entry && typeof entry === 'object' ? entry.pid : undefined
    if (!entry || !isAlive(pid)) {
      seen.push({ key, state: 'not-running', pid })
      continue
    }
    const bound = typeof entry.sessionId === 'string' ? entry.sessionId.trim() : ''
    const asking = String(sessionId ?? '').trim()
    let ended = ''
    if (bound && asking && bound !== asking) {
      try { ended = String(endedSession(key) ?? '').trim() } catch { ended = '' }
      if (ended !== bound) {
        seen.push({ key, state: 'other-session', pid })
        continue
      }
    }
    const daemon = { pid: Number(pid), at: Number(entry.at) }
    if (typeof entry.projectDir === 'string' && entry.projectDir.trim()) {
      const against = typeof entry.baseDir === 'string' && entry.baseDir.trim() ? entry.baseDir : base
      if (folderHolds(entry.projectDir, transcriptPath, against)) return { key, seen, daemon, ...(ended ? { ended } : {}) }
      seen.push({ key, state: 'other-project', pid, projectDir: entry.projectDir })
      continue
    }
    if (key === projectKey) return { key, seen, daemon, ...(ended ? { ended } : {}) }
    seen.push({ key, state: 'older-daemon', pid })
  }
  return { key: null, seen }
}

function alnum(text) {
  return String(text ?? '').replace(/[^A-Za-z0-9]/g, '')
}

/**
 * The letters and digits a probe keeps for one key: ASCII ones for a command
 * or a path (as shipped), the letters and digits of EVERY script for an email
 * text, so an email in Arabic, Russian or Chinese pairs with its record too.
 */
function probeLetters(text, key) {
  return key === 'text' ? String(text ?? '').replace(/[^\p{L}\p{N}]/gu, '') : alnum(text)
}

/** Each end of a probe is kept as a short hash, so a record never holds the command's text. */
function probeOf(head, tail) {
  const hash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16)
  return { head: hash(head), tail: hash(tail) }
}

/** The probe of a value as the hook holds it: its JSON rendering, letters and digits. */
export function valueProbe(value, key = null) {
  const letters = probeLetters(JSON.stringify(typeof value === 'string' ? value : ''), key)
  return probeOf(letters.slice(0, FLOOR_PROBE_CHARS), letters.slice(-FLOOR_PROBE_CHARS))
}

/** Which key of a tool input the floor reads, by the tool's name. */
export function probeKeyFor(toolName, toolInput) {
  const name = String(toolName ?? '')
  if (name === 'Bash' || name === 'PowerShell') return 'command'
  if (isOwnSendingTool(name)) return 'text'
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(name)) {
    const input = toolInput && typeof toolInput === 'object' ? toolInput : {}
    return typeof input.file_path === 'string' ? 'file_path' : 'notebook_path'
  }
  return null
}

const ELISION_RE = /\n⋯ \d+ code points? elided ⋯\n/

/**
 * The probe of a value as the relay sees it, read raw out of the preview (the
 * JSON rendering, so its letters are the ones valueProbe counts), with the
 * CLI's middle cut taken out: the head from before the cut, the tail from
 * after it. Null when the preview does not carry the key.
 */
export function previewProbe(key, inputPreview) {
  if (!key) return probeOf('', '')
  const text = String(inputPreview ?? '')
  const match = new RegExp(`"${key}"\\s*:\\s*("(?:[^"\\\\]|\\\\[\\s\\S])*"?)`).exec(text)
  if (!match) return null
  const raw = match[1]
  const parts = raw.split(ELISION_RE)
  const head = probeLetters(parts[0], key)
  const tail = probeLetters(parts[parts.length - 1], key)
  return probeOf(head.slice(0, FLOOR_PROBE_CHARS), tail.slice(-FLOOR_PROBE_CHARS))
}

/**
 * The record the hook writes for one matched call.
 * @param {{ toolName: string, toolInput: unknown,
 *   match: { ruleId: string, rulesVersion: number, evidence: string, ruleIds?: string[], evidences?: string[],
 *     first?: { ruleId: string, evidence: string } },
 *   payload?: Record<string, unknown>, now?: number }} input
 */
export function buildFloorRecord({ toolName, toolInput, match, payload = {}, now = Date.now() }) {
  const key = probeKeyFor(toolName, toolInput)
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {}
  const lines = evidenceLinesOf(match)
  const first = firstOf(match)
  return {
    v: 1,
    at: now,
    toolName: String(toolName ?? ''),
    ruleId: first.ruleId,
    ruleIds: ruleIdsOf(match),
    rulesVersion: Number(match.rulesVersion ?? 0),
    evidence: first.evidence.slice(0, FLOOR_RECORD_EVIDENCE_MAX),
    evidences: recordLines(String(toolName ?? ''), lines),
    permissionMode: typeof payload.permission_mode === 'string' ? payload.permission_mode : null,
    sessionId: typeof payload.session_id === 'string' ? payload.session_id : null,
    toolUseId: typeof payload.tool_use_id === 'string' ? payload.tool_use_id : null,
    probe: key ? valueProbe(input[key], key) : probeOf('', ''),
    ...emailSendOf(toolName, toolInput),
  }
}

/**
 * The match a reader of one kind took before 0.88.1: a lead match's `first`
 * (the core's floorLead), else the match itself.
 * @param {{ ruleId?: unknown, evidence?: unknown, first?: unknown }} match
 * @returns {{ ruleId: string, evidence: string }}
 */
function firstOf(match) {
  const first = match.first && typeof match.first === 'object' ? /** @type {Record<string, unknown>} */ (match.first) : null
  if (first && typeof first.ruleId === 'string' && first.ruleId !== '') {
    return { ruleId: first.ruleId, evidence: String(first.evidence ?? '') }
  }
  return { ruleId: String(match.ruleId ?? ''), evidence: String(match.evidence ?? '') }
}

/**
 * Every kind a match names, the most dangerous first: its `ruleIds` (a lead
 * match, the core's floorLead), else its one `ruleId`.
 * @param {{ ruleId?: unknown, ruleIds?: unknown }} match
 * @returns {string[]}
 */
function ruleIdsOf(match) {
  const listed = Array.isArray(match.ruleIds) ? match.ruleIds.filter((id) => typeof id === 'string' && id !== '') : []
  if (listed.length > 0) return listed
  const one = String(match.ruleId ?? '')
  return one ? [one] : []
}

/**
 * Every kind's command, the most dangerous first: a lead match's `evidences`
 * (the core's floorLead), else its one `evidence`.
 * @param {{ evidence?: unknown, evidences?: unknown }} match
 * @returns {string[]}
 */
function evidenceLinesOf(match) {
  const listed = Array.isArray(match.evidences) ? match.evidences.filter((line) => typeof line === 'string' && line !== '') : []
  if (listed.length > 0) return listed
  const one = String(match.evidence ?? '')
  return one ? [one] : []
}

/**
 * The kinds the list reads in one of a tool's evidence lines: a shell tool's
 * as a command, an edit tool's as a path. Null for any other tool, whose line
 * is its name.
 * @param {string} toolName
 * @returns {((text: string) => string[]) | null}
 */
function kindsReaderFor(toolName) {
  if (FLOOR_SHELL_TOOLS.includes(toolName)) {
    return (text) => classifyFloorAll({ kind: 'command', command: text }).map((m) => m.ruleId)
  }
  if (FLOOR_EDIT_TOOLS.includes(toolName)) return (text) => classifyFloorAll({ kind: 'path', path: text }).map((m) => m.ruleId)
  return null
}

/** What stands where the middle of a command was cut out. */
const CUT_MARK = ' ... '

/**
 * A text within `max`, its head and its end kept and its middle cut out.
 * Never splits a UTF-16 pair.
 * @param {string} text @param {number} max
 */
function cutInMiddle(text, max) {
  if (text.length <= max) return text
  if (max <= CUT_MARK.length) return text.slice(0, Math.max(0, max))
  let head = Math.ceil((max - CUT_MARK.length) / 2)
  let tail = max - CUT_MARK.length - head
  if (/[\uD800-\uDBFF]/.test(text[head - 1] ?? '')) head -= 1
  if (tail > 0 && /[\uDC00-\uDFFF]/.test(text[text.length - tail] ?? '')) tail -= 1
  return `${text.slice(0, head)}${CUT_MARK}${tail > 0 ? text.slice(text.length - tail) : ''}`
}

/** The last `max` code units of a text, never starting inside a UTF-16 pair. @param {string} text @param {number} max */
function cutToEnd(text, max) {
  if (text.length <= max) return text
  let from = text.length - Math.max(0, max)
  if (/[\uDC00-\uDFFF]/.test(text[from] ?? '')) from += 1
  return text.slice(from)
}

/**
 * A line within `max` that still reads the kinds it read whole: cut from its
 * head (as before), around its middle, or from its end, the first of those
 * that reads them all; else the one that reads the most of them (the top
 * kinds counted first), the head on a tie. A kind found only in the cut is
 * not counted, so a cut never wins by reading what the line does not say.
 * @param {string} line @param {number} max @param {((text: string) => string[]) | null} read
 */
function cutReading(line, max, read) {
  if (line.length <= max) return line
  const cuts = [line.slice(0, max), cutInMiddle(line, max), cutToEnd(line, max)]
  if (!read) return cuts[0]
  const want = read(line)
  let best = cuts[0]
  let bestScore = [-1, -1]
  for (const cut of cuts) {
    const kept = read(cut).filter((id) => want.includes(id))
    if (kept.length === want.length) return cut
    const score = [kept.filter((id) => isTopFloorRuleId(id)).length, kept.length]
    if (score[0] > bestScore[0] || (score[0] === bestScore[0] && score[1] > bestScore[1])) {
      best = cut
      bestScore = score
    }
  }
  return best
}

/**
 * Every kind's command for the record, within FLOOR_RECORD_EVIDENCE_MAX in
 * all: whole when they fit; else the commands fitted to the words the list
 * needs (fitFloorEvidence, a shell tool's) when that keeps every kind; else
 * whichever reads more of the kinds the commands read whole (the top kinds
 * counted first), those or each command cut where it still reads its kinds
 * (shareRoom); the fitted ones on a tie.
 * @param {string} toolName @param {readonly string[]} lines
 * @returns {string[]}
 */
function recordLines(toolName, lines) {
  const max = FLOOR_RECORD_EVIDENCE_MAX
  const read = kindsReaderFor(toolName)
  if (!read || !FLOOR_SHELL_TOOLS.includes(toolName) || lines.join(FLOOR_EVIDENCE_SEPARATOR).length <= max) {
    return shareRoom(lines, max, read)
  }
  const fitted = fitFloorEvidence({ toolName, evidence: lines.join(FLOOR_EVIDENCE_SEPARATOR), max })
  // Every command fitted still reads every kind it carried: nothing to weigh.
  if (fitted.complete) return fitted.parts
  const cut = shareRoom(lines, max, read)
  if (!fitted.fits) return cut
  const want = new Set(lines.flatMap((line) => read(line)))
  const score = (/** @type {readonly string[]} */ candidate) => {
    const got = [...new Set(candidate.flatMap((line) => read(line)))].filter((id) => want.has(id))
    return [got.filter((id) => isTopFloorRuleId(id)).length, got.length]
  }
  const [fitTop, fitAll] = score(fitted.parts)
  const [cutTop, cutAll] = score(cut)
  return cutTop > fitTop || (cutTop === fitTop && cutAll > fitAll) ? cut : fitted.parts
}

/**
 * Lines that together, one per line, stay within `max`: each kept whole when
 * the room allows, the room left shared equally among the longer ones, each
 * of which is cut where it still reads its kinds (cutReading). The order is
 * kept.
 * @param {readonly string[]} lines @param {number} max @param {((text: string) => string[]) | null} read
 * @returns {string[]}
 */
function shareRoom(lines, max, read) {
  const total = lines.reduce((sum, line) => sum + line.length, 0) + Math.max(0, lines.length - 1)
  if (total <= max) return [...lines]
  let room = max - Math.max(0, lines.length - 1)
  const share = new Array(lines.length).fill(0)
  const shortestFirst = lines.map((_, i) => i).sort((a, b) => lines[a].length - lines[b].length)
  shortestFirst.forEach((i, k) => {
    share[i] = Math.min(lines[i].length, Math.floor(room / (lines.length - k)))
    room -= share[i]
  })
  return lines.map((line, i) => cutReading(line, share[i], read))
}

/** This channel's email_send binding, as a record field; nothing for any other tool or on any failure. */
function emailSendOf(toolName, toolInput) {
  try {
    const emailSend = emailSendBinding(toolName, toolInput)
    return emailSend ? { emailSend } : {}
  } catch {
    return {}
  }
}

/** The probe of the request's own input, as the relay reads it out of the preview. */
function seenProbe(toolName, inputPreview) {
  const key = probeKeyFor(toolName, {})
  if (key === null) return probeOf('', '')
  if (key === 'command' || key === 'text') return previewProbe(key, inputPreview)
  return previewProbe('file_path', inputPreview) ?? previewProbe('notebook_path', inputPreview)
}

/**
 * Does this record's probe confirm it was written for THIS request (its
 * command, path or email text, read out of the request's preview)? The floor
 * decision still takes an unconfirmed oldest record (a wrong pairing only
 * ever asks); an email binding is used only from a confirmed one.
 */
export function floorRecordProbeFits(record, toolName, inputPreview) {
  const seen = seenProbe(toolName, inputPreview)
  const probe = record && typeof record === 'object' && record.probe && typeof record.probe === 'object' ? record.probe : null
  return Boolean(seen && probe && seen.head === probe.head && seen.tail === probe.tail)
}

/** Write one record under a key. Never throws; answers the path or null. */
export function writeFloorRecord({ root, key, record, fs = defaultFs, suffix = randomBytes(4).toString('hex') }) {
  try {
    const dir = floorAsksDir(root, key)
    fs.mkdir(dir)
    const path = join(dir, `${record.at}-${process.pid}-${suffix}.json`)
    fs.write(path, `${JSON.stringify(record)}\n`)
    return path
  } catch {
    return null
  }
}

function isRecordShape(value) {
  return (
    value &&
    typeof value === 'object' &&
    value.v === 1 &&
    typeof value.at === 'number' &&
    typeof value.toolName === 'string' &&
    typeof value.ruleId === 'string' &&
    typeof value.evidence === 'string'
  )
}

/**
 * The relay's half: TAKE (read and delete) the record for one permission
 * request, or null. Synchronous on purpose: it runs inside the request
 * handler, before the auto approve branch, not on any drain's cadence.
 * Stale and unreadable records are swept on the way.
 */
export function takeFloorRecord({ root, keys, toolName, inputPreview, now = Date.now(), fs = defaultFs }) {
  const candidates = []
  for (const key of keys) {
    const dir = floorAsksDir(root, key)
    let names = []
    try {
      names = fs.list(dir)
    } catch {
      continue
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const path = join(dir, name)
      let record = null
      try {
        record = JSON.parse(fs.read(path))
      } catch {
        record = null
      }
      if (!isRecordShape(record) || now - record.at > FLOOR_RECORD_STALE_MS) {
        try {
          fs.remove(path)
        } catch {
          /* swept by someone else */
        }
        continue
      }
      if (record.toolName !== String(toolName ?? '')) continue
      if (now - record.at > FLOOR_RECORD_MATCH_WINDOW_MS || record.at - now > FLOOR_RECORD_MATCH_WINDOW_MS) continue
      candidates.push({ path, record })
    }
  }
  if (candidates.length === 0) return null
  candidates.sort((a, b) => a.record.at - b.record.at || (a.path < b.path ? -1 : 1))
  const chosen = candidates.find((c) => floorRecordProbeFits(c.record, toolName, inputPreview)) ?? candidates[0]
  try {
    fs.remove(chosen.path)
  } catch {
    // Another taker got there first: the record is still the right one to use.
  }
  return chosen.record
}
