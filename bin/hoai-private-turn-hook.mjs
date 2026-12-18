#!/usr/bin/env node
// A synchronous boundary for private tools. The existing telemetry hook stays async.
import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { attachedMarkerPath, findOwnAttachedKey, floorKey, floorStateRoot, pidIsAlive, sessionFolders } from '../lib/floor-state.mjs'
import { GROUP_LANE_ENV, PRIVATE_TOOL_MATCHER, endPrivateUnmarked, helperStartedInTurn, leavePrivateUnmarked, privateAgentsPath, privateMarkerPath, privateOwnTurnPath, privatePromptHash, privateRawCardPrompt, privateTurnRecord, privateUnservedPath, readPrivateJson, writePrivateJson } from '../lib/private-turn.mjs'
import { describeHookError, logHookFailure, noteBlockedPrompt } from '../lib/private-turn-failure.mjs'

const envText = (env, name) => (env && typeof env[name] === 'string' ? env[name].trim() : '')

/** The longest the hook waits for the daemon's receipt (<marker>.ready) after writing a live marker. */
export const PRIVATE_TURN_READY_WAIT_MS = 2500
/**
 * The latest it waits, counted from its own process start (0.68.4). The CLI's timeout counts from the spawn, and the
 * 2.5 s used to count from the marker write, so a slow node start added on top: Vera's hook took 3082 to 3706 ms
 * against a 3 s limit (Data, board row d6aa4f1f). The imports cost about 8 ms; the start is what varied. The CLI's
 * timeout for this hook is 5 s (hooks/hooks.json, lib/claude-preseed.mjs PRIVATE_HOOK_TIMEOUT_SECONDS): 2 s over this
 * deadline for what the process cannot see of itself, its creation and its exit.
 */
export const PRIVATE_TURN_HOOK_DEADLINE_MS = 3000
/** How long the hook waits before its one more try at a prompt's marker (board row 01a28032). */
export const PRIVATE_TURN_RETRY_WAIT_MS = 100
/** When the wait for the receipt ends, given the ms since this process started when the marker was written. */
export function readyWaitEnd(sinceStartMs) {
  return Math.min(sinceStartMs + PRIVATE_TURN_READY_WAIT_MS, PRIVATE_TURN_HOOK_DEADLINE_MS)
}

/** One attached entry the hook passed over, in a few words. */
function describeEntry({ key, state, pid, projectDir }) {
  if (state === 'other-project') return `${key}: pid ${pid} serves the transcripts in ${projectDir}`
  if (state === 'older-daemon') return `${key}: pid ${pid}, a daemon older than 0.68.4, at a folder other than this session's project folder`
  if (state === 'not-running') return `${key}: pid ${pid} is not running`
  if (state === 'other-session') return `${key}: pid ${pid} is bound to another session of this folder`
  return `${key}: unreadable`
}

/** The session's own folder: the CLI's project folder, else the one it works in, or ''. */
const ownFolder = (payload, env) => envText(env, 'CLAUDE_PROJECT_DIR') || (typeof payload?.cwd === 'string' ? payload.cwd : '')

/**
 * This session's marker: { path } under the key whose live daemon serves this session, else { path: null, why, stale },
 * `why` null when there is nothing to say (a standalone CLI session: nothing attached, no marker, no managed tools).
 * Before 0.68.4 the marker went under the first live attached entry of ANY daemon, or with none under the first of
 * the session's folders that held a marker. On a computer running several agents that was another agent's key, so
 * neither daemon could use the turn and the other agent's own marker was overwritten (Vera's under Mark's,
 * 2026-10-13). Now nothing is written unless this session's own daemon is attached (findOwnAttachedKey).
 * `stale`: this session's own live markers at keys no other live daemon holds. With nowhere to write, they are
 * closed instead, so a turn they carried (its signed browser context lives up to 60 s) cannot outlast this boundary.
 * `holding`: this session's stale closes that still hold a CLI turn (closeMarkers) at such keys. A daemon bound to
 * another session of the same folder holds its key too: another claude session there (a person's own claude in the
 * agent's folder) never writes the agent's marker (the third review of c69224fe). Unless the marker there says that
 * session ended (`ended`, its SessionEnd hook's close): the session a /clear starts writes its own markers before the
 * daemon reads that SessionEnd line, and each says the entry it took names the ended session (the final review).
 * `own`: every marker of this session at such keys, live or closed, which a prompt that runs unmarked must find closed.
 * `near`: every key its daemon may read, so where such a prompt leaves its trace: a session a /clear just started has
 * written no marker yet (the review of 76d9ba92, G2). The key of the session's own folder (`home`: the CLI's project
 * folder, else its working one) always, whatever the entry there says or where its daemon was found: that entry can name
 * other transcripts while the daemon still serves this session, and a prompt then ran with no trace anybody read (the
 * review of 62ac1484, F1). Any other key in use (an attached entry, a marker) or of a folder the session was started in,
 * unless its entry says it is another agent's: never a transcript's word when the payload named none.
 */
