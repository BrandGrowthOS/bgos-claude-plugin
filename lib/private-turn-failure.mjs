/**
 * What happens when the private turn hook fails (board row 01a28032): the log that keeps why, and the note that gets the
 * owner told when their message had to be blocked. The hook (bin/hoai-private-turn-hook.mjs, on a bare `node`) writes
 * both; the daemon (server.ts) reads the notes.
 */
import { appendFileSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { privatePromptTags, readPrivateJson, writePrivateJson } from './private-turn.mjs'

/** The log is started again past this; the one before it is kept beside it as `.1`. */
const LOG_MAX_BYTES = 64 * 1024

/** Where the log is: beside the markers, else (that folder is what is broken) one folder up. */
export const privateTurnLogPaths = (root) => [join(root, 'private-turn', 'hook-errors.log'), join(root, 'private-turn-hook-errors.log')]

/**
 * An error's name, code and message for the log. A JSON error quotes the text it could not read, which is the person's
 * message, so its own words are never kept.
 * @param {any} error
 */
export function describeHookError(error) {
  const text = (value, max) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '?').slice(0, max)
  const name = text(error?.name || 'Error', 64)
  const code = text(error?.code, 32)
  return { name, ...(code ? { code } : {}), message: error instanceof SyntaxError ? 'the hook payload is not valid JSON' : text(error?.message ?? error, 400) }
}

/** One line of JSON per failure, for this user only. Best effort: a hook never fails because its log did. */
export function logHookFailure(root, { event, error, result }) {
  const line = `${JSON.stringify({ at: new Date().toISOString(), event: event || 'unknown', ...describeHookError(error), result })}\n`
  for (const path of privateTurnLogPaths(root)) {
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      try { if (statSync(path).size > LOG_MAX_BYTES) renameSync(path, `${path}.1`) } catch { /* None yet, or it grows a little more. */ }
      appendFileSync(path, line, { mode: 0o600 })
      return
    } catch { /* The next place. */ }
  }
}

/** The daemon's one line for a person whose message was blocked. */
export const PRIVATE_BLOCKED_NOTICE = 'I could not open your message safely; please send it again.'
/** The daemon's line for the owner when a prompt came so damaged that nothing in it says whose message it was. */
export const PRIVATE_HELD_BACK_NOTICE = 'A message to me arrived damaged on this computer, so I held it back and did nothing with it. If you just wrote to me and got no answer, please send it again.'
/** Further ones this soon after are only logged: the owner already knows to send again. */
const HELD_BACK_AGAIN_MS = 10 * 60_000
/** Not inside the marker folder: when a prompt is blocked, that folder is what could not be written. */
export const privateBlockedDir = (root) => join(root, 'private-turn-blocked')
/** A note no daemon could act on for this long is dropped. */
const NOTE_KEEP_MS = 15 * 60_000
const POST_RETRY_MS = 15_000

/**
 * The chat and message a prompt's own card names in its opening tag, which is the first thing in it, or null. For a
 * payload that lost its delivery token: that is the card's last line, so whatever cuts the payload short takes it first.
 */
function cardMessage(prompt) {
  const open = /^\s*<channel\b[^>]*/.exec(String(prompt ?? '').slice(0, 64 * 1024))?.[0] ?? ''
  const id = (name) => new RegExp(`\\s${name}="([1-9][0-9]{0,15})"`).exec(open)?.[1]
  const [chatId, messageId] = [id('chat_id'), id('message_id')]
  return chatId && messageId ? { chatId, messageId: Number(messageId) } : null
}

/**
 * The hook's note that it blocked this prompt: which deliveries it carried, by tag (privateTokenTag), or with none the
 * message its card names, never its words. Returns what became of it, for the log: a prompt that names neither, typed in
 * the terminal, which shows the refusal, leaves no note, since no daemon could act on it. One whose payload came empty or
 * cut may have been anybody's message: its note names the session's own folder (`folderKey`), and the daemon of that
 * folder tells the agent's owner (Data's ruling 2, round 6).
 * @returns {string}
 */
export function noteBlockedPrompt(root, payload, folderKey = '') {
  const tags = privatePromptTags(payload?.prompt)
  const message = tags.length === 0 ? cardMessage(payload?.prompt) : null
  const unnamed = tags.length === 0 && message === null
  if (unnamed && !folderKey) return 'nobody told in a chat: the prompt names no message'
  try {
    writePrivateJson(join(privateBlockedDir(root), `${randomUUID()}.json`), { schemaVersion: 1, at: Date.now(), tags, ...(message ? { message } : {}), ...(unnamed ? { folderKey } : {}) })
    return unnamed ? 'the prompt did not run and names no message; note left for the daemon of its folder to tell the owner' : 'note left for the daemon to tell its sender'
  } catch (error) {
    return `nobody told in a chat: no note could be left (${describeHookError(error).code ?? describeHookError(error).name})`
  }
}

/** The daemon's line for the owner when the state folder cannot be written. */
export const privateStateFolderNotice = (root, why) =>
  `I cannot write to the folder where I keep my state on this computer: ${root} (${why}). Until that works again, what you write to me may not reach me, and I do nothing with it. Please check that the disk is not full and that I am allowed to write there, then send your last message again.`
const STATE_FOLDER_CHECK_MS = 30_000
/** The second try before anybody is told: a scanner or a backup can hold a file for a moment. */
const STATE_FOLDER_RECHECK_MS = 5_000

