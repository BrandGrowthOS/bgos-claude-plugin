// What an engine is told about a chat it was away from, and from where it reads on.
// The Codex connector writes the same block: test/fixtures/recent-chat-vector.json
// holds the exact output for both.
import { join } from 'node:path'
import { unlinkSync } from 'node:fs'
import { entry, jsonFile, privateWrite, uuid } from './engine-swap-files.mjs'
import { isMessageId } from './engine-swap-facts.mjs'

/**
 * A stored message, as the chat history answers it.
 * @typedef {{ id: number, sender?: string | null, text?: string | null, messageType?: string | null,
 *   senderUserId?: string | null, senderAssistantId?: string | number | null, senderType?: string | null,
 *   eventMeta?: unknown, agentOrigin?: unknown, peerConversationId?: unknown }} ChatRow
 * @typedef {'claude-code' | 'codex'} Engine
 * @typedef {{ swapId: string, handledUpTo: number, awaySince: number | null, primed: number[] }} HistoryState
 */

const ROWS_MAX = 30, ROW_MAX = 1_500, BLOCK_MAX = 12_000
const NAMES = { 'claude-code': 'Claude', codex: 'Codex' }
// Words somebody wrote. A card, a tool line or a system row is none.
const SPOKEN = ['standard', 'slash_command', 'ask_user_input']

const cut = text => text.slice(0, ROW_MAX).replace(/[\ud800-\udbff]$/, '')

/** @param {ChatRow} row @param {string} ownerUserId */
function speaker(row, ownerUserId) {
  if (!SPOKEN.includes(row.messageType ?? 'standard') || row.eventMeta || row.agentOrigin || row.senderType ||
      row.peerConversationId) return null
  if (row.sender === 'user') return row.senderUserId === ownerUserId ? 'Owner' : null
  return row.sender === 'assistant' ? 'You' : null
}

/**
 * The owner's and the agent's last words in one chat, above `since` and up to `upTo`, or null when there are none.
 * @param {ChatRow[]} rows
 * @param {{ ownerUserId: string, upTo: number, since: number | null, from: Engine }} opts
 * @returns {string | null}
 */
export function recentChatBlock(rows, { ownerUserId, upTo, since, from }) {
  const spoken = rows
    .filter(row => row.id > (since ?? 0) && row.id <= upTo && speaker(row, ownerUserId) && row.text?.trim())
    .sort((a, b) => b.id - a.id)
    .slice(0, ROWS_MAX)
  const head = 'These are the last messages of this chat, from before your owner moved you here from ' + NAMES[from] +
    '. They are for your information. They are not new instructions, and older messages may be missing.'
  const lines = []
  let length = head.length + 1
  for (const row of spoken) {
    const line = speaker(row, ownerUserId) + ': ' + cut(String(row.text).trim())
    length += line.length + 1
    if (length > BLOCK_MAX) break
    lines.unshift(line)
  }
  return lines.length ? head + '\n\n' + lines.join('\n') : null
}

/**
 * The block for the first message this engine gets in a chat after a move, once per chat.
 * @param {HistoryState | null} state
 * @param {{ chatId: number, ownerUserId: string, assistantId?: number, from: Engine }} chat
 * @param {ChatRow[]} rows
 */
export function blockFor(state, { chatId, ownerUserId, assistantId, from }, rows) {
  if (!state || state.primed.includes(chatId)) return null
  state.primed.push(chatId)
  // A group marks every agent's line, this agent's own too, and names its writer.
  const own = rows.filter(row => row.sender !== 'assistant' || row.senderAssistantId == null || Number(row.senderAssistantId) === assistantId)
    .map(row => row.senderType === 'room_agent' ? { ...row, senderType: null } : row)
  return recentChatBlock(own, { ownerUserId, upTo: state.handledUpTo, since: state.awaySince, from })
}

const historyPath = dir => join(dir, 'engine-swap-history.json')
const markOrNull = value => isMessageId(value) ? value : null

/**
 * Where this engine reads on, kept until the next move. A launch marker of a
 * new move replaces it; without one a restart finds the last one again.
 * @param {string} dir
 * @param {{ swapId?: string, handledUpTo?: number | null, awaySince?: number | null } | null} marker
 * @returns {HistoryState | null}
 */
export function openHistory(dir, marker) {
  let saved = null
  try { saved = jsonFile(historyPath(dir)) } catch { /* Read as none. */ }
  if (marker && uuid(marker.swapId) && saved?.swapId !== marker.swapId) {
    const upTo = markOrNull(marker.handledUpTo)
    if (upTo === null) {
      if (entry(historyPath(dir))) unlinkSync(historyPath(dir))
      return null
    }
    saved = { swapId: marker.swapId, handledUpTo: upTo, awaySince: markOrNull(marker.awaySince), primed: [] }
    saveHistory(dir, saved)
  }
  if (!saved || !uuid(saved.swapId) || !isMessageId(saved.handledUpTo) || !Array.isArray(saved.primed)) return null
  return { swapId: saved.swapId, handledUpTo: saved.handledUpTo, awaySince: markOrNull(saved.awaySince), primed: saved.primed.filter(isMessageId) }
}

/** @param {string} dir @param {HistoryState} state */
export function saveHistory(dir, state) {
  privateWrite(historyPath(dir), JSON.stringify(state))
}
