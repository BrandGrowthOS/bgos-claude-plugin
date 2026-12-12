// The turn end check of missions that stay true: pure decisions and the files the daemon and
// bin/hoai-mission-turn-hook.mjs share. The hook reads no credentials and opens no socket; the daemon, which holds the
// pairing and knows the turn's chat, asks the server and writes what it found here.
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { writePrivateJson } from './private-turn.mjs'
import { inMissionOrder, missionPlaceFields } from './mission-order.mjs'

export const MISSION_TURN_SCHEMA = 1
/** The longest the Stop hook waits for the daemon's answer, counted from its own start. */
export const MISSION_TURN_ASK_WAIT_MS = 4000
/** How often the Stop hook looks for the answer. */
export const MISSION_TURN_POLL_MS = 100
/** An ask older than this is no hook still waiting (the hook waits at most MISSION_TURN_ASK_WAIT_MS): never answered. */
export const MISSION_TURN_ASK_MAX_AGE_MS = 5000
/** A chat entry checked this recently answers an ask without two fresh reads. */
export const MISSION_TURN_REUSE_MS = 30_000
/** The daemon's budget for one answer (the goal checks read). */
export const MISSION_TURN_ANSWER_BUDGET_MS = 3000
/** The most chats the state file remembers. */
export const MISSION_TURN_MAX_CHATS = 20
const MAX_BYTES = 256 * 1024

export const missionTurnDir = (root) => join(root, 'mission-turn')
export const missionTurnStatePath = (root, key) => join(missionTurnDir(root), `${key}.json`)
export const missionTurnAskPath = (root, key) => join(missionTurnDir(root), `${key}.ask.json`)
export const missionTurnAnswerPath = (root, key) => join(missionTurnDir(root), `${key}.answer.json`)
/** The turn record the prompt run writes: which chat THIS session's turn is in. */
export const missionTurnTurnPath = (root, key) => join(missionTurnDir(root), `${key}.turn.json`)

