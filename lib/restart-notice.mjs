/**
 * restart-notice: the owner reads WHY a Restart did not restart (RESTARTFIX6, the review's item 6).
 *
 * The app tells an owner one fixed sentence for every Restart that failed ("Not restarted. The Helper
 * on this computer could not do it."). The reason, which the Helper knows to the word, stayed in the
 * job's record and in the Helper's log: an owner with an agent started before the start record existed,
 * a key the Helper does not hold, or another Claude Code open in the agent's folder pressed Restart
 * again and again and read the same sentence each time.
 *
 * The Helper has no way to post into a chat; the agent's daemon does. So the Helper drops
 * ~/.bgos-agent/<id>/restart-notice.json, and the daemon of that agent (server.ts, with
 * lib/restart-notice-intake.ts) posts it into the owner's own chat, once: the limit notice's way
 * (lib/limit-notice.ts).
 *
 * The file holds TOKENS only: which of a fixed list of reasons, which of a fixed list of things, and the
 * NAMES of settings (never a value, never a path, never a sentence). The words are built here from
 * fixed templates, so a file any program of this user can write never puts words of its own into the
 * owner's chat. A note older than RESTART_NOTICE_MAX_AGE_MS is dropped unsaid: an agent that was down
 * when its Restart failed does not greet its owner days later with the reason of a press long past.
 *
 * Plain JavaScript, no imports: the watcher's bundle carries it, and the daemon imports it.
 */

export const RESTART_NOTICE_FILE_NAME = 'restart-notice.json'
export const RESTART_NOTICE_SCHEMA_VERSION = 1
/** A press older than this is no longer on the owner's mind. */
export const RESTART_NOTICE_MAX_AGE_MS = 30 * 60_000

/**
 * Why the Restart did not do what was asked:
 *   no_record        there is no record of how the agent that runs was started;
 *   unsure           the Helper could not be sure what runs is what the record started;
 *   not_started      the Helper could not start it again as it was started (`what` says which part);
 *   not_as_started   it came back, and not as it is meant to run (`what` says how).
 */
export const RESTART_NOTICE_REASONS = Object.freeze(['no_record', 'unsure', 'not_started', 'not_as_started'])

// The agent's daemon says these in the agent's own chat, so "I" is the agent. `{names}` is where the
// names of settings go, when the note carries any.
const NOT_STARTED = Object.freeze({
  folder: 'my folder is gone, or belongs to another agent now',
  folder_unnamed: 'my folder does not say which agent I am, and nothing else on this computer tells a new start there that it is me. Put a file named .bgos-agent-id with my agent number into my folder, then press Restart again',
  plugin: 'the HOAI plugin I start from is not on this computer',
  node: 'no Node.js on this computer runs any more',
  claude: 'Claude Code does not run on this computer any more',
  login: 'the Claude login chosen for me is not on this computer any more, so every new start of me would stop. Choose a login for me in the app, then press Restart again',
  login_settings: 'the settings.json in my Claude folder cannot be read, or is a link. Its rules go with me to the Claude login chosen for me, so every new start of me would stop. Mend that file or choose another login for me, then press Restart again',
  login_instructions: 'the CLAUDE.md in my Claude folder is a link, not a plain file, or larger than 1 MB. It goes with me to the Claude login chosen for me, so every new start of me would stop. Put a plain file there or choose another login for me, then press Restart again',
  login_files: 'a file in the Claude login chosen for me cannot be read or written, so every new start of me would stop. Choose another login for me, then press Restart again',
  login_conversation: 'my conversation cannot be carried to the Claude login chosen for me, so every new start of me would stop. Choose another login for me, then press Restart again',
  service_note: 'the note of which service I last ran on cannot be read, so every new start of me would stop',
  provider: 'the server did not say which service I run on, and without that a new start of me would stop. Press Restart again in a minute; if it says the same, check my pairing and the key of my provider',
  account: 'the Helper does not hold the settings I run with{names}, so it could not start me as the same account',
  window: 'nothing on this computer can start me without a window (it needs tmux or script)',
  other_claude: 'another Claude Code is open in my folder, and a new start would wait for that one. Close it, then press Restart again',
  claude_folder: 'this computer did not say in which folder a second Claude Code that I started runs, and one in my own folder would keep a new start waiting. Press Restart again in a minute; if it says the same, close that second Claude Code first',
  service_rival: 'my background service is not the one that started me, and would start me as an account nothing recorded',
  keepalive: 'a keep-alive script of my own runs me',
})