function managedMarker(payload, env) {
  const root = floorStateRoot(env)
  const folders = sessionFolders(payload, env)
  const projectFolder = envText(env, 'CLAUDE_PROJECT_DIR')
  const transcriptPath = typeof payload?.transcript_path === 'string' ? payload.transcript_path : ''
  const base = ownFolder(payload, env)
  const sessionId = String(payload?.session_id ?? '').trim()
  const endedSession = (candidate) => {
    const marker = readPrivateJson(privateMarkerPath(root, candidate), 2048)
    return typeof marker?.ended === 'string' ? marker.ended : ''
  }
  const home = floorKey(base)
  const { key, seen, daemon, ended } = findOwnAttachedKey({ root, folders, transcriptPath, projectFolder, base, sessionId, endedSession })
  if (key) {
    const path = privateMarkerPath(root, key)
    return { root, path, stale: [], holding: [], own: [path], near: [...new Set([key, home || key])].map((each) => privateMarkerPath(root, each)), daemon, ended }
  }
  // At `home` an entry that names other transcripts keeps this session from its own marker there no more than from its trace.
  const held = new Set(seen.filter((entry) => ['older-daemon', 'other-session'].includes(entry.state) || (entry.state === 'other-project' && entry.key !== home)).map((entry) => entry.key))
  const keys = folders.map(floorKey).filter(Boolean)
  const markers = keys
    .map((candidate) => ({ key: candidate, path: privateMarkerPath(root, candidate), marker: readPrivateJson(privateMarkerPath(root, candidate), 2048) }))
    .filter((entry) => entry.marker)
  const stale = markers.filter((entry) => sessionId && entry.marker.sessionId === sessionId && entry.marker.live === true && !held.has(entry.key)).map((entry) => entry.path)
  const holding = markers.filter((entry) => sessionId && entry.marker.live === false && entry.marker.staleTurn === sessionId && !held.has(entry.key)).map((entry) => entry.path)
  const own = markers.filter((entry) => sessionId && (entry.marker.sessionId === sessionId || entry.marker.staleTurn === sessionId) && !held.has(entry.key)).map((entry) => entry.path)
  const foreign = new Set(seen.filter((entry) => entry.state === 'older-daemon' || (entry.state === 'other-project' && transcriptPath)).map((entry) => entry.key))
  const inUse = new Set([...seen.map((entry) => entry.key), ...[projectFolder, envText(env, 'BGOS_LAUNCH_CWD'), String(payload?.cwd ?? '')].map(floorKey)])
  const near = keys.filter((candidate) => candidate === home || (!foreign.has(candidate) && (inUse.has(candidate) || existsSync(privateMarkerPath(root, candidate)))))
    .map((candidate) => privateMarkerPath(root, candidate))
  if (seen.length === 0 && markers.length === 0) return { root, path: null, why: null, stale, holding, own, near }
  const found = seen.length > 0 ? seen.map(describeEntry).join('; ') : 'none of them has a daemon attached'
  return { root, path: null, why: `no live daemon attached to this session's folders serves its transcript ${transcriptPath || '(none named)'} (${found})`, stale, holding, own, near }
}

