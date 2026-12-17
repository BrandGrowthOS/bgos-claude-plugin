#!/usr/bin/env node
// A synchronous boundary for private tools. The existing telemetry hook stays async.
import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { attachedMarkerPath, findOwnAttachedKey, floorKey, floorStateRoot, pidIsAlive, sessionFolders } from '../lib/floor-state.mjs'
import { GROUP_LANE_ENV, PRIVATE_TOOL_MATCHER, PRIVATE_UNMARKED_KEEP_MS, PRIVATE_UNMARKED_PLACES_MAX, PRIVATE_UNMARKED_TRACES_MAX, helperStartedInTurn, privateAgentsPath, privateMarkerPath, privateOwnTurnPath, privatePromptHash, privateRawCardPrompt, privateTurnPlaceNames, privateTurnRecord, privateUnmarkedPath, privateUnservedPath, readPrivateJson, readPrivateUnmarked, writePrivateJson } from '../lib/private-turn.mjs'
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
 * `own`: every marker of this session at such keys, live or closed, for the trace of a prompt that runs unmarked.
 * `others`: with no key found, the rest of the session's keys its daemon may read, for the trace of a channel card: a
 * session a /clear just started has written no marker yet (the review of 76d9ba92, G2). A key in use (an attached entry, a
 * marker) or of a folder the session was started in, unless its entry says it is another agent's: never a transcript's
 * word when the payload named none. `all`: every key of the session's folders, where its Stop ends its own traces;
 * `served`: those of them its own daemon is attached at, which it reads.
 */
function managedMarker(payload, env) {
  const root = floorStateRoot(env)
  const folders = sessionFolders(payload, env)
  const projectFolder = envText(env, 'CLAUDE_PROJECT_DIR')
  const transcriptPath = typeof payload?.transcript_path === 'string' ? payload.transcript_path : ''
  const base = projectFolder || (typeof payload?.cwd === 'string' ? payload.cwd : '')
  const sessionId = String(payload?.session_id ?? '').trim()
  const endedSession = (candidate) => {
    const marker = readPrivateJson(privateMarkerPath(root, candidate), 2048)
    return typeof marker?.ended === 'string' ? marker.ended : ''
  }
  const { key, seen, daemon, ended } = findOwnAttachedKey({ root, folders, transcriptPath, projectFolder, base, sessionId, endedSession })
  const keys = folders.map(floorKey).filter(Boolean)
  const all = keys.map((candidate) => privateMarkerPath(root, candidate))
  if (key) {
    const sameDaemon = (candidate) => {
      const entry = readPrivateJson(attachedMarkerPath(root, candidate))
      return Number(entry?.pid) === daemon.pid && Number(entry?.at) === daemon.at
    }
    const path = privateMarkerPath(root, key)
    return { root, path, stale: [], holding: [], own: [], others: [], all, served: [path, ...keys.filter(sameDaemon).map((candidate) => privateMarkerPath(root, candidate))], daemon, ended }
  }
  const held = new Set(seen.filter((entry) => ['other-project', 'older-daemon', 'other-session'].includes(entry.state)).map((entry) => entry.key))
  const markers = keys
    .map((candidate) => ({ key: candidate, path: privateMarkerPath(root, candidate), marker: readPrivateJson(privateMarkerPath(root, candidate), 2048) }))
    .filter((entry) => entry.marker)
  const stale = markers.filter((entry) => sessionId && entry.marker.sessionId === sessionId && entry.marker.live === true && !held.has(entry.key)).map((entry) => entry.path)
  const holding = markers.filter((entry) => sessionId && entry.marker.live === false && entry.marker.staleTurn === sessionId && !held.has(entry.key)).map((entry) => entry.path)
  const own = markers.filter((entry) => sessionId && (entry.marker.sessionId === sessionId || entry.marker.staleTurn === sessionId) && !held.has(entry.key)).map((entry) => entry.path)
  const foreign = new Set(seen.filter((entry) => entry.state === 'older-daemon' || (entry.state === 'other-project' && transcriptPath)).map((entry) => entry.key))
  const inUse = new Set([...seen.map((entry) => entry.key), ...[projectFolder, envText(env, 'BGOS_LAUNCH_CWD'), String(payload?.cwd ?? '')].map(floorKey)])
  const others = keys.filter((candidate) => !foreign.has(candidate) && (inUse.has(candidate) || existsSync(privateMarkerPath(root, candidate))))
    .map((candidate) => privateMarkerPath(root, candidate)).filter((path) => !own.includes(path))
  if (seen.length === 0 && markers.length === 0) return { root, path: null, why: null, stale, holding, own, others, all }
  const found = seen.length > 0 ? seen.map(describeEntry).join('; ') : 'none of them has a daemon attached'
  return { root, path: null, why: `no live daemon attached to this session's folders serves its transcript ${transcriptPath || '(none named)'} (${found})`, stale, holding, own, others, all }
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
 * prompt used to open a new CLI turn inside the same one (the re-review of c69224fe).
 */
function closeMarkers(paths, sessionId, { hold = false } = {}) {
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
      try { rmSync(path, { force: true }) } catch { /* Nothing more can be done from a hook. */ }
    }
  }
}