const NOT_AS_STARTED = Object.freeze({
  no_report: 'I did not report how I was started',
  folder: 'I run in another folder',
  account: 'my launcher runs with other account settings than before{names}',
  logins: "my launcher was not started with the saved logins setting or the pairing file it had before{names}, so my next start may take another Claude login",
  provider: 'I am not on the provider chosen for me',
  login: 'I am not on the Claude login chosen for me',
  keys: 'my Claude Code runs with other keys than my launcher has{names}',
})

const NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/
const KEY_RE = /^[A-Za-z0-9_.:-]{1,80}$/
const MAX_NAMES = 8

const tokens = (value, known) => (Array.isArray(value) ? [...new Set(value.filter((v) => typeof v === 'string' && Object.hasOwn(known, v)))] : [])
const knownFor = (reason) => (reason === 'not_started' ? NOT_STARTED : reason === 'not_as_started' ? NOT_AS_STARTED : {})

/**
 * The note for one failed Restart. `key` tells one press from the next (the job's id). `what` and
 * `names` keep only what the fixed lists and the shape of a setting's name allow.
 * @param {{ key: string, at: number, reason: string, what?: string[], names?: string[], touched?: boolean }} p
 * `touched`: something of the agent was ended or started on the way.
 */
export function buildRestartNotice({ key, at, reason, what = [], names = [], touched = false }) {
  return {
    schemaVersion: RESTART_NOTICE_SCHEMA_VERSION,
    key: String(key ?? ''),
    at: new Date(at).toISOString(),
    reason,
    what: tokens(what, knownFor(reason)),
    names: [...new Set((Array.isArray(names) ? names : []).filter((n) => typeof n === 'string' && NAME_RE.test(n)))].slice(0, MAX_NAMES),
    touched: touched === true,
  }
}

/**
 * A note file's body, or null for anything that is not a whole note: nothing is said on a guess.
 * @param {string | null | undefined} raw
 * @returns {ReturnType<typeof buildRestartNotice> & { atMs: number } | null}
 */
export function parseRestartNotice(raw) {
  if (typeof raw !== 'string' || !raw) return null
  let p
  try {
    p = JSON.parse(raw)
  } catch {
    return null
  }
  if (!p || typeof p !== 'object' || Array.isArray(p) || p.schemaVersion !== RESTART_NOTICE_SCHEMA_VERSION) return null
  if (typeof p.key !== 'string' || !KEY_RE.test(p.key) || !RESTART_NOTICE_REASONS.includes(p.reason)) return null
  const atMs = Date.parse(typeof p.at === 'string' ? p.at : '')
  if (!Number.isFinite(atMs)) return null
  const note = buildRestartNotice({ key: p.key, at: atMs, reason: p.reason, what: p.what, names: p.names, touched: p.touched })
  // A reason that needs its part named says nothing without one.
  if ((note.reason === 'not_started' || note.reason === 'not_as_started') && note.what.length === 0) return null
  return { ...note, atMs }
}

/** Is this note still worth saying at `nowMs`? One from the future is not: its clock is not ours. */
export function restartNoticeFresh(notice, nowMs) {
  return nowMs - notice.atMs <= RESTART_NOTICE_MAX_AGE_MS && notice.atMs - nowMs <= 60_000
}

const sentence = (text) => `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? '' : '.'}`

/**
 * What the owner reads in the agent's chat. Fixed templates; the only words from the file are names of
 * settings, each of the shape NAME_RE allows.
 * @param {NonNullable<ReturnType<typeof parseRestartNotice>>} notice
 */
export function restartNoticeText(notice) {
  const named = notice.names.length > 0 ? ` (${notice.names.join(', ')})` : ''
  if (notice.reason === 'no_record') {
    return 'Restart from the app did not restart me: I was started before the Helper could record how. Restart me once by hand (type hoai in my folder). After that the Restart button works.'
  }
  if (notice.reason === 'unsure') {
    return 'Restart from the app did not restart me: the Helper could not be sure that what runs now is what it has a record of, so it touched nothing. Press Restart again in a minute; if it says the same, restart me once by hand (type hoai in my folder).'
  }
  if (notice.reason === 'not_started') {
    const parts = notice.what.map((what) => sentence(NOT_STARTED[what].replace('{names}', named)))
    const left = notice.touched ? '' : ' Nothing of me was ended.'
    return `Restart from the app did not restart me. ${parts.join(' ')}${left}`
  }
  const parts = notice.what.map((what) => sentence(NOT_AS_STARTED[what].replace('{names}', named)))
  return `Restart from the app brought me back, but not as I am meant to run. ${parts.join(' ')} The app shows that as not restarted.`
}