/** What a stale close keeps of the live marker it closes: the record of its CLI turn (privateTurnRecord). */
const HELD_TURN_KEYS = ['cliTurn', 'after', 'afterLive', 'tags', 'tagsLost', 'untracked', 'rawCard', 'prompts', 'daemon', 'lifeBefore']

/** A session id safe to name a file by, or ''. */
const fileSafeSession = (sessionId) => (/^[A-Za-z0-9_-]{1,128}$/.test(sessionId) ? sessionId : '')

/** Best effort: keep the session's own copy of what it wrote at a marker path (privateOwnTurnPath). */
function keepOwnCopy(path, sessionId, marker) {
  const session = fileSafeSession(sessionId)
  if (!session) return
  try { writePrivateJson(privateOwnTurnPath(path, session), marker) } catch { /* the marker itself stands */ }
}

/**
 * Best effort: turn this session's markers non-live. With `hold`, a prompt that found no daemon of its own attached (a
 * daemon standing down after it lost the pairing lock, a torn read of its attached entry): the CLI is still in the turn
 * the session's live marker names, so the close holds that turn (`staleTurn`, the session) and its record, and the next
 * prompt with the daemon attached again continues it, unsure, since this prompt ran in it with no marker
 * (lib/private-turn.mjs privateTurnRecord). Without it the turn is over for good (a Stop, a SessionEnd); the next
 * prompt used to open a new CLI turn inside the same one (the re-review of c69224fe). Answers whether every file could
 * be closed where it stands: one that could only be removed holds nothing.
 */
function closeMarkers(paths, sessionId, { hold = false } = {}) {
  let kept = true
  for (const path of paths) {
    try {
      const marker = hold ? readPrivateJson(path, 2048) : null
      const held = {}
      if (marker?.live === true && marker.sessionId === sessionId && typeof marker.cliTurn === 'string' && marker.cliTurn) {
        for (const key of HELD_TURN_KEYS) if (marker[key] !== undefined) held[key] = marker[key]
        held.staleTurn = sessionId
      }
      const closed = { schemaVersion: 1, turnId: randomUUID(), sessionId: '', promptHash: '', live: false, ...held, writtenAt: Date.now() }
      // The file where it stands, when it cannot be replaced (its folder is read only, another program holds it): a
      // reader that catches it half written finds no live marker either. Removed only when that fails too, since the
      // removal loses the turn it holds.
      try { writePrivateJson(path, closed) } catch { writeFileSync(path, JSON.stringify(closed), { mode: 0o600 }) }
      keepOwnCopy(path, sessionId, closed)
    } catch {
      kept = false
      try { rmSync(path, { force: true }) } catch { /* Nothing more can be done from a hook. */ }
    }
  }
  return kept
}

/** Is there provably no live marker at `path`: none at all, or one that reads as closed? Unreadable is no proof. */
function markerIsClosed(path) {
  const marker = readPrivateJson(path, 2048)
  if (marker !== null) return marker.live !== true
  try { statSync(path); return false } catch (error) { return error?.code === 'ENOENT' || error?.code === 'ENOTDIR' }
}

/**
 * Every prompt that runs with no marker of its own comes through here, and leaves its trace: the file that lets nobody act
 * until this session ends its turn (lib/private-turn.mjs privateUnmarkedPath has the rule). Without it the daemon would
 * take the turn for the owner's, since the prompt's forwarder line can be late or, for a payload cut short, never written
 * (the review of 74fa7b15, F1). Every live marker of the session is closed first, holding its CLI turn (closeMarkers); one
 * already closed is left as it is, since the next prompt of this CLI turn names it as the gap it followed. Throws when a
 * marker stays live, when the trace cannot be written or has no folder to be left for, and when the prompt does not say
 * whose session it is in, so that no Stop could be told to be its own: the prompt must not run then.
 *
 * `typed` is the one exception: the payload is whole, nothing failed, and the prompt is plainly nobody else's words, so it
 * keeps the owner's tools while the daemon is still starting, as it does once the daemon runs. The turn it was typed into
 * must still be held then. A group lane has no private tools and no daemon, so it leaves none at another session's key.
 */
