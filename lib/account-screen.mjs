/**
 * account-screen: the PURE rules for Claude Code's "This session belongs to another account" screen,
 * read as rows: a Windows console's visible rows, or `tmux capture-pane`. The start up gate on macOS
 * and Linux reads the same screen out of the terminal stream (lib/gate-block.tcl, the account rule);
 * here it is a start on Windows and an agent that was already running, on every computer.
 *
 * When the Claude login on a computer changes, a session started on the old login stops on this
 * screen. It is answered with "Copy to <login> and continue", then "Continue" on the screen after it,
 * only after an owner tap and when <login> is the one this computer's Claude Code uses now for the agent
 * (lib/claude-login-email.mjs). The words are the recorded ones (test/fixtures/gate-paints.json,
 * "account-2.1.352" and "copy-confirm-2.1.352").
 *
 *   planAccountScreen(text, { login, ownerApproved })   one look at one screen: one key, a refusal with its
 *                                             reason, or no account screen at all
 *   sessionUp(text)                           a live session shows: after Continue, the only proof
 *                                             that the chat was copied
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

const refuse = (gate, why) => ({ act: 'refuse', gate, why })
const none = (why) => ({ act: 'none', why })

// Both the read-only diagnosis and the key planner reject quotes and old frames.
function accountMenu(text) {
  const rows = rowsOf(text)
  // The last heading painted is the screen that is up: an older copy above it says nothing.
  const head = rows.findLastIndex((row) => !row.marked && (ACCOUNT_HEAD_RE.test(row.text) || LEGACY_HEAD_RE.test(row.text) || copyTarget(row.text) !== null))
  if (head < 0) return none(rows.some((row) => row.text.startsWith(`${ACCOUNT_HEAD}, so nothing was sent`)) ? 'nothing_sent' : 'no_account_screen')
  if (sessionUp(text)) return none('quoted')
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
  if (rest.some((row) => HOAI_RE.test(row.text))) return refuse(gate, 'hoai_line')
  if (below.length) return refuse(gate, 'below_footer')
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
  const menu = accountMenu(rows)
  if (!menu.body) {
    // A cropped or unfinished prompt still protects the agent against a
    // restart. Never infer addresses or offer a button from these fragments.
    if (menu.why === 'hoai_line' || sessionUp(text) || !accountPromptVisible(text)) return null
    return { from: null, to: null }
  }
  const address = (pattern) => {
    const matches = menu.body.map((row) => pattern.exec(row.text)?.[1]).filter(Boolean)
    return matches.length === 1 && ADDRESS_RE.test(matches[0]) ? matches[0] : null
  }
  const from = address(/^Started as:? (.+)$/)
  const to = menu.target === null ? address(LOGIN_ROW_RE) : menu.target
  return { from, to: ADDRESS_RE.test(to) ? to : null }
}

/** Recognize even a partially painted menu before unrelated typing. */
export function accountPromptVisible(text) {
  if (typeof text !== 'string') return false
  // Only diagnosis and vetoes use fragments. The planner still needs
  // the original heading, address and individual marked rows.
  const visible = text.replace(/\s+/g, ' ').replaceAll('This session belongs to another account, so nothing was sent', '')
  return /This session belongs|Started as another|Copy this session|Logged in as |Exit Claude Code|Change login|Copy to .+? and continue|Continuing this conversation in a new account|Go Back\b/.test(visible)
    || rowsOf(text).some(({ text }) => /^(?:This session|Copy this|Started as|Continue|Copy to(?: .*)?)$/.test(text))
}

/** A diagnostic capture can be too compact or ambiguous to drive keys. */
export function canOfferAccountCopy(text, login) {
  const menu = accountMenu(text)
  return !!menu.body && accountChoice(menu, login).act === 'press'
}

/** A preceding Enter, a saved profile and a matching login are never consent.
 * @param {unknown} text
 * @param {{ login: string | null, ownerApproved?: boolean }} options
 * @returns {{ act: 'press', gate: 'account' | 'copy', key: 'up' | 'down' | 'enter', at: number, want: number } | { act: 'refuse', gate: 'account' | 'copy', why: string } | { act: 'none', why: string }}
 */
export function planAccountScreen(text, { login, ownerApproved = false }) {
  const menu = accountMenu(text)
  if (!menu.body) return menu
  if (ownerApproved !== true) return refuse(menu.gate, 'owner_required')
  return accountChoice(menu, login)
}

function accountChoice(menu, login) {
  const { gate, target, body } = menu
  if (typeof login !== 'string' || !ADDRESS_RE.test(login)) return refuse(gate, 'login_unknown')

  let first = 0
  let wanted = CONTINUE
  if (gate === 'copy') {
    if (target !== login) return refuse(gate, 'other_login')
  } else {
    const logins = body.filter((row) => LOGIN_ROW_RE.test(row.text))
    if (logins.length !== 1) return refuse(gate, logins.length ? 'two_login_rows' : 'no_login_row')
    if (LOGIN_ROW_RE.exec(logins[0].text)[1] !== login) return refuse(gate, 'other_login')
    first = body.indexOf(logins[0]) + 1
    wanted = `Copy to ${login} and continue`
  }
  const named = gate === 'copy' ? 'continue' : 'copy'
  const want = body.findIndex((row, i) => i >= first && row.text === wanted)
  if (want < 0) return refuse(gate, `no_${named}_row`)
  if (body.some((row, i) => i > want && row.text === wanted)) return refuse(gate, `two_${named}_rows`)
  const marked = body.flatMap((row, i) => (row.marked ? [i] : []))
  if (marked.length !== 1) return refuse(gate, marked.length ? 'two_markers' : 'no_marker')
  const at = marked[0]
  if (at < first) return refuse(gate, 'marker_elsewhere')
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
 * its message box: a drawn line, the row of the box's own marker, a drawn line. A disappearing menu
 * alone does not prove recovery.
 * @param {unknown} text the screen's rows
 * @returns {boolean}
 */
export function sessionUp(text) {
  const lines = typeof text === 'string' ? text.split('\n') : []
  const rows = []
  let live = -1
  for (const [index, raw] of lines.entries()) {
    const drawn = DRAWN_RE.test(raw)
    const words = raw.replace(/[^\x20-\x7e\u276f]+/g, ' ').trim()
    if (!drawn && !words) continue
    if (words.startsWith('bypass permissions on') ||
        (drawn && rows.at(-2)?.drawn && !rows.at(-1).drawn && /^[>\u276f]/.test(rows.at(-1).words))) live = index
    rows.push({ drawn, words })
  }
  // A new question below the most recent box or live footer belongs to a
  // later frame. A quoted question above that same box is history.
  return live >= 0 && !accountPromptVisible(lines.slice(live + 1).join('\n'))
}