/**
 * Could this prompt be a channel card or carry one (its tag, or one this plugin puts on it)? One typed in the terminal is
 * not: while the daemon is still starting it keeps the owner's tools, as it does once the daemon runs. One cut before its
 * first words could be anything.
 */
const carriesCard = (prompt) => /<(?:channel\b|hoai-)/.test(String(prompt ?? '')) || '<channel'.startsWith(String(prompt ?? ''))

/** Is there provably no live marker at `path`: none at all, or one that reads as closed? Unreadable is no proof. */
function markerIsClosed(path) {
  const marker = readPrivateJson(path, 2048)
  if (marker !== null) return marker.live !== true
  try { statSync(path); return false } catch (error) { return error?.code === 'ENOENT' || error?.code === 'ENOTDIR' }
}

/** `places` with `now` as the latest of them. */
const withPlaces = (places, now) => [...places.filter((place) => !now.includes(place)), ...now].slice(-PRIVATE_UNMARKED_PLACES_MAX)

const writeTraces = (path, traces) => writePrivateJson(privateUnmarkedPath(path), { schemaVersion: 1, traces: traces.slice(-PRIVATE_UNMARKED_TRACES_MAX) })

/**
 * This session goes on to the places `now` with no Stop: its own trace at `path` stands there too (the review of 76d9ba92,
 * G1). A later marker of the turn can name none of the places the trace was left at (a close the next prompt took back, a
 * daemon that started again, another claude's marker or one nobody could read in between: the review of 223e583e, H1), and
 * then nothing would say that the prompt ran. Only its Stop ends it, and removes it (clearUnmarked). Another session's trace
 * needs none of this: a marker that session did not write never ends it (lib/private-turn.mjs unmarkedRan).
 */
function carryTrace(path, now, sessionId) {
  const { traces } = readPrivateUnmarked(path)
  if (!traces.some((trace) => trace.sessionId === sessionId)) return
  writeTraces(path, traces.map((trace) => (trace.sessionId === sessionId ? { ...trace, places: withPlaces(trace.places, now) } : trace)))
}

/**
 * A prompt is about to run with no marker of its own: make sure nobody acts in it. Every live marker at `paths` is closed
 * first, holding its CLI turn (closeMarkers); one already closed is left as it is, since the next prompt of this CLI turn
 * names it as the gap it followed. Then a trace at each says that a prompt ran there (privateUnmarkedPath): its message may
 * have reached the daemon in the turn before, and its forwarder line can be late or, for a payload cut short, never
 * written, so without it the daemon would take the turn for the owner's (the review of 74fa7b15, F1). It names where the
 * CLI is now and the turn the session's next prompt goes on with (previousAt), which is the closed one's while that is
 * held, or lost with its file. At `others`, which are not this session's to close, it names what is there. Throws when a
 * marker stays live or a trace cannot be written: the prompt must not run then. `trace` false: the prompt is nobody
 * else's words (carriesCard), and no fault, so it leaves no trace of its own; one already there stands, since the close
 * holds the turn it names.
 */
function prepareUnmarked(paths, others, sessionId, trace = true) {
  closeMarkers(paths.filter((path) => !markerIsClosed(path)), sessionId, { hold: true })
  if (!paths.every(markerIsClosed)) throw new Error('The private tool turn before this prompt could not be closed.')
  for (const path of trace ? [...paths, ...others] : []) {
    const now = [...new Set([previousAt(path, sessionId).previous, readPrivateJson(path, 2048)].flatMap(privateTurnPlaceNames))]
    const { traces } = readPrivateUnmarked(path)
    const own = traces.find((each) => each.sessionId === sessionId)
    writeTraces(path, [...traces.filter((each) => each !== own), { sessionId, since: own?.since ?? Date.now(), at: Date.now(), places: withPlaces(own?.places ?? [], now) }])
  }
}