function runUnmarked({ own, near, path }, sessionId, env, typed = false) {
  const held = closeMarkers(own.filter((each) => !markerIsClosed(each)), sessionId, { hold: true })
  if (!own.every(markerIsClosed)) throw new Error('The private tool turn before this prompt could not be closed.')
  if (typed && held) return
  if (!sessionId) throw new Error('The prompt does not say whose session it is in.')
  const lane = !path && isGroupLaneSession(env)
  if (!lane && near.length === 0) throw new Error('The prompt does not say which folder its session is in.')
  leavePrivateUnmarked(lane ? own : near, sessionId)
}

/** Is this whole prompt plainly typed: no channel card, or anything else this plugin puts on one, in it? */
const plainlyTyped = (prompt) => typeof prompt === 'string' && prompt !== '' && !/<(?:channel\b|hoai-)/.test(prompt)

/**
 * The marker before a prompt at `path`, for privateTurnRecord: the one there when this session wrote it (or closed it
 * holding its turn), else this session's own copy of the last one it wrote there, `interloped`: another claude session
 * of the folder, or a rival daemon's, wrote the path since (the third review of c69224fe), or it is gone or unreadable
 * while the session's own turn is live. With no own copy (the session's first prompt here, an older hook), or none
 * there after the session's own turn ended, the one there, as before.
 */
function previousAt(path, sessionId) {
  const shared = readPrivateJson(path, 2048)
  const session = fileSafeSession(sessionId)
  const own = session ? readPrivateJson(privateOwnTurnPath(path, session), 2048) : null
  const known = own?.schemaVersion === 1 && typeof own.turnId === 'string' && own.turnId !== ''
  if (!known || (shared === null && own.live !== true) || shared?.turnId === own.turnId || shared?.sessionId === sessionId || shared?.staleTurn === sessionId) {
    return { previous: shared, interloped: false, unreadable: shared === null && existsSync(path), missing: shared === null && !existsSync(path) }
  }
  return { previous: own, interloped: true, unreadable: false, missing: false }
}

/** Is the daemon life a marker names another process than `life`'s, still running (a rival daemon of the same claude)? */
const otherLifeRunning = (marker, life) => Number.isSafeInteger(marker?.daemon?.pid) && Number.isSafeInteger(life?.pid) &&
  marker.daemon.pid !== life.pid && pidIsAlive(marker.daemon.pid)

/**
 * A group lane (lib/group-lanes.ts sets GROUP_LANE_ENV to its chat id): a headless session of the agent for one group,
 * with no MCP server, so no private tool, and attached to no daemon on purpose. Its prompt has no private turn and
 * that is the normal case, not an error to report. It stays fail closed: no marker is written for it.
 */
export function isGroupLaneSession(env) {
  return /^[1-9][0-9]{0,18}$/.test(envText(env, GROUP_LANE_ENV))
}

/**
 * @param {(why: string) => void} [report] told why a prompt's marker was not written, when there is a reason to give
 */
