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
 *   recoveredChat(text)                       a live session shows: after Continue, the only proof
 *                                             that the chat was copied
 *
 * Enter is planned ONLY with the one marker on the screen sitting on a row that reads exactly "Copy
 * to <login> and continue" (or exactly "Continue" after it), and that row is there once. So whatever
 * else a later Claude Code puts on the screen, Exit Claude Code, Change login and "Continue, and
 * don't ask again" can never be what an Enter picks. The other keys are one arrow up or down, which
 * choose nothing. There is no key for a digit, Escape or text.
 *
 * A SCREEN IS KNOWN BY ITS STRUCTURE AT THE BOTTOM (round 5). The menu: its rule (as wide as the pane),
 * its heading and every expected row under it, the words read whole however the width wrapped them. The
 * composer: its top rule, its prompt, its bottom rule and its footer. Above either, any transcript: a
 * banner, warnings, replies, older messages. But no other question, menu, footer, partial heading or
 * dialog border anywhere in the pane (foreignRow): one such row and nothing is planned. A reply, a tool's
 * result and a message are known by their marks and may hold any words (round 6).
 *
 * THE WIDTH. A tmux read carries the pane's width as its last row (`hoai-pane-width:<n>`, lib/account-keys.mjs),
 * because a capture leaves out the blank cells at the end of a row; the menu's rule must be exactly that
 * wide. A console read (Windows) draws the rule as blanks and carries no width.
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
/** The confirm screen's words, as one line: the width wraps them onto as many rows as it needs. */
const COPY_WORDS = 'Continuing this conversation in a new account shares its history, including the files that Claude read, with that account.'

/** The last row of a tmux account read: the pane's width (lib/account-keys.mjs tmuxAccountCaptureArgs). */
export const PANE_WIDTH_ROW = 'hoai-pane-width:'
const WIDTH_ROW_RE = /^hoai-pane-width:([1-9]\d{0,3})$/

/** The pane without hoai's width row, and that width (null when the read carried none). */
function paneOf(text) {
  if (typeof text !== 'string') return { text: '', width: null }
  const lines = text.split(/\r?\n/)
  let end = lines.length
  while (end > 0 && lines[end - 1].trim() === '') end--
  const m = end > 0 ? WIDTH_ROW_RE.exec(lines[end - 1].trim()) : null
  if (!m) return { text, width: null }
  return { text: lines.slice(0, end - 1).join('\n'), width: Number(m[1]) }
}

// -- what may stand anywhere above a known screen ----------------------------------------------------

/** Words of the account screens, of a dialog, a question or a menu footer, anywhere in a row. */
const FOREIGN_WORDS_RE = new RegExp([
  'This session belongs', 'Started as another', 'Copy this session', 'Logged in as', 'Exit Claude Code', 'Change login',
  'Copy to \\S+ and continue', "don't ask again for", 'Continuing this conversation in a new account', 'Go Back',
  'Do you want to (?:proceed|make this edit|create|allow|continue)', 'Trust this (?:folder|repository|directory|plugin)',
  'Quick safety check', 'Accessing workspace', 'Resuming the full session', 'Select (?:model|login method)',
  'Choose the text style', 'WARNING: (?:Loading development|Claude Code running)', 'Not logged in',
  '\\b(?:[Ee]nter|[Ee]sc|[Tt]ab|[Ss]pace|↑/?↓?|[Aa]rrow keys?) to (?:confirm|select|cancel|exit|go back|navigate|choose|toggle|continue|accept|submit)\\b',
].join('|'))
/** The rows a known question, menu or footer begins with: a row that is only the first part of one is that screen being drawn. */
const KNOWN_ROWS = [
  ACCOUNT_HEAD, 'Started as another account', 'Started as', 'Logged in as', 'Exit Claude Code', 'Change login', 'Copy to',
  'Copy this session to', COPY_WORDS, 'Continue', "Continue, and don't ask again for", 'Go Back',
  'enter to confirm · esc to exit', 'enter to confirm · esc to cancel', 'Enter to confirm',
  'Do you want to proceed?', 'Trust this folder?', 'Trust this repository?', 'Select model', 'Accessing workspace:',
  'Quick safety check', 'WARNING:', 'Resuming the full session', 'Select login method', 'Choose the text style',
]
/** A regex source for any first part of `words`, none included: a row being drawn stops at any cell. */
const startOf = (words) => [...words].reduceRight((rest, ch) => `(?:${ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${rest})?`, '')
/**
 * The account screens' rows that carry an address (Started as, Logged in as, Copy to, Copy this session to,
 * Continue and don't ask again): the whole row, or a first part of it cut anywhere after its address began.
 * Words that only begin the same way ("Copy to the docs folder and then") are not one.
 */