/** The JSON at `path`, or null when it is missing, too large or unreadable. Never throws. */
/** @param {string} path @returns {any} */
export function readMissionTurnJson(path) {
  try {
    if (!existsSync(path) || statSync(path).size > MAX_BYTES) return null
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/** Written beside and moved over, so a reader never sees half a file. */
export function writeMissionTurnJson(path, value) {
  writePrivateJson(path, value)
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = (value) => (typeof value === 'string' ? value : '')

/** One line naming what a goal's server check proves, or null for no check. Mirrors the backend's wording. */
/** @param {any} check @returns {string | null} */
export function describeGoalCheck(check) {
  if (!isObject(check)) return null
  switch (check.kind) {
    case 'pr_merged':
      return `PR ${text(check.repo)}#${check.number} merged`
    case 'prs_merged':
      return `PRs ${text(check.repo)}${(Array.isArray(check.numbers) ? check.numbers : []).map((n, i) => (i === 0 ? `#${n}` : ` #${n}`)).join(',')} merged`
    case 'release_published':
      return check.feedUrl
        ? `release ${text(check.repo)} ${text(check.tag)} published and ${text(check.feedUrl)} names ${text(check.version)}`
        : `release ${text(check.repo)} ${text(check.tag)} published`
    case 'board_row_status':
      return `board row ${text(check.row)} status is ${text(check.status)}`
    case 'url_ok':
      return `${text(check.url)} answers 2xx`
    default:
      return 'a server check'
  }
}

/**
 * The chat of the channel tag that OPENS the prompt, or null. Only that one: a person's message is not escaped
 * (lib/inbound-channel.ts treats a forged channel tag as a known threat), so a tag anywhere later in the prompt may be
 * somebody's text naming another chat, and reading it would print that chat's goals to them.
 * @param {unknown} prompt @returns {string | null}
 */
export function promptChatId(prompt) {
  if (typeof prompt !== 'string') return null
  const match = /^\s*<channel\b[^>]*?\bchat_id="(\d+)"[^>]*>/.exec(prompt)
  return match ? match[1] : null
}

/** What the prompt run records for its session. @param {{ sessionId: unknown, chatId: string | null, now: number }} input */
export function missionTurnRecord({ sessionId, chatId, now }) {
  return { sessionId: String(sessionId ?? ''), chatId: chatId ?? null, at: now }
}

/** The chat of this session's turn from its record, or null (another session's, none, or no chat). @param {any} record @param {unknown} sessionId @returns {string | null} */
export function missionTurnChatFor(record, sessionId) {
  if (!isObject(record) || !String(sessionId ?? '') || record.sessionId !== String(sessionId)) return null
  return typeof record.chatId === 'string' && /^\d+$/.test(record.chatId) ? record.chatId : null
}

/** Read a chat's missions, including state written by an older daemon. @param {any} chat @returns {any[]} */
export function missionTurnEntries(chat) {
  if (!isObject(chat)) return []
  return isObject(chat.missions) ? Object.values(chat.missions).filter(isObject) : (chat.missionId != null ? [chat] : [])
}

/** A chat whose missions were all checked under MISSION_TURN_REUSE_MS ago, or null. @param {any} state @param {unknown} chatId @param {number} now @returns {any} */
export function freshMissionTurnEntry(state, chatId, now) {
  const entry = isObject(state?.chats) ? state.chats[String(chatId ?? '')] : null
  const entries = missionTurnEntries(entry)
  if (entries.length === 0 || entries.some((entry) => !Number.isFinite(entry.checkedAt) || now - entry.checkedAt >= MISSION_TURN_REUSE_MS)) return null
  return entry
}

/** What the state keeps of one goal: never a check result, never evidence. */
function goalRow(goal) {
  return {
    id: Number(goal.id),
    name: text(goal.name),
    doneWhen: text(goal.doneWhen),
    done: goal.done === true,
    ...(isObject(goal.check) ? { check: goal.check } : {}),
    ...(isObject(goal.waiting) ? { waiting: goal.waiting } : {}),
  }
}

/** The goals a passing list still names as open. */
/** @param {any} entry @returns {Array<{ id: number, name: string, evidence: string }>} */
export function openPassing(entry) {
  if (!isObject(entry) || !Array.isArray(entry.passing)) return []
  const goals = Array.isArray(entry.goals) ? entry.goals : []
  return entry.passing.filter((p) => {
    if (!isObject(p) || !Number.isInteger(p.id) || !text(p.name)) return false
    const goal = goals.find((g) => isObject(g) && g.id === p.id)
    return !goal || goal.done !== true
  })
}

/** An entry from the server's goal checks read: the goals, and the open ones whose check passed. */
/** @param {any} report @param {unknown} title @param {number} now @param {any} [snapshot] @returns {any} */
export function entryFromReport(report, title, now, snapshot = null) {
  const goals = Array.isArray(report?.goals) ? report.goals.filter(isObject) : []
  const passing = goals
    .filter((g) => g.done !== true && isObject(g.result) && g.result.outcome === 'pass')
    .map((g) => ({ id: Number(g.id), name: text(g.name), evidence: text(g.result.evidence) }))
  return {
    missionId: Number(report?.missionId),
    ...missionPlaceFields(snapshot),
    ...missionPlaceFields(report),
    updatedAt: report?.updatedAt ?? null,
    title: text(title),
    status: text(report?.status),
    goals: goals.map(goalRow),
    passing,
    checkedAt: now,
  }
}

/**
 * An entry from a mission snapshot (a WS frame or the daemon's own write). It carries no check results, so the
 * previous entry's passing list and clock survive only while the checked goals are unchanged.
 */
/** @param {any} mission @param {any} [previous] @returns {any} */
export function entryFromMission(mission, previous = null) {
  const goals = Array.isArray(mission?.miniGoals) ? mission.miniGoals.filter(isObject).map(goalRow) : []
  const checkedGoals = (rows) => (Array.isArray(rows) ? rows : [])
    .filter((goal) => isObject(goal.check))
    .map((goal) => ({ id: goal.id, check: goal.check }))
    .sort((a, b) => a.id - b.id)
  const same = !mission?.goalsOmitted && isObject(previous) && previous.missionId === Number(mission?.id) &&
    isDeepStrictEqual(checkedGoals(previous.goals), checkedGoals(goals))
  const entry = {
    missionId: Number(mission?.id),
    ...missionPlaceFields(mission),
    ...(mission?.goalsOmitted === true ? { goalsOmitted: true } : {}),
    updatedAt: mission?.updatedAt ?? null,
    title: text(mission?.title),
    status: text(mission?.status),
    goals,
    passing: same && Array.isArray(previous.passing) ? previous.passing : [],
    checkedAt: same && Number.isFinite(previous.checkedAt) ? previous.checkedAt : null,
  }
  entry.passing = openPassing(entry).filter((passing) => goals.some((goal) => goal.id === passing.id))
  return entry
}

/** Replay omits checks on done goals. Only open checks can affect Stop. */
export function sameMissionTurnGoals(left, right) {
  const rows = (entry) => (Array.isArray(entry?.goals) ? entry.goals : [])
    .map((goal) => goalRow(goal.done === true ? { ...goal, check: null } : goal))
    .sort((a, b) => a.id - b.id)
  return left?.missionId === right?.missionId && left?.status === right?.status &&
    isDeepStrictEqual(rows(left), rows(right))
}

/**
 * The only acceptance rule for server goal state, regardless of its source.
 * Keep canonical state after display eviction. Open goal state has a server
 * updatedAt; receipt/check clocks never order it. Two agreeing explicit legacy
 * reports confirm irreversible closure without inventing a revision.
 * Equal revisions normally attach checks only to identical held goals. A
 * reconciled read may correct equal-time goals after stable server reads agree.
 * Callers may restore the held entry after eviction.
 */
export function createMissionTurnStore() {
  const held = new Map()
  return {
    keep(chatId, incoming, { reconciled = false, terminalConfirmed = false } = {}) {
      const prior = held.get(incoming?.missionId)
      const time = typeof incoming?.updatedAt === 'string' ? Date.parse(incoming.updatedAt) : NaN
      if (!Number.isInteger(incoming?.missionId) || incoming.missionId <= 0 ||
          (prior && prior.chatId !== chatId)) {
        return { entry: prior?.chatId === chatId ? prior.entry : null, changed: false }
      }
      if (prior?.terminal) return { entry: prior.entry, changed: false }
      const terminal = ['completed', 'abandoned', 'failed'].includes(incoming.status)
      if (terminalConfirmed && terminal && prior) {
        // Closure is irreversible for this mission id. Do not invent a revision
        // for a legacy report or let a later open response resurrect it.
        const entry = structuredClone(incoming)
        held.set(incoming.missionId, { chatId, entry, terminal: true })
        return { entry, changed: true }
      }
      if (!Number.isFinite(time)) return { entry: prior?.entry ?? null, changed: false }
      const oldTime = prior ? Date.parse(prior.entry.updatedAt) : -Infinity
      let entry = prior?.entry ?? null
      let changed = false
      // A bounded replay gives the place but no goals. A full frame or
      // report at that revision can fill the gap, never the reverse.
      const fillsGap = entry?.goalsOmitted && !incoming.goalsOmitted
      if (time > oldTime || ((reconciled || fillsGap) && time === oldTime)) {
        entry = structuredClone(incoming)
        changed = true
      } else if (time === oldTime && sameMissionTurnGoals(entry, incoming) &&
          Number.isFinite(incoming.checkedAt) && incoming.checkedAt > (entry.checkedAt ?? -Infinity)) {
        // This is a check observation about the held revision, not a goal write.
        entry = { ...entry, passing: structuredClone(incoming.passing), checkedAt: incoming.checkedAt }
        changed = true
      }
      if (changed) held.set(incoming.missionId, { chatId, entry })
      return { entry, changed }
    },
  }
}

// When a mixed chat is too big, drop its last pause before losing active work.
// Keep just its id so a resume, close or fresh snapshot clears the local count.
function trimPausedMission(chats, kept) {
  for (let i = kept.length - 1; i >= 0; i--) {
    const id = kept[i][0]
    const chat = chats[id]
    const rows = missionTurnEntries(chat)
    const paused = rows.filter((m) => m.status === 'paused')
    if (!paused.length || paused.length === rows.length) continue
    const last = inMissionOrder(paused, (m) => m.missionId).pop()
    const missions = { ...chat.missions }
    delete missions[last.missionId]
    chats[id] = { ...chat, missions, omittedPauses: [...(chat.omittedPauses ?? []), last.missionId] }
    return true
  }
  return false
}

/** Set one mission in a chat, or remove only the named mission. A null without an id removes the chat. */
/** @param {any} state @param {unknown} chatId @param {any} entry @param {{ assistantId?: unknown, now?: number, turnChatId?: string | null, missionId?: unknown, truncatedChats?: ReadonlyMap<string, {active: number, paused: number} | null> }} [opts] @returns {any} */
export function mergeMissionTurnEntry(state, chatId, entry, { assistantId, now, turnChatId, missionId, truncatedChats } = {}) {
  const chats = isObject(state?.chats) ? { ...state.chats } : {}
  const key = String(chatId ?? '').trim()
  if (key) {
    const omittedPauses = chats[key]?.omittedPauses?.filter((id) => id !== (entry?.missionId ?? missionId))
    const missions = Object.fromEntries(missionTurnEntries(chats[key]).map((row) => [String(row.missionId), row]))
    delete chats[key]
    if (entry) missions[String(entry.missionId)] = { ...entry, seenAt: now }
    else if (missionId != null) delete missions[String(missionId)]
    else for (const id of Object.keys(missions)) delete missions[id]
    if (Object.keys(missions).length > 0) {
      chats[key] = { missions, seenAt: now, ...(omittedPauses?.length ? { omittedPauses } : {}) }
    }
  }
  // Count the replay note in the same byte budget as the list it qualifies.
  if (truncatedChats) {
    for (const [id, chat] of Object.entries(chats)) {
      const omitted = truncatedChats.get(id)
      if (omitted !== undefined || chat.truncated) {
        chats[id] = { ...chat, truncated: omitted !== undefined, omitted: omitted ?? undefined }
      }
    }
  }
  // Keep chats with work ahead of paused-only chats at both cache limits.
  const hasActive = (chat) => Number(missionTurnEntries(chat).some((m) => m.status === 'active'))
  const kept = Object.entries(chats)
    .sort(([, a], [, b]) => hasActive(b) - hasActive(a) || Number(b?.seenAt ?? 0) - Number(a?.seenAt ?? 0))
    .slice(0, MISSION_TURN_MAX_CHATS)
  const merged = {
    schemaVersion: MISSION_TURN_SCHEMA,
    assistantId: String(assistantId ?? state?.assistantId ?? ''),
    updatedAt: now,
    turnChatId: turnChatId !== undefined ? turnChatId : (state?.turnChatId ?? null),
    chats: Object.fromEntries(kept),
  }
  // Current missions support twenty goals each. A count bound alone can
  // exceed the reader's byte limit and make every chat unreadable.
  while (kept.length > 0 && Buffer.byteLength(JSON.stringify(merged), 'utf8') > MAX_BYTES) {
    if (hasActive(kept[kept.length - 1][1]) && trimPausedMission(merged.chats, kept)) continue
    const [oldest] = kept.pop()
    delete merged.chats[oldest]
  }
  return merged
}

const OPEN = new Set(['active', 'paused'])

function goalLine(goal) {
  const parts = [`done when: ${goal.doneWhen}`]
  const check = describeGoalCheck(goal.check)
  if (check) parts.push(`server check: ${check}`)
  if (isObject(goal.waiting)) {
    const on = goal.waiting.on === 'owner' ? 'your owner' : 'agent'
    parts.push(`waiting on ${on} ${text(goal.waiting.who)}: ${text(goal.waiting.why)}`)
  }
  return `- ${goal.id}. ${goal.name} (${parts.join('; ')})`
}

/** The block put in front of the agent when a turn starts in a chat with an open mission, or null. */
/** @param {any} entry @returns {string | null} */
export function missionTurnContext(entry) {
  const missions = inMissionOrder(missionTurnEntries(entry), (row) => row.missionId)
  const ordered = missions.some((row) => row.ownerOrder !== undefined)
  // Stable within each group. Legacy id lists have no priority instruction.
  if (ordered) missions.sort((a, b) => Number(a.status === 'paused') - Number(b.status === 'paused'))
  const blocks = missions.map(missionBlock).filter(Boolean)
  if (!blocks.length) return null
  const list = blocks.join('\n\n')
  if (!ordered) return list
  const { active, paused } = entry.omitted ?? {}
  const counts = Number.isSafeInteger(active) && Number.isSafeInteger(paused) && active >= 0 && paused >= 0
    ? ` Replay omitted ${active} active and ${paused} paused.` : ''
  const local = Array.isArray(entry.omittedPauses) ? entry.omittedPauses.length : 0
  const cache = local ? ` The saved list omitted 0 active and ${local} paused.` : ''
  const note = entry.truncated || local ? 'Lower missions in this chat may be missing.' + counts + cache + '\n' : ''
  return 'Work these top first. Move to the next only when every open goal above is waiting on somebody. A paused mission counts as waiting; skip it.\n' + note + list
}

function missionBlock(entry) {
  if (!isObject(entry) || !OPEN.has(entry.status)) return null
  const heading = `HOAI: Mission #${entry.missionId} "${entry.title}" is ${entry.status} in this chat.`
  if (entry.status === 'paused') return `${heading} Skip it until it resumes.`
  if (entry.goalsOmitted) return `${heading} Check its goals before moving on.`
  if (entry.goals?.length === 0) return `${heading} It has no goals yet.`
  const open = (Array.isArray(entry.goals) ? entry.goals : []).filter((g) => isObject(g) && g.done !== true)
  if (open.length === 0) return null
  return [
    `${heading} Its open mini goals:`,
    ...open.map(goalLine),
    `Tick a goal with tick_mini_goal (mission_id: ${entry.missionId}) the moment its done when line is true. When the next step on a goal is ` +
      "somebody else's, mark it with set_goal_waiting. The server ticks a goal whose check passes on its own.",
  ].join('\n')
}

/**
 * Is there anything for the Stop hook to ask? Only when the turn's chat has an open mission with an open goal that
 * carries a check: every other turn ends at once, with no wait.
 */
/** @param {any} state @param {string | null} chatId the chat of THIS turn (missionTurnChatFor) @returns {boolean} */
export function missionTurnNeedsAsk(state, chatId) {
  if (!chatId || !isObject(state) || !isObject(state.chats)) return false
  return missionTurnEntries(state.chats[chatId]).some((entry) => entry.status === 'active' && Array.isArray(entry.goals) &&
    entry.goals.some((g) => isObject(g) && g.done !== true && isObject(g.check)))
}

function blockReason(missionId, passing) {
  const lines = passing.map((p) => `- ${p.id}. ${p.name}: ${text(p.evidence) || 'its server check passes'}`)
  return [
    `Mission #${missionId} has ${passing.length === 1 ? 'a goal whose' : 'goals whose'} server check now passes but ${passing.length === 1 ? 'is' : 'are'} not ticked:`,
    ...lines,
    `Tick each with tick_mini_goal (mission_id: ${missionId}, its goal_id and that evidence), or say in one line why it should stay open, then end your turn.`,
  ].join('\n')
}

/**
 * The Stop decision, from the daemon's answer to THIS stop's ask and nothing else. The second stop of the same turn
 * always goes through (the agent ticked or said why), and a missing, late or malformed answer allows: the check helps,
 * it never traps a session (and a cached list could name a goal already ticked elsewhere).
 */
/** @param {{ stopHookActive?: boolean, answer: any, state?: any, now?: number }} input @returns {{ block: boolean, reason?: string }} */
export function missionTurnStopDecision({ stopHookActive, answer }) {
  if (stopHookActive === true) return { block: false }
  if (!isObject(answer)) return { block: false }
  const missions = Array.isArray(answer.missions) ? answer.missions : [answer]
  const reasons = missions.filter(isObject).flatMap((mission) => {
    const passing = openPassing({ passing: mission.passing, goals: [] })
    return passing.length > 0 ? [blockReason(mission.missionId ?? '?', passing)] : []
  })
  return reasons.length > 0 ? { block: true, reason: reasons.join('\n\n') } : { block: false }
}

/**
 * The daemon's answer to the Stop hook's ask: read the ask, and when it is new compute what passes now and write the
 * answer. A compute that fails answers an empty list with its error, so the hook allows at once instead of waiting out
 * its budget. Returns the ask id now answered (or the last one), or null when there is no readable ask. Never throws.
 */
/** @param {{ askPath: string, answerPath: string, lastAnswered: string | null, compute: (ask: any) => Promise<any>, now?: () => number }} input @returns {Promise<string | null>} */
export async function answerMissionTurnAsk({ askPath, answerPath, lastAnswered, compute, now = Date.now }) {
  const ask = readMissionTurnJson(askPath)
  if (!isObject(ask) || typeof ask.askId !== 'string' || !ask.askId) return null
  if (ask.askId === lastAnswered) return lastAnswered
  // No hook waits this long: an ask left from before a restart, or from a hook that gave up, is removed unanswered.
  if (!Number.isFinite(ask.at) || now() - ask.at > MISSION_TURN_ASK_MAX_AGE_MS) {
    removeQuietly(askPath)
    return null
  }
  let answer
  try {
    const found = await compute(ask)
    answer = {
      askId: ask.askId,
      ...(found?.chatId != null ? { chatId: String(found.chatId) } : {}),
      ...(found?.missionId != null ? { missionId: found.missionId } : {}),
      ...(Array.isArray(found?.missions) ? { missions: found.missions.map((mission) => ({
        missionId: mission.missionId, passing: Array.isArray(mission.passing) ? mission.passing : [],
      })) } : {}),
      passing: Array.isArray(found?.passing) ? found.passing : [],
      at: now(),
    }
  } catch (err) {
    answer = { askId: ask.askId, passing: [], error: String(err?.message ?? err).slice(0, 200), at: now() }
  }
  try {
    writeMissionTurnJson(answerPath, answer)
  } catch {
    return lastAnswered
  }
  // Only while the file still holds THIS ask: a hook that gave up and the next turn's Stop may have written a newer one
  // meanwhile, and that one must stay to be answered.
  if (readMissionTurnJson(askPath)?.askId === ask.askId) removeQuietly(askPath)
  return ask.askId
}

function removeQuietly(path) {
  try {
    rmSync(path, { force: true })
  } catch {
    /* the next look removes it */
  }
}