export function recordPrivateBoundary(payload, env = process.env, report = () => {}) {
  const event = payload?.hook_event_name
  if (!['UserPromptSubmit', 'Stop', 'SessionEnd'].includes(event)) return false
  const sessionId = String(payload?.session_id ?? '').trim()
  // First, whatever else this hook finds: the end of a turn ends its session's unmarked prompts.
  if (event !== 'UserPromptSubmit') endPrivateUnmarked(floorStateRoot(env), sessionId)
  const target = managedMarker(payload, env)
  const notePath = fileSafeSession(sessionId) ? privateUnservedPath(target.root, sessionId) : ''
  if (!target.path) {
    if (event === 'UserPromptSubmit') runUnmarked(target, sessionId, env, plainlyTyped(payload.prompt))
    else closeMarkers([...target.stale, ...target.holding], sessionId)
    // A standalone CLI session has no managed private tools; any other session's prompt says why it has no turn,
    // here and in a note its own daemon's refusal line quotes (lib/private-turn.mjs explain).
    if (event === 'UserPromptSubmit' && target.why && !isGroupLaneSession(env)) {
      try { report(target.why) } catch { /* Reporting is best effort. */ }
      const promptId = typeof payload?.prompt_id === 'string' ? payload.prompt_id.trim().slice(0, 128) : ''
      if (notePath) {
        try { writePrivateJson(notePath, { schemaVersion: 1, at: Date.now(), sessionId, ...(promptId ? { promptId } : {}), why: target.why.slice(0, 1024) }) } catch { /* The stderr line still says it. */ }
      }
    }
    return false
  }
  const path = target.path
  if (!sessionId) throw new Error('Private tool turn has no session identity.')
  // promptId: the CLI's prompt_id, shared by every hook of one submission, so the daemon can tell a second hook
  // source re-stamping this marker from the same words submitted again (lib/private-turn.mjs current).
  const promptId = typeof payload?.prompt_id === 'string' ? payload.prompt_id.trim().slice(0, 128) : ''
  const turnId = randomUUID()
  // A prompt records the CLI turn it belongs to, from the marker before it (lib/private-turn.mjs privateTurnRecord):
  // this hook runs in step with the CLI, the forwarder lines the daemon reads do not (board row f81a527c).
  const before = event === 'UserPromptSubmit' ? previousAt(path, sessionId) : null
  const record = before
    ? privateTurnRecord({
      previous: before.previous, previousUnreadable: before.unreadable, previousMissing: before.missing, sessionId, prompt: payload.prompt, turnId, promptId,
      daemon: target.daemon, previousLifeAlive: otherLifeRunning(before.previous, target.daemon), interloped: before.interloped,
    })
    : {}
  // `ended`: a SessionEnd says its session is over, and a marker written while the entry still names a session that
  // ended says so again, until the daemon reads that SessionEnd line and names none (managedMarker).
  const ended = event === 'SessionEnd' ? sessionId : target.ended
  const marker = {
    schemaVersion: 1, turnId, sessionId,
    promptHash: privatePromptHash(payload.prompt), live: event === 'UserPromptSubmit',
    ...(promptId ? { promptId } : {}),
    ...record,
    ...(ended ? { ended } : {}),
    // When this marker was written, on the clock the daemon's own moments are on: the daemon orders the marker by it,
    // never by the file's modification time, which a file clock ahead of the real one moves (lib/private-turn.mjs
    // privateMarkerWrittenAt, board row 495d73c1). Taken last, right before the write.
    writtenAt: Date.now(),
  }
  writePrivateJson(path, marker)
  if (event === 'SessionEnd') {
    if (fileSafeSession(sessionId)) {
      try { rmSync(privateOwnTurnPath(path, fileSafeSession(sessionId)), { force: true }) } catch { /* a copy left behind only names an ended session */ }
    }
  } else {
    keepOwnCopy(path, sessionId, marker)
  }
  if (notePath && event === 'UserPromptSubmit') {
    try { rmSync(notePath, { force: true }) } catch { /* A stale note only adds words to a refusal line. */ }
  }
  return { path, marker }
}

const helperId = (payload) => {
  const id = String(payload?.agent_id ?? '').trim()
  return /^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : null
}

/**
 * SubagentStart: remember which turn started this helper. A background helper
 * keeps running after its turn, and an MCP call carries no caller identity, so
 * without this record it would act as whoever sends the NEXT message.
 */
export function recordSubagentTurn(payload, env = process.env) {
  const path = managedMarker(payload, env).path
  const agentId = helperId(payload)
  if (!path || !agentId) return false
  const marker = readPrivateJson(path, 2048)
  if (marker?.live !== true || typeof marker.turnId !== 'string' || !marker.turnId) return false
  const agentsPath = privateAgentsPath(path)
  const known = readPrivateJson(agentsPath, 16384)
  const kept = Object.entries(known && typeof known === 'object' && !Array.isArray(known) ? known : {})
    .filter(([id, turnId]) => id !== agentId && typeof turnId === 'string').slice(-63)
  writePrivateJson(agentsPath, Object.fromEntries([...kept, [agentId, marker.turnId]]))
  return true
}

