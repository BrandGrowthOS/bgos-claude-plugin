/**
 * account-screen: the PURE rules for Claude Code's "This session belongs to another account" screen,
 * read as rows: a Windows console's visible rows, or `tmux capture-pane`. The start up gate on macOS
 * and Linux reads the same screen out of the terminal stream (lib/gate-block.tcl, the account rule);
 * here it is a start on Windows and an agent that was already running, on every computer.
 *
 * When the Claude login on a computer changes, a session started on the old login stops on this
 * screen. It is answered with "Copy to <login> and continue", then "Continue" on the screen after it,
 * and only when <login> is the one this computer's Claude Code uses now for the agent
 * (lib/claude-login-email.mjs). The words are the recorded ones (test/fixtures/gate-paints.json,
 * "account-2.1.352" and "copy-confirm-2.1.352").
 *
 *   planAccountScreen(text, { login, led })   one look at one screen: one key, a refusal with its
 *                                             reason, or no account screen at all
 *   sessionUp(text)                           a live session shows: after Continue, the only proof
 *                                             that the chat was copied
 *   screenWords(text)                         the screen's words for a status line, logins masked
 *
 * Enter is planned ONLY with the one marker on the screen sitting on a row that reads exactly "Copy
 * to <login> and continue" (or exactly "Continue" after it), and that row is there once. So whatever
 * else a later Claude Code puts on the screen, Exit Claude Code, Change login and "Continue, and
 * don't ask again" can never be what an Enter picks. The other keys are one arrow up or down, which
 * choose nothing. There is no key for a digit, Escape or text.
 *
 * Nothing here touches a file, a process, a clock or the network, and nothing is imported: every rule
 * is a row in test/account-screen.test.ts.
 */

export const ACCOUNT_HEAD = 'This session belongs to another account'
export const COPY_HEAD = 'Copy this session to '
const CONTINUE = 'Continue'
/** The longest words a status line carries (lib/gate-block.tcl hoai_plain). */
const WORDS_MAX = 400

const MARK = '\u276f'
const ACCOUNT_HEAD_RE = /^This session belongs to another account[.?]?$/
const LEGACY_HEAD_RE = /^Started as another account[.?]?$/
const LOGIN_ROW_RE = /^Logged in as:? (.+)$/
const FOOTER_RE = /^enter to (?:confirm|select)\b/i
/** A line of hoai's own: claude has ended under it (it prints one before it starts claude again). */
const HOAI_RE = /^\[hoai\]/
/** A row of this menu, in any version: without one, the heading is only words in a chat. */
const OPTION_RE = /^(?:Exit Claude Code|Change login|Copy to .+ and continue|Continue\b.*)$/
/** One plain address, as lib/claude-login-email.mjs isPlainLoginAddress. */
const ADDRESS_RE = /^(?=[!-~]{3,254}$)[^@]+@[^@]+$/

/**
 * The rows a screen shows, top to bottom: printable ASCII and the marker, every run of anything else
 * (a frame, a dot, spaces) one space, empty rows dropped. `marked`: the selection marker opens the row
 * (the figures pointer, or ">" where the console has no glyph for it). `text`: the row after the marker
 * and an "N. " number.
 * @param {unknown} text
 * @returns {Array<{ text: string, marked: boolean }>}
 */
function rowsOf(text) {
  const rows = []
  for (const raw of typeof text === 'string' ? text.split('\n') : []) {
    const line = raw.replace(/[^\x21-\x7e\u276f]+/g, ' ').trim()
    if (!line) continue
    const mark = /^(?:\u276f|>(?= |$)) ?/.exec(line)
    const words = mark ? line.slice(mark[0].length) : line
    rows.push({ text: words.replace(/^\d{1,2}\. /, ''), marked: mark !== null || words.includes(MARK) })
  }
  return rows
}

const refuse = (gate, why, text) => ({ act: 'refuse', gate, why, words: screenWords(text) })
const none = (why) => ({ act: 'none', why })

// Both the read-only diagnosis and the key planner reject quotes and old frames.
function accountMenu(text, allowLegacy) {
  const rows = rowsOf(text)
  // The last heading painted is the screen that is up: an older copy above it says nothing.
  const head = rows.findLastIndex((row) => !row.marked && (ACCOUNT_HEAD_RE.test(row.text) || (allowLegacy && LEGACY_HEAD_RE.test(row.text)) || copyTarget(row.text) !== null))
  if (head < 0) return none(rows.some((row) => row.text.startsWith(`${ACCOUNT_HEAD}, so nothing was sent`)) ? 'nothing_sent' : 'no_account_screen')
  const target = copyTarget(rows[head].text)
  const gate = target === null ? 'account' : 'copy'
  const rest = rows.slice(head + 1)
  const footer = rest.findIndex((row) => FOOTER_RE.test(row.text))
  const body = footer < 0 ? rest : rest.slice(0, footer)
  const below = footer < 0 ? [] : rest.slice(footer + 1)
  // Words in a chat: no row of the menu, or the message box under them (its marker is its own).
  if (!body.some((row) => OPTION_RE.test(row.text)) || below.some((row) => row.marked) || body.some((row) => row.marked && row.text === '')) return none('quoted')
  // The last frame of a claude that ended stays on the screen: hoai's line under it says so. And as in
  // the gate, one row more under the footer is another screen.
  if (rest.some((row) => HOAI_RE.test(row.text))) return refuse(gate, 'hoai_line', text)
  if (below.length) return refuse(gate, 'below_footer', text)
  return { body, gate, target }
}