/**
 * Best effort, at this session's Stop or end: its unmarked prompts are over, at every key it may have left a trace at
 * (`all`). Traces nobody can read go too at `own`, its own keys, since they bar every turn there. What another session left
 * stays, until it is too old to stand in a turn (PRIVATE_UNMARKED_KEEP_MS).
 */
function clearUnmarked(own, all, sessionId) {
  const oldest = Date.now() - PRIVATE_UNMARKED_KEEP_MS
  for (const path of new Set([...own, ...all])) {
    const { traces, unreadable } = readPrivateUnmarked(path)
    const left = traces.filter((trace) => trace.sessionId !== sessionId && trace.at > oldest)
    if (unreadable ? !own.includes(path) : left.length === traces.length) continue
    try {
      if (left.length > 0) writeTraces(path, left)
      else rmSync(privateUnmarkedPath(path), { force: true })
    } catch { /* It names the turn before this Stop, so it bars nothing after it. */ }
  }
}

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
  const target = managedMarker(payload, env)
  const sessionId = String(payload?.session_id ?? '').trim()
  const notePath = fileSafeSession(sessionId) ? privateUnservedPath(target.root, sessionId) : ''
  if (event !== 'UserPromptSubmit') clearUnmarked(target.path ? target.served : target.own, target.all, sessionId)
  if (!target.path) {
    if (event === 'UserPromptSubmit') prepareUnmarked(target.own, isGroupLaneSession(env) ? [] : target.others, sessionId, carriesCard(payload.prompt))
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
  // First, so a trace that cannot follow the turn stops this marker too: the prompt then runs unmarked, or not at all.
  if (before) carryTrace(path, privateTurnPlaceNames(marker), sessionId)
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
 * A prompt whose marker could not be written: may it run with no private turn? Only when no marker from before it is
 * live and the daemon can see that it ran (prepareUnmarked), so nothing in it can act as anyone. Never for a payload cut
 * before it named its session when no marker of its own daemon is found: there are markers or daemons here, and which
 * are its own cannot be told.
 */
export function closeBeforeUnmarkedPrompt(payload, env = process.env) {
  try {
    const sessionId = String(payload?.session_id ?? '').trim()
    const target = managedMarker(payload, env)
    if (!target.path && target.why && !sessionId) return false
    const others = carriesCard(payload?.prompt) && !isGroupLaneSession(env) ? target.others : []
    prepareUnmarked(target.path ? [target.path] : target.own, others, sessionId)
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

/**
 * What a payload that is not whole JSON still says when it is a prompt: the CLI writes the event and the session before
 * the prompt's text, so one cut short (or too large to read) names them. Null for any other event, which stays refused,
 * and for one whose event is not among its own leading plain fields (a tool input can quote one). `prompt` is what came
 * of it, for the delivery tags and the card's opening tag only (noteBlockedPrompt): nothing when the cut came before its
 * first word, and what is left is another field or a piece of one, the prompt's own name included (the review of 223e583e,
 * H2).
 */
function cutPrompt(raw) {
  const head = LEADING_FIELDS.exec(raw.slice(0, 64 * 1024))?.[0]
  if (!head) return null
  try {
    const fields = JSON.parse(`${head}}`)
    if (fields.hook_event_name !== 'UserPromptSubmit') return null
    const left = raw.slice(head.length)
    const rest = left.includes('"prompt":"') ? left.replace(/^,"prompt":"/, '').replaceAll('\\"', '"') : ''
    return { ...fields, prompt: typeof fields.prompt === 'string' ? fields.prompt : rest }
  } catch { return null }
}

export async function main() {
  let payload = null
  const chunks = []
  try {
    let size = 0
    for await (const chunk of process.stdin) {
      size += chunk.length
      if (size > 16 * 1024 * 1024) throw new Error('Private tool turn payload is too large.')
      chunks.push(chunk)
    }
    payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (payload?.hook_event_name === 'PreToolUse') {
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
    payload ??= cutPrompt(Buffer.concat(chunks).toString('utf8'))
    const event = payload?.hook_event_name
    // Why, for whoever looks into it: every failure leaves a line beside the marker (lib/private-turn-failure.mjs).
    const root = floorStateRoot(process.env)
    const logged = (result) => logHookFailure(root, { event, error, result })
    if (event === 'PreToolUse' || event === 'SubagentStart') {
      // A helper whose turn cannot be checked is refused; the main agent is not.
      const refused = event === 'PreToolUse' && String(payload?.agent_id ?? '').trim() !== ''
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
    // can be told.
    logged(event === 'UserPromptSubmit' ? `blocked, ${noteBlockedPrompt(root, payload)}` : 'blocked')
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