/** Does this email_draft input name files? Anything but a missing, null or empty list counts, so a bad value is checked too. */
function draftCarriesFiles(input) {
  const files = input && typeof input === 'object' && !Array.isArray(input) ? input.files : undefined
  return files !== undefined && files !== null && !(Array.isArray(files) && files.length === 0)
}

/**
 * PreToolUse on a private tool: a helper may act only inside the live turn that
 * started it. The main agent is left to the daemon and the browser shim, which
 * check the live turn themselves. Returns the refusal text, or null.
 */
export function privateToolRefusal(payload, env = process.env, updateReply = (_input) => {}) {
  if (!new RegExp(PRIVATE_TOOL_MATCHER).test(String(payload?.tool_name ?? ''))) return null
  // email_draft is private only with files (outbound email files, rule 2: a helper from an earlier turn may not
  // attach a file on the next sender's say). A text draft never sends and carries no file, so it passes as before.
  if (/(?:^|_)email_draft$/.test(String(payload?.tool_name ?? '')) && !draftCarriesFiles(payload?.tool_input)) return null
  if (String(payload?.agent_id ?? '').trim() === '') return null
  if (payload.tool_name.endsWith('__reply')) {
    // The daemon resolves the destination and checks the helper at reply admission.
    updateReply({
      ...payload.tool_input,
      _hoai_reply_helper: { agent_id: helperId(payload) ?? '', session_id: String(payload.session_id ?? '') },
    })
    return null
  }
  const target = managedMarker(payload, env)
  // A helper in a session whose own daemon is not attached: the turn that started it cannot be checked.
  if (!target.path) return target.why ? 'HOAI refused this private tool: no HOAI daemon of this agent is attached to the session, so the turn that started this helper agent cannot be checked.' : null
  const path = target.path
  const agentId = helperId(payload)
  const marker = readPrivateJson(path, 2048)
  if (helperStartedInTurn(path, marker, agentId)) return null
  return 'HOAI refused this private tool: this helper agent was started in an earlier turn (or its start was not recorded), so it cannot act for the person who sent the current message. Finish without it, or ask the sender to send the request again.'
}

/**
 * Best effort: turn this session's marker non-live: the one under its own daemon's key, else its own live markers at
 * keys no other live daemon holds. Every marker of the session's folders used to be closed, and one of those folders
 * can be another agent's, whose live turn it ended.
 */
export function invalidatePrivateBoundary(payload, env = process.env) {
  try {
    const target = managedMarker(payload, env)
    closeMarkers(target.path ? (readPrivateJson(target.path, 2048) ? [target.path] : []) : [...target.stale, ...target.holding], String(payload?.session_id ?? '').trim())
  } catch { /* An unreadable payload has no folders to close. */ }
}

/**
 * A prompt that something went wrong with (its marker could not be written, its payload arrived cut short): may it run
 * with no private turn? Only with its trace left and no marker from before it live (runUnmarked), so nothing in it can act
 * as anyone. What it says is never asked: a piece of a prompt does not show whose words it was.
 */
export function closeBeforeUnmarkedPrompt(payload, env = process.env) {
  try {
    runUnmarked(managedMarker(payload, env), String(payload?.session_id ?? '').trim(), env)
    return true
  } catch { return false }
}

/** recordPrivateBoundary, tried once more for a prompt after a short wait, while the hook's deadline leaves room. */
async function recordWithRetry(payload, report) {
  try {
    return recordPrivateBoundary(payload, process.env, report)
  } catch (error) {
    if (payload?.hook_event_name !== 'UserPromptSubmit' || performance.now() + PRIVATE_TURN_RETRY_WAIT_MS >= PRIVATE_TURN_HOOK_DEADLINE_MS) throw error
    await new Promise((resolve) => setTimeout(resolve, PRIVATE_TURN_RETRY_WAIT_MS))
    const recorded = recordPrivateBoundary(payload, process.env, report)
    logHookFailure(floorStateRoot(process.env), { event: 'UserPromptSubmit', error, result: 'worked on the second try' })
    return recorded
  }
}