const ADDRESS_ROW_RE = new RegExp(`^(?:(?:Started as|Logged in as):? \\S+|Copy to \\S+${startOf(' and continue')}|Copy this session to \\S+|Continue, and don't ask again for \\S+(?: \\S+(?: \\S+)?)?)$`)
/**
 * A row of the conversation by its mark: a reply (● on Linux and Windows, ⏺ on a Mac: round 7), a tool's
 * result (⎿), or a message (❯ at the very first column). Not ">": round 4 holds "> Continue" at the top of
 * a pane as a dialog being repainted, so a row marked ">" keeps every rule below (it is refused as before
 * when its words start a known row).
 */
const TRANSCRIPT_RE = /^(?:\s*[●⏺⎿]|\u276f(?: |$))/

/**
 * A row that is not transcript. Anywhere: a control byte (a plain capture has none), a dialog border (▔),
 * a row that starts at the very first column with a letter or a digit (Claude Code draws none there: its
 * rows start with a mark, ● ✻ ❯ > ⚠ ⎿ or the banner's art, or are indented), or a menu row (an indented
 * marker, or a marker on a numbered option). A row marked as conversation (TRANSCRIPT_RE) may hold any
 * other words: a reply, a tool's result and a message say what was said (round 6). Any other row: a
 * dialog's, a question's or a footer's words, an address row of the account screens, or the first part of
 * a known row, which is that screen being drawn. Only a reply's own wrapped row (`reply`: right under a ●
 * row or its wrapped rows, no blank row between, and itself an indented row with no mark, as foreignRows
 * checks) may stop where a word of a known row stops, as words wrap; cut inside a word, or anywhere else,
 * it is still refused. A row marked ">" right under a reply is not one (round 7).
 */
function foreignRow(row, reply = false) {
  if (/[\x00-\x08\x0b-\x1f\x7f▔]/.test(row)) return true
  const text = row.trim().replace(/\s+/g, ' ')
  if (!text) return false
  if (/^[\p{L}\p{N}]/u.test(row)) return true
  if (/^\s+\u276f/.test(row) || /^\s*[\u276f>]\s*\d{1,2}\.\s/.test(row)) return true
  if (TRANSCRIPT_RE.test(row)) return false
  const words = text.replace(/^[\u276f>] ?/, '')
  if (FOREIGN_WORDS_RE.test(text) || ADDRESS_ROW_RE.test(words)) return true
  return !!words && KNOWN_ROWS.some((known) => known.startsWith(words) && !(reply && (known.length === words.length || known[words.length] === ' ')))
}

/**
 * Whether any of these rows, read top to bottom, is foreign (foreignRow), each knowing whether it wraps a reply:
 * only an indented row with no mark of its own (not ❯, not ">") right under a reply is the reply's wrapped row.
 */