/**
 * A state folder that cannot be written fails closed: the hook cannot show that a prompt ran unmarked, so it holds it back,
 * and neither its note nor its log can be written either (Data's ruling 1, round 6). So the daemon does what the hook
 * would have to do (`probe`, probePrivateUnmarked: null or why not), and tells the owner in the chat, once for as long as
 * it lasts. `tellOwner` answers false while no chat of the owner is known, and is asked again.
 * @param {{ root: string, probe: () => string | null, tellOwner: (text: string) => Promise<boolean>, log: (line: string) => void, now?: () => number }} options
 */
export function createStateFolderWatch({ root, probe, tellOwner, log, now = Date.now }) {
  let nextAt = Number.NEGATIVE_INFINITY
  let failed = 0
  let told = false
  let busy = false
  return {
    async tick() {
      if (busy || now() < nextAt) return
      const why = probe()
      nextAt = now() + (why === null ? STATE_FOLDER_CHECK_MS : STATE_FOLDER_RECHECK_MS)
      if (why === null) {
        if (failed > 1) log('private turn: the state folder can be written again')
        failed = 0
        told = false
        return
      }
      failed++
      if (failed === 2) log(`private turn: the state folder ${root} cannot be written (${why}): a prompt that cannot be recorded is held back until it can`)
      if (failed < 2 || told) return
      busy = true
      try { told = await tellOwner(privateStateFolderNotice(root, why)) } catch (error) {
        log(`private turn: could not tell the owner that the state folder cannot be written, trying again: ${describeHookError(error).message}`)
        nextAt = now() + POST_RETRY_MS
      } finally { busy = false }
    },
  }
}

/**
 * The daemon's half: each tick reads the notes and tells the person, in the chat their message came from, once per
 * message. The folder is shared by every agent of this computer, so a note is this daemon's only when it delivered a
 * message the note names (deliveryOfTag, or tagOfMessage for one that lost its token), or, for one that names none, when
 * the note's folder is one of its own (`keys`). A post that fails is tried again until the note is too old, and then the
 * log says that nobody was told. `tellOwner` answers false while no chat of the owner is known.
 * @param {{ root: string, keys?: string[], deliveryOfTag: (tag: string) => { chatId: string, personal: boolean, messageId: number | null } | null,
 *   tagOfMessage: (message: { chatId: string, messageId: number }) => string | null,
 *   post: (chatId: string, text: string, messageId: number | null) => Promise<unknown>, tellOwner?: (text: string) => Promise<boolean>,
 *   log: (line: string) => void, now?: () => number }} options
 */
export function createBlockedPromptNotices({ root, keys = [], deliveryOfTag, tagOfMessage, post, tellOwner = async () => false, log, now = Date.now }) {
  const dir = privateBlockedDir(root)
  const told = new Set()
  let heldBackToldAt = Number.NEGATIVE_INFINITY
  let retryAt = 0
  let busy = false
  const remove = (path) => { try { rmSync(path, { force: true }) } catch { /* Read again: `told` keeps it to one line. */ } }
  const handle = async (path) => {
    const note = readPrivateJson(path)
    const at = Number.isFinite(note?.at) ? note.at : statSync(path).mtimeMs
    if (now() - at > NOTE_KEEP_MS) {
      remove(path)
      log(`private turn: the hook blocked a prompt at ${new Date(at).toISOString()} and nobody was told: no agent of this computer knew its message, or the chat could not be reached; why it was blocked is in ${privateTurnLogPaths(root)[0]}`)
      return
    }
    if (typeof note?.folderKey === 'string') {
      if (!keys.includes(note.folderKey)) return
      if (told.has(path)) return remove(path)
      const again = now() - heldBackToldAt < HELD_BACK_AGAIN_MS
      if (!again) {
        if (!(await tellOwner(PRIVATE_HELD_BACK_NOTICE))) return
        heldBackToldAt = now()
      }
      told.add(path)
      log(`private turn: the hook held back a prompt at ${new Date(at).toISOString()} whose payload was empty, cut or damaged, so nothing says whose message it was (${again ? 'the owner was told of one minutes ago' : 'the owner was asked to send it again'}); why is in ${privateTurnLogPaths(root)[0]}`)
      remove(path)
      return
    }
    const tags = (Array.isArray(note?.tags) ? note.tags : []).filter((tag) => typeof tag === 'string')
    const named = tags.length === 0 && note?.message ? tagOfMessage(note.message) : null
    if (named !== null) tags.push(named)
    let ours = false
    for (const tag of tags) {
      const delivery = deliveryOfTag(tag)
      if (!delivery) continue
      ours = true
      if (told.has(tag)) continue
      if (delivery.personal) await post(delivery.chatId, PRIVATE_BLOCKED_NOTICE, delivery.messageId)
      told.add(tag)
      while (told.size > 256) told.delete(told.values().next().value)
      log(`private turn: the hook blocked a prompt from chat ${delivery.chatId} (${delivery.personal ? 'its sender was asked to send it again' : "not a person's message, so nobody was asked to send it again"}); why is in ${privateTurnLogPaths(root)[0]}`)
    }
    if (ours) remove(path)
  }
  return {
    async tick() {
      if (busy || now() < retryAt) return
      let names
      try { names = readdirSync(dir).filter((name) => name.endsWith('.json')) } catch { return }
      busy = true
      try {
        for (const name of names) {
          try { await handle(join(dir, name)) } catch (error) {
            retryAt = now() + POST_RETRY_MS
            log(`private turn: could not tell a sender that their message was blocked, trying again: ${describeHookError(error).message}`)
          }
        }
      } finally { busy = false }
    },
  }
}