/** The plain fields a payload starts with (strings whole, anything bare up to its comma), as far as they go. */
const LEADING_FIELDS = /^\{(?:,?"[^"\\]*":(?:"(?:[^"\\]|\\.)*"|[\w.+-]+(?=,)))*/

/** The events this hook is registered for. */
const EVENTS = ['UserPromptSubmit', 'Stop', 'SessionEnd', 'PreToolUse', 'SubagentStart']

/**
 * A whole payload as the event this process was started for (`registered`: hooks.json gives it as the argument), else as
 * the one it names itself (an older registration), or null when neither says; and what is wrong with it, or ''. One that
 * does not name its event may be a prompt, so it must not pass as if nothing was wrong (the review of 62ac1484, F2).
 */
function heardAs(registered, whole) {
  const fields = whole && typeof whole === 'object' && !Array.isArray(whole) ? whole : {}
  const event = registered || fields.hook_event_name
  if (!EVENTS.includes(event)) return { payload: null, wrong: 'The hook payload names no event.' }
  const wrong = fields.hook_event_name !== event ? 'The hook payload does not name the event the hook was started for.'
    : event === 'UserPromptSubmit' && typeof fields.prompt !== 'string' ? 'The hook payload holds no prompt.'
    : event === 'PreToolUse' && typeof fields.tool_name !== 'string' ? 'The hook payload names no tool.' : ''
  return { payload: { ...fields, hook_event_name: event }, wrong }
}

/**
 * What a payload that is not whole JSON still says: the CLI writes the session and the event before the prompt's text, so
 * one cut short (or too large to read) names them. Which event it is, `registered` says. Without that, null for anything
 * but a prompt, which stays refused, and for one whose event is not among its own leading plain fields (a tool input can
 * quote one). `prompt` is what came of it, for the delivery tags and the card's opening tag of a blocked one only
 * (noteBlockedPrompt): it decides nothing.
 */
function cutPayload(registered, raw) {
  const head = LEADING_FIELDS.exec(raw.slice(0, 64 * 1024))?.[0] ?? ''
  let fields = {}
  try { fields = JSON.parse(`${head || '{'}}`) } catch { /* Nothing in it can be read. */ }
  if (!registered && fields.hook_event_name !== 'UserPromptSubmit') return null
  const rest = raw.slice(head.length).replace(/^,"prompt":"/, '').replaceAll('\\"', '"')
  return { ...fields, hook_event_name: registered || fields.hook_event_name, prompt: typeof fields.prompt === 'string' ? fields.prompt : rest }
}

export async function main() {
  const registered = EVENTS.includes(process.argv[2]) ? process.argv[2] : ''
  let payload = null
  // Whether the payload came whole and says what its event says. One that did not proves nothing about who is calling.
  let sound = false
  const chunks = []
  try {
    let size = 0
    for await (const chunk of process.stdin) {
      size += chunk.length
      if (size > 16 * 1024 * 1024) throw new Error('Private tool turn payload is too large.')
      chunks.push(chunk)
    }
    const raw = Buffer.concat(chunks).toString('utf8')
    if (raw.trim() === '') throw new Error('The hook payload was empty.')
    const heard = heardAs(registered, JSON.parse(raw))
    payload = heard.payload
    if (heard.wrong) throw new Error(heard.wrong)
    sound = true
    if (payload.hook_event_name === 'PreToolUse') {
      const refusal = privateToolRefusal(payload, process.env, (updatedInput) => {
        process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput } }))
      })
      if (refusal) {
        process.stderr.write(`${refusal}\n`)
        process.exitCode = 2
      }
      return
    }
    if (payload?.hook_event_name === 'SubagentStart') {
      recordSubagentTurn(payload)
      return
    }
    let unserved = ''
    const recorded = await recordWithRetry(payload, (why) => { unserved = why })
    if (unserved) {
      // Exit 1: a non blocking error the CLI records with the prompt. The prompt runs; its private tools refuse.
      process.stderr.write(`HOAI wrote no private turn marker: ${unserved}. Private tools refuse this turn.\n`)
      process.exitCode = 1
      return
    }
    if (recorded && recorded.marker.live && (String(payload.prompt).includes('<hoai-private-turn id="') || privateRawCardPrompt(payload.prompt))) {
      // Claude runs matching hooks in parallel. Give the existing async
      // forwarder and daemon intake time to publish before the first tool,
      // within the deadline counted from this process's start (performance.now()).
      // A card pushed with no delivery (a reply reminder, a peer close) run as
      // its own prompt too: the daemon keeps the owner's turn for it only once
      // its line is read, and the first tool must not come before that.
      const until = readyWaitEnd(performance.now())
      while (performance.now() < until) {
        const ready = readPrivateJson(`${recorded.path}.ready`, 2048)
        if (ready?.turnId === recorded.marker.turnId && ready.sessionId === recorded.marker.sessionId) break
        await new Promise((resolve) => setTimeout(resolve, Math.max(1, Math.min(25, until - performance.now()))))
      }
    }
  } catch (error) {
    payload ??= cutPayload(registered, Buffer.concat(chunks).toString('utf8'))
    const event = payload?.hook_event_name
    // Why, for whoever looks into it: every failure leaves a line beside the marker (lib/private-turn-failure.mjs).
    const root = floorStateRoot(process.env)
    const logged = (result) => logHookFailure(root, { event, error, result })
    if (event === 'PreToolUse' || event === 'SubagentStart') {
      // A helper whose turn cannot be checked is refused; the main agent is not. A payload that is not sound may be a helper's.
      const refused = event === 'PreToolUse' && (!sound || String(payload?.agent_id ?? '').trim() !== '')
      logged(refused ? 'helper tool refused' : 'let through')
      if (refused) {
        process.stderr.write('HOAI refused this private tool: the turn that started this helper agent could not be checked.\n')
        process.exitCode = 2
      }
      return
    }
    if (event === 'Stop' || event === 'SessionEnd') {
      // Exit 2 on Stop would block stopping and loop. Close the marker instead,
      // so private tools refuse until the next prompt, and let the turn end.
      invalidatePrivateBoundary(payload)
      logged('end of turn not recorded')
      process.stderr.write('HOAI could not record the end of the private tool turn. Private tools stay refused until the next prompt.\n')
      return
    }
    const { code, message } = describeHookError(error)
    const why = code && !message.startsWith(code) ? `${code}: ${message}` : message
    if (event === 'UserPromptSubmit' && closeBeforeUnmarkedPrompt(payload)) {
      // Exit 1, as for a prompt with no daemon attached: the prompt runs, and with no live marker its private tools refuse.
      logged('delivered with private tools refused')
      process.stderr.write(`HOAI could not record this private turn (${why}). The message was still delivered. Private tools refuse this turn.\n`)
      process.exitCode = 1
      return
    }
    // Letting the next prompt run with the old marker would expose another person's profile. Exit 2 drops the prompt, so
    // the daemon is left a note and tells its sender in the chat (createBlockedPromptNotices), or the log says why nobody
    // can be told. One that did not come whole may be anybody's message, so without a name it is told to the agent's owner.
    const note = event === 'UserPromptSubmit' ? noteBlockedPrompt(root, payload, sound ? '' : floorKey(ownFolder(payload, process.env))) : ''
    logged(note === '' ? 'blocked' : `blocked, ${note}`)
    process.stderr.write(`HOAI could not establish the private tool turn (${why}). Check the local agent state directory, then retry the prompt.\n`)
    process.exitCode = 2
  }
}
// REAL paths on both sides: node resolves the module URL through symlinks but
// leaves argv[1] as the caller wrote it, so a launch through an aliased home
// (/Users/you-link is /Users/you) skipped main() silently (board bbbf3438).
function isRunAsMain(argv1 = process.argv[1], moduleUrl = import.meta.url) {
  if (typeof argv1 !== 'string' || !argv1) return false
  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(argv1)
  } catch {
    return moduleUrl === pathToFileURL(argv1).href
  }
}
if (isRunAsMain()) await main()