function foreignRows(rows) {
  let reply = false
  for (const row of rows) {
    if (foreignRow(row, reply && /^\s+[^\s\u276f>]/.test(row))) return true
    reply = /^\s*[●⏺]/.test(row) || (reply && /^\s+\S/.test(row) && !TRANSCRIPT_RE.test(row))
  }
  return false
}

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
  // hoai's width row (a framed console shows it inside the frame): no row of the screen
  if (rows.length && !rows.at(-1).marked && WIDTH_ROW_RE.test(rows.at(-1).text)) rows.pop()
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
  text = paneOf(text).text
  const rows = text
    .replace(/Exit Claude Code +\/ +Change login +\/ +Copy to /g, 'Exit Claude Code\nChange login\nCopy to ')
    .replace(/(Copy this session to \S+\?) +(Continuing this conversation in a new account shares its history)/g, '$1\n$2')
    .replace(/ +Continue +\/ +Go Back\s*$/gm, '\nContinue\nGo Back')
  const menu = accountMenu(rows)
  if (!menu.body) {
    // A cropped or unfinished prompt still protects the agent against a
    // restart. Never infer addresses or offer a button from these fragments.
    if (menu.why === 'hoai_line' || sessionUp(text)) return null
    // Unknown drawing below a chat is a possible stop. Diagnosis cannot
    // make a pane actionable, even if a heading survives a line wrap.
    const flat = text.replace(/\s+/g, ' ')
    if (menu.why === 'nothing_sent' || (!menu.gate && !liveBoundary(text) &&
        !flat.includes(ACCOUNT_HEAD) && !flat.includes(COPY_HEAD) && !flat.includes('Started as another account'))) return null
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

/**
 * The visible rows, intact for authorization (dropping non-ASCII would turn the first cell of a repaint
 * into nothing), a console frame taken off, and the width hoai's read carried. `console`: a read with no
 * width, no rule glyph and no marker glyph, as a Windows console shows the screen (its rule is blanks).
 */
function visibleRows(text) {
  let lines = (typeof text === 'string' ? text : '').split(/\r?\n/).map((row) => row.trimEnd())
  while (lines[0] === '') lines.shift()
  while (lines.at(-1) === '') lines.pop()
  if (/^╭─+╮$/.test(lines[0]) && lines.at(-1) === '╰' + lines[0].slice(1, -1) + '╯') {
    if (!lines.slice(1, -1).every((row) => /^│.*│$/.test(row))) return { lines: [], width: null, console: false }
    lines = lines.slice(1, -1).map((row) => row.slice(1, -1).trimEnd())
    while (lines.at(-1) === '') lines.pop()
  }
  const { text: rest, width } = paneOf(lines.join('\n'))
  lines = rest.split('\n')
  while (lines.at(-1) === '') lines.pop()
  return { lines, width, console: width === null && !lines.some((row) => /[▔\u276f]/.test(row)) }
}

/**
 * What stands above the heading: the menu's rule, exactly as wide as the pane (the confirm screen may
 * draw a second one, a blank row apart); on a console, a blank row in its place. Above the rule any
 * transcript (the message that brought the screen up, replies, a banner), with no foreign row in it.
 */
function knownContext(rows, copy, width, console) {
  const above = rows.slice()
  if (!console) {
    if (width === null || !above.length) return false
    const rule = '▔'.repeat(width)
    if (above.pop() !== rule) return false
    if (copy && above.at(-1) === '' && above.at(-2) === rule) above.splice(-2)
  } else if (above.length && above.at(-1) !== '') return false
  return !foreignRows(above)
}

/** Where the menu's heading is in `lines`: the last row that is one, or -1. */
function headingAt(lines, gate) {
  const heading = (row) => (gate === 'copy' ? row.startsWith('  ' + COPY_HEAD) : ['  ' + ACCOUNT_HEAD, '  Started as another account'].includes(row))
  return lines.findLastIndex(heading)
}

// Called only for two validated menus. Copy can add another rule above
// confirmation. It cannot change the message or the rest of the context.
export function sameAccountContext(account, confirmation) {
  const context = (text, gate) => {
    const { lines } = visibleRows(text)
    return lines.slice(0, Math.max(0, headingAt(lines, gate))).filter((row) => row && !/^▔+$/.test(row)).join('\n')
  }
  return context(account, 'account') === context(confirmation, 'copy')
}

/**
 * Words wrapped onto rows: the first row, then rows indented by `indent` while the words read so far are
 * the start of `want`, joined with a space (a break between words) or none (a word longer than the row).
 * The number of rows taken when they read exactly `want`, else 0.
 */
function wrapped(rows, at, first, want, indent) {
  let read = first
  let n = 1
  while (read !== want) {
    const next = rows[at + n]
    if (next === undefined || !next.startsWith(indent) || next[indent.length] === ' ' || next.length === indent.length) return 0
    const more = next.slice(indent.length)
    if (want.startsWith(read + ' ' + more)) read += ' ' + more
    else if (want.startsWith(read + more)) read += more
    else return 0
    n++
  }
  return n
}

function completeMenu(text, gate, login) {
  const { lines, width, console } = visibleRows(text)
  if (width !== null && lines.some((row) => [...row].length > width)) return false
  const copy = gate === 'copy'
  const h = headingAt(lines, gate)
  if (h < 0 || !knownContext(lines.slice(0, h), copy, width, console)) return false
  const body = lines.slice(h + 1)
  // The footer, last, two blank rows above it.
  const footer = /^  enter to confirm ([·?→>�]|->|) esc to (exit|cancel)$/.exec(body.at(-1) ?? '')
  if (!footer || body.at(-2) !== '' || body.at(-3) !== '') return false
  const rows = body.slice(0, -3)
  let k = 0
  if (lines[h] !== (copy ? '  ' + COPY_HEAD + login + '?' : lines[h]) || rows[k++] !== '') return false
  let from = null
  if (copy) {
    const n = rows[k] === undefined ? 0 : wrapped(rows, k, rows[k].startsWith('  ') && rows[k][2] !== ' ' ? rows[k].slice(2) : '\0', COPY_WORDS, '  ')
    if (!n) return false
    k += n
  } else {
    from = /^  Started as {4}(\S+)$/.exec(rows[k++] ?? '')?.[1]
    if (!ADDRESS_RE.test(from ?? '') || rows[k++] !== '  Logged in as  ' + login) return false
  }
  if (rows[k++] !== '') return false
  const options = rows.slice(k)
  const gt = options.some((row) => /^  > /.test(row))
  if ((!gt && footer[1] !== '·') || (!copy && footer[2] !== 'exit')) return false
  const arrow = footer[1] === '·' ? '→' : footer[1]
  const labels = copy ? ['Continue', 'Go Back'] : ['Exit Claude Code', 'Change login', `Copy to ${login} and continue`, `Continue, and don't ask again for ${from} ${arrow} ${login}`]
  const numbered = /^  [❯> ] 1\. /.test(options[0] ?? '')
  let r = 0
  for (const [i, label] of labels.entries()) {
    const lead = numbered ? `${i + 1}. ` : ''
    const row = options[r]
    if (row === undefined || !/^  [❯> ] /.test(row)) return false
    const n = wrapped(options, r, row.slice(4), lead + label, ' '.repeat(4 + lead.length))
    if (!n) return false
    r += n
  }
  return r === options.length
}

/** A diagnostic capture can be too compact or ambiguous to drive keys. */
export function canOfferAccountCopy(text, login) {
  return planAccountScreen(text, { login, ownerApproved: true }).act === 'press'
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
  const choice = accountChoice(menu, login)
  if (choice.act === 'press' && !completeMenu(text, menu.gate, login)) return refuse(menu.gate, 'incomplete_menu')
  return choice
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

/** For read-only diagnosis, a message box below quoted words identifies
 * the words as history. It cannot authorize typing or retire a card. */
function liveBoundary(text) {
  const rows = text.split(/\r?\n/).map(row => row.trim())
  for (let i = rows.length - 1; i >= 0; i--) {
    if (/^[⏵▶ ]*bypass permissions on(?: \(shift\+tab to cycle\))?(?: · ← for agents)?$/.test(rows[i])) return { rows, end: i }
    if (!/^─{10,}$/.test(rows[i])) continue
    let j = i - 1
    while (j >= 0 && !/^─{10,}$/.test(rows[j])) j--
    if (j >= 0 && rows[j] === rows[i] && /^[❯>](?: |$)/.test(rows[j + 1])) return { rows, end: i }
  }
  return null
}

/** A row Claude Code draws under its message box: a mode, its hints, or nothing. */
export function isComposerFooter(row) {
  const text = row.trim()
  return !text || text === '? for shortcuts' || text === 'paste again to expand' ||
    /^⏸ manual mode on(?: · \? for shortcuts(?: · ← for agents)?)?$/.test(text) ||
    /^[⏵▶ ]*(?:bypass permissions|accept edits) on(?: \(shift\+tab to cycle\))?(?: · ← for agents)?$/.test(text)
}

export function sessionUp(text) {
  const boundary = typeof text === 'string' && liveBoundary(paneOf(text).text)
  return !!boundary && boundary.rows.slice(boundary.end + 1).every(isComposerFooter)
}

const RULE_RE = /^(?:─{8,}|━{8,})$/
const BYPASS_ROW_RE = /^[⏵▶ ]*bypass permissions on(?: \(shift\+tab to cycle\))?(?: · ← for agents)?$/

/**
 * The draft in the message box at the BOTTOM of the pane, or null when the pane does not end in one. The
 * box: its top rule, the prompt, its bottom rule (the same rule), then at most two footer rows (blank
 * rows between them). Above it any transcript, with no foreign row anywhere (foreignRow). The bottom rule
 * may carry hoai's own launch line of a live start over its first cells, as long as the top rule, cell for
 * cell. Recovery only (after Continue: is the session up?): a draft on several rows, and a console's live
 * footer under transcript alone.
 */
export function plainComposer(pane, recovery = false) {
  const { text } = paneOf(pane)
  const rows = text.split(/\r?\n/).map((row) => row.trimEnd())
  while (rows[0] === '') rows.shift()
  while (rows.at(-1) === '') rows.pop()
  // A console that shows no box: the live footer last, only transcript above it.
  if (recovery && rows.length && BYPASS_ROW_RE.test(rows.at(-1).trim()) &&
      !foreignRows(rows.slice(0, -1)) && !rows.slice(0, -1).some((row) => RULE_RE.test(row.trim()))) return ''
  // The footer, from the bottom.
  let end = rows.length
  const footer = []
  while (end > 0 && isComposerFooter(rows[end - 1]) && rows.length - end < 3) {
    end--
    if (rows[end].trim()) footer.unshift(rows[end].trim())
  }
  if (!footer.length && end < rows.length) return null
  if (footer.length > 2 || (footer.length === 2 && footer[0] !== 'paste again to expand')) return null
  const bottom = rows[end - 1]
  if (bottom === undefined) return null
  let top
  let prompt
  let draft
  if (/^╰─{4,}╯$/.test(bottom)) {
    // A framed box: one prompt row in the frame.
    top = end - 3
    prompt = /^│ [❯>](?:[ \u00a0](.*?))? *│$/.exec(rows[end - 2] ?? '')
    if (!prompt || rows[top] !== '╭' + bottom.slice(1, -1) + '╮') return null
    draft = prompt[1] ?? ''
  } else {
    let p = end - 2
    if (recovery) while (p > 0 && /^  [^ ❯>▔─]/.test(rows[p])) p--
    prompt = /^[❯>](?:[ \u00a0](.*))?$/.exec(rows[p] ?? '')
    top = p - 1
    if (!prompt || top < 0 || !RULE_RE.test(rows[top])) return null
    draft = prompt[1] ?? ''
    if (p < end - 2) {
      if (!draft) return null
      draft += '\n' + rows.slice(p + 1, end - 1).map((row) => row.slice(2)).join('\n')
    }
    // hoai's launch line of a live start, printed over the bottom rule (plugins before round 4 did; 2.1.319,
    // recorded): its rule part one glyph only, the top rule's (round 6: a last cell of another rule is no rule)
    const clobbered = /^\[hoai\] launch: outcome=live [^─━]+?(─+|━+)$/.exec(bottom)
    if (bottom !== rows[top] && !(clobbered && clobbered[1][0] === rows[top][0] && [...bottom].length === [...rows[top]].length)) return null
  }
  if (foreignRows(rows.slice(0, top))) return null
  return draft
}

export function recoveredChat(text) {
  return typeof text === 'string' && plainComposer(text, true) !== null
}