/** The two addresses, only where the live menu actually names them. No pane text leaves here. */
export function accountScreenInfo(text) {
  // Some captures put the choices or the confirmation on one line. Only diagnosis may
  // split those words. The key planner always needs the individual rows and marker.
  if (typeof text !== 'string') return null
  const rows = text
    .replace(/Exit Claude Code +\/ +Change login +\/ +Copy to /g, 'Exit Claude Code\nChange login\nCopy to ')
    .replace(/(Copy this session to \S+\?) +(Continuing this conversation in a new account shares its history)/g, '$1\n$2')
    .replace(/ +Continue +\/ +Go Back\s*$/gm, '\nContinue\nGo Back')
  const menu = accountMenu(rows, true)
  if (!menu.body) return null
  const address = (pattern) => {
    const matches = menu.body.map((row) => pattern.exec(row.text)?.[1]).filter(Boolean)
    return matches.length === 1 && ADDRESS_RE.test(matches[0]) ? matches[0] : null
  }
  const from = address(/^Started as:? (.+)$/)
  const to = menu.target === null ? address(LOGIN_ROW_RE) : menu.target
  return { from, to: ADDRESS_RE.test(to) ? to : null }
}

/**
 * @param {unknown} text the screen's rows
 * @param {{ login: string | null, led?: boolean, ownerApproved?: boolean }} options
 *   At launch, only a preceding Enter on Copy permits confirmation. A verified owner tap
 *   also covers a running session already on the confirmation or showing the older heading.
 * @returns {{ act: 'press', gate: 'account' | 'copy', key: 'up' | 'down' | 'enter', at: number, want: number }
 *   | { act: 'refuse', gate: 'account' | 'copy', why: string, words: string }
 *   | { act: 'none', why: 'no_account_screen' | 'quoted' | 'nothing_sent' }}
 */
export function planAccountScreen(text, { login, led = false, ownerApproved = false }) {
  const menu = accountMenu(text, ownerApproved)
  if (!menu.body) return menu
  const { gate, target, body } = menu
  if (typeof login !== 'string' || !ADDRESS_RE.test(login)) return refuse(gate, 'login_unknown', text)

  let first = 0
  let wanted = CONTINUE
  if (gate === 'copy') {
    if (!led && !ownerApproved) return refuse(gate, 'not_led', text)
    if (target !== login) return refuse(gate, 'other_login', text)
  } else {
    const logins = body.filter((row) => LOGIN_ROW_RE.test(row.text))
    if (logins.length !== 1) return refuse(gate, logins.length ? 'two_login_rows' : 'no_login_row', text)
    if (LOGIN_ROW_RE.exec(logins[0].text)[1] !== login) return refuse(gate, 'other_login', text)
    first = body.indexOf(logins[0]) + 1
    wanted = `Copy to ${login} and continue`
  }
  const named = gate === 'copy' ? 'continue' : 'copy'
  const want = body.findIndex((row, i) => i >= first && row.text === wanted)
  if (want < 0) return refuse(gate, `no_${named}_row`, text)
  if (body.some((row, i) => i > want && row.text === wanted)) return refuse(gate, `two_${named}_rows`, text)
  const marked = body.flatMap((row, i) => (row.marked ? [i] : []))
  if (marked.length !== 1) return refuse(gate, marked.length ? 'two_markers' : 'no_marker', text)
  const at = marked[0]
  if (at < first) return refuse(gate, 'marker_elsewhere', text)
  return { act: 'press', gate, key: at === want ? 'enter' : at < want ? 'down' : 'up', at, want }
}

/** The address a "Copy this session to <address>" heading names, or "your current account" (its other
 *  form, refused as another login), or null for any other row. */
function copyTarget(row) {
  if (!row.startsWith(COPY_HEAD)) return null
  const to = row.slice(COPY_HEAD.length).replace(/[?.:]$/, '')
  return ADDRESS_RE.test(to) || to === 'your current account' ? to : null
}

/** A drawn line: ten of the box's horizontal stroke (lib/gate-block.tcl hoai_grid_rows). */
const DRAWN_RE = /\u2500{10}/

/**
 * Is a session up on this screen? Its live footer row ("bypass permissions on", as a row of its own), or
 * its message box: a drawn line, the row of the box's own marker, a drawn line. The same two signs as
 * the gate after Copy (lib/gate-block.tcl hoai_copy_shown); "the screen went away" is not one of them.
 * @param {unknown} text the screen's rows
 * @returns {boolean}
 */
export function sessionUp(text) {
  const rows = []
  for (const raw of typeof text === 'string' ? text.split('\n') : []) {
    const drawn = DRAWN_RE.test(raw)
    const words = raw.replace(/[^\x20-\x7e\u276f]+/g, ' ').trim()
    if (drawn || words) rows.push({ drawn, words })
  }
  return rows.some((row, i) => row.words.startsWith('bypass permissions on') || (!row.drawn && /^[>\u276f]/.test(row.words) && rows[i - 1]?.drawn === true && rows[i + 1]?.drawn === true))
}

/**
 * The account screen's words for a status line or a log: from its heading on, on one line, every login
 * masked, no double quote. Empty when there is none.
 * @param {unknown} text
 * @returns {string}
 */
export function screenWords(text) {
  const rows = rowsOf(text)
  const head = rows.findLastIndex((row) => row.text.startsWith(ACCOUNT_HEAD) || row.text.startsWith(COPY_HEAD))
  if (head < 0) return ''
  const words = rows.slice(head).map((row) => row.text).join(' ')
  return words.replace(/\S+@\S+/g, '<login>').replace(/"/g, "'").slice(0, WORDS_MAX).trim()
}
