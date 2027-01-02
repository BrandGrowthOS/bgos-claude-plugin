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
 * composer: its top rule (with the chat's title in it, or none), its prompt and its bottom rule. The box is the
 * proof of a chat; under it any row may stand but one that looks like a question (questionRow): a status line, a
 * mode, a shell that runs. Above the row of a mode, where the status line stands, fewer signs count as a question's. Above either, any transcript: a
 * banner, warnings, replies, older messages. But no other question, menu, footer, partial heading or
 * dialog border anywhere in the pane (foreignRow): one such row and nothing is planned. A reply, a tool's
 * result and a message are known by their marks and may hold any words (round 6).
 *
 * THE WIDTH. A tmux read carries the pane's width as its last row (`hoai-pane-width:<n>`, lib/account-keys.mjs),
 * because a capture leaves out the blank cells at the end of a row; the menu's rule must be exactly that
 * wide. A console read (Windows) draws a ▔ rule as blanks and carries no width.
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
/** What a row reads as that the Windows console did not hand over (bin/win32-account-screen.ps1 Snapshot), and the words it gets here. */
const UNREAD_ROW = '\ufffd'
const UNREAD_WORDS = '[a row that could not be read]'
/** One plain address, as lib/claude-login-email.mjs isPlainLoginAddress. */
const ADDRESS_RE = /^(?=[!-~]{3,254}$)[^@]+@[^@]+$/
/** The confirm screen's words, as one line: the width wraps them onto as many rows as it needs. */
const COPY_WORDS = 'Continuing this conversation in a new account shares its history, including the files that Claude read, with that account.'

/** The last row of a tmux account read: the pane's width (lib/account-keys.mjs tmuxAccountCaptureArgs). */
export const PANE_WIDTH_ROW = 'hoai-pane-width:'
const WIDTH_ROW_RE = /^hoai-pane-width:([1-9]\d{0,3})$/

/** The pane without hoai's width row, and that width (null when the read carried none). */
export function paneOf(text) {
  if (typeof text !== 'string') return { text: '', width: null }
  const lines = text.split(/\r?\n/)
  let end = lines.length
  while (end > 0 && lines[end - 1].trim() === '') end--
  const m = end > 0 ? WIDTH_ROW_RE.exec(lines[end - 1].trim()) : null
  if (!m) return { text, width: null }
  return { text: lines.slice(0, end - 1).join('\n'), width: Number(m[1]) }
}

/** How high and how wide the window of a read is: a tmux capture holds every row, the empty ones too. */
export function paneSize(text) {
  const { text: pane, width } = paneOf(text)
  return { rows: pane.split(/\r?\n/).length, width }
}

/** More rows than the question and its confirmation take from their heading to their footer in a window of 80 columns, long logins too. */
const QUESTION_ROWS = 22

/**
 * Is a window of this size high enough to show the whole question, from its heading on? In a lower one the heading is above the top
 * row, and a screen without it says nothing of whether the question still stands. A narrow window wraps the question onto more rows.
 */
export function holdsQuestion({ rows, width }) {
  return rows >= Math.ceil(QUESTION_ROWS * Math.max(1, 80 / (width ?? 80)))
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
 * a known row, which is that screen being drawn. No row is let off for standing under a reply
 * (ACCTSCREEN8): rounds 6 and 7 let a reply's wrapped row stop where a word of a known row stops, and the
 * review found that relief running on through a row marked ">". Such a pane is refused, and reported.
 * So is one with a row the Windows console did not hand over (UNREAD_ROW): it may be any of these.
 */
function foreignRow(row) {
  if (row === UNREAD_ROW) return true
  if (/[\x00-\x08\x0b-\x1f\x7f▔]/.test(row)) return true
  const text = row.trim().replace(/\s+/g, ' ')
  if (!text) return false
  if (/^[\p{L}\p{N}]/u.test(row)) return true
  if (/^\s+\u276f/.test(row) || /^\s*[\u276f>]\s*\d{1,2}\.\s/.test(row)) return true
  if (TRANSCRIPT_RE.test(row)) return false
  return knownWords(text, text.replace(/^[\u276f>] ?/, ''))
}

/** Whether a row (`words`: without its mark) holds words of a known screen, or is the first part of one. */
function knownWords(text, words) {
  if (FOREIGN_WORDS_RE.test(text) || ADDRESS_ROW_RE.test(words)) return true
  return !!words && KNOWN_ROWS.some((known) => known.startsWith(words))
}

/**
 * What a row under the message box looks like when it belongs to a question: it starts at the very first column
 * (Claude Code indents what it draws there: this is the rest of a wrapped heading, a shell's prompt or hoai's own
 * line), a marker, a numbered choice, a line or a frame, a key that answers, or a sentence that asks.
 */
const QUESTION_RE = new RegExp([
  '^\\S', '\\u276f', '^\\s*>', '^\\s*(?:[●⏺] )?\\d{1,2}[.)]\\s', '[─━▔]{8}', '^\\s*[╭╮╰╯│┌└├]',
  '(?:^|[^A-Za-z0-9_])(?:[Ee]nter|[Rr]eturn|[YyNn]) to [a-z]', '[Pp]ress (?:[Ee]nter|any key)', '[(\\[][Yy]/[Nn][)\\]]',
  '^\\s*[A-Z][^?]*\\s[^?]*\\?\\s*$', 'Paste code here', '\\[hoai\\]',
].join('|'))

/**
 * The row of a mode. Claude Code draws it under the message box of a live chat, the owner's status line right above it, and under no
 * question: a question takes the place of the box and of this row.
 */
const MODE_ROW_RE = /^\s*(?:[⏵▶]{1,2}|⏸) (?:bypass permissions|accept edits|plan mode|manual mode|auto mode) on(?![A-Za-z0-9_])/

/**
 * What still looks like a question above a mode row, where the owner's status line stands. An arrow, a bar, a number, a lone "?" and
 * text at the very first column are ordinary there. A numbered choice under a marker, a yes or no to choose, a whole line across,
 * a frame, a key that answers and a sentence that asks are not. The words of a known screen count as everywhere (knownWords).
 */
const QUESTION_OVER_MODE_RE = new RegExp([
  '^\\s*(?:[❯>●⏺]\\s*(?:\\d{1,2}[.)]\\s|(?:Yes|No)(?![A-Za-z0-9_]))|\\d{1,2}[.)]\\s+(?:Yes|No)(?![A-Za-z0-9_]))',
  '^\\s*(?:─{8,}|━{8,})\\s*$', '▔{8}', '^\\s*[╭╮╰╯│┌└├]', 'another account',
  '(?:^|[^A-Za-z0-9_])(?:[Ee]nter|[Rr]eturn|[YyNn]) to [a-z]', '[Pp]ress (?:[Ee]nter|any key)', '[(\\[][Yy]/[Nn][)\\]]',
  '^\\s*[A-Z][^?]*\\s[^?]*[A-Za-z]\\?\\s*$', 'Paste code here', '\\[hoai\\]',
].join('|'))

/** What Claude Code only tells under its message box in words that questions use too: no login, and a limit that ends by itself (recorded on 2.1.357). */
const TOLD_RE = /Not logged in(?! as)|Continuing automatically at [^·?]+ · esc to cancel/g

/**
 * Whether a row UNDER the message box looks like a question. The box itself (rule, prompt, rule) is the proof of a
 * chat, and any other row may stand under it: a status line, a mode, a shell that runs, usage words. `overMode`: a mode
 * row stands under this one, so it is a status line's place (QUESTION_OVER_MODE_RE). The same rule
 * in bin/win32-account-screen.ps1 QuestionRow and lib/gate-block.tcl hoai_question_row.
 */
export function questionRow(row, overMode = false) {
  if (row === UNREAD_ROW || /[\x00-\x08\x0b-\x1f\x7f]/.test(row)) return true
  const text = row.trim().replace(/\s+/g, ' ').replace(TOLD_RE, '')
  if (!text) return false
  if (overMode) return QUESTION_OVER_MODE_RE.test(row) || knownWords(text, text.replace(/^[●⏺⎿❯>] ?/, ''))
  return QUESTION_RE.test(row) || knownWords(text, text.replace(/^[●⏺⎿] ?/, ''))
}

/** Whether these rows, all that stands under the message box, hold no question: then it is the box of a live chat. */
export function noQuestionUnder(rows) {
  const mode = rows.findLastIndex((row) => MODE_ROW_RE.test(row))
  return rows.every((row, i) => isComposerFooter(row) || !questionRow(row, i < mode))
}

/** Whether any of these rows is foreign (foreignRow). */
function foreignRows(rows) {
  return rows.some((row) => foreignRow(row))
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
    const line = raw.trimEnd() === UNREAD_ROW ? UNREAD_WORDS : raw.replace(/[^\x21-\x7e\u276f]+/g, ' ').trim()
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
  // A row nobody read may say anything.
  if (rest.some((row) => row.text === UNREAD_WORDS)) return refuse(gate, 'row_unread')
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
 * draw a second one, a blank row apart). Claude Code 2.1.352 draws it with ▔, 2.1.354 with ─ (both recorded).
 * On a console ▔ is a blank row, and ─ is itself: its width is not known there, so it must be as long as the
 * longest row (`widest`). Above the rule any transcript (the message that brought the screen up, replies, a
 * banner), with no foreign row in it. A message box is drawn with ─ too: one standing above the heading, whose
 * bottom rule could pass for the menu's, is no known screen.
 */
function knownContext(rows, copy, width, console, widest) {
  const above = rows.slice()
  let rule = null
  if (!console) {
    if (width === null || !above.length) return false
    rule = above.pop()
    if (rule !== '▔'.repeat(width) && rule !== '─'.repeat(width)) return false
  } else if (/^─{20,}$/.test(above.at(-1) ?? '')) {
    rule = above.pop()
    if (rule.length < widest) return false
  } else if (above.length && above.at(-1) !== '') return false
  if (rule !== null && copy && above.at(-1) === '' && above.at(-2) === rule) above.splice(-2)
  if (rule?.startsWith('─') && above.some((row) => topsBox(row, rule))) return false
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
    return lines.slice(0, Math.max(0, headingAt(lines, gate))).filter((row) => row && !/^(?:▔+|─+)$/.test(row)).join('\n')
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
  if (h < 0 || !knownContext(lines.slice(0, h), copy, width, console, Math.max(...lines.map((row) => [...row].length)))) return false
  const body = lines.slice(h + 1)
  // The footer, last, two blank rows above it.
  const footer = /^  enter to confirm ([·?→>�]|->|) esc to (exit|cancel)$/.exec(body.at(-1) ?? '')
  if (!footer || body.at(-2) !== '' || body.at(-3) !== '') return false
  const rows = body.slice(0, -3)
  let k = 0
  if (lines[h] !== (copy ? '  ' + COPY_HEAD + login + '?' : lines[h]) || rows[k++] !== '') return false
  let from = null
  // A session resumed where its old login was never known (recorded on 2.1.353 and 2.1.354): Claude Code names
  // no login it started as, and leaves out the option that names both.
  let unnamed = false
  if (copy) {
    const n = rows[k] === undefined ? 0 : wrapped(rows, k, rows[k].startsWith('  ') && rows[k][2] !== ' ' ? rows[k].slice(2) : '\0', COPY_WORDS, '  ')
    if (!n) return false
    k += n
  } else {
    const started = rows[k++] ?? ''
    from = /^  Started as {4}(\S+)$/.exec(started)?.[1]
    unnamed = started === '  Started as    another account'
    if ((!unnamed && !ADDRESS_RE.test(from ?? '')) || rows[k++] !== '  Logged in as  ' + login) return false
  }
  if (rows[k++] !== '') return false
  const options = rows.slice(k)
  const gt = options.some((row) => /^  > /.test(row))
  if ((!gt && footer[1] !== '·') || (!copy && footer[2] !== 'exit')) return false
  const arrow = footer[1] === '·' ? '→' : footer[1]
  const labels = copy ? ['Continue', 'Go Back'] : ['Exit Claude Code', 'Change login', `Copy to ${login} and continue`, ...(unnamed ? [] : [`Continue, and don't ask again for ${from} ${arrow} ${login}`])]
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

const ACCOUNT_HEAD_ROW_RE = /^[\s│]*(?:This session belongs to another account|Started as another account|Copy this session to \S+?)[.?]?[\s│]*$/

/**
 * Does this screen show the account question, or the confirmation after it, whole or still being drawn? For whoever would end or
 * restart the session under it. Its heading on a row of its own: a reply that quotes it has its mark before it, and under a live
 * message box it is history.
 */
export function accountQuestionOn(text) {
  if (typeof text !== 'string' || sessionUp(text)) return false
  return accountMenu(paneOf(text).text).why !== 'hoai_line' && text.split(/\r?\n/).some((row) => ACCOUNT_HEAD_ROW_RE.test(row))
}

/** The row its heading stands on, from 0, of a question or confirmation that can be answered; -1: none. */
export function accountHeadRow(text) {
  return accountScreenInfo(text) === null ? -1 : text.split(/\r?\n/).findLastIndex((row) => ACCOUNT_HEAD_ROW_RE.test(row))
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
  const rows = text.split(/\r?\n/)
  const box = boxEnd(rows)
  const foot = rows.findLastIndex(isBypassFooter)
  return box < 0 && foot < 0 ? null : { rows, box, end: Math.max(box, foot) }
}

/** The row a message box ends on (rule, prompt, any draft, rule), the last one on the screen; -1: none. */
function boxEnd(lines) {
  const rows = lines.map((row) => row.trim())
  for (let i = rows.length - 1; i >= 0; i--) {
    if (!/^─{10,}$/.test(rows[i])) continue
    let j = i - 1
    while (j >= 0 && !/^─{10,}$/.test(rows[j]) && !topsBox(rows[j], rows[i])) j--
    if (j >= 0 && topsBox(rows[j], rows[i]) && /^[❯>](?: |$)/.test(rows[j + 1])) return i
  }
  return -1
}

/** One whole rule: over a menu, or the top and bottom line of the message box. */
const RULE_RE = /^(?:─{8,}|━{8,})$/
/** The top line of the box with the chat's title in it (2.1.354, recorded after a copy: `───── Reply with the word ok. (Branch) ─`). */
export const TITLED_RULE_RE = /^─+ (\S(?:.*\S)?) ─+$/
/** A character that may take two cells, or none: a title with one has another number of characters than cells. */
const NOT_ONE_CELL_RE = /[\u0300-\u036f\u1100-\u115f\u200d\u2300-\u23ff\u2600-\u27bf\u2b00-\u2bff\u2e80-\uffff]|[\u{10000}-\u{10ffff}]/u

/** Whether `top` is the top line of a message box whose bottom line is `bottom`: the same rule, or that rule with a title in it, as wide. */
export function topsBox(top, bottom) {
  if (!RULE_RE.test(bottom)) return false
  if (top === bottom) return true
  const title = bottom.startsWith('─') ? TITLED_RULE_RE.exec(top)?.[1] : undefined
  if (title === undefined) return false
  const cells = [...top].length
  const width = [...bottom].length
  return cells === width || (cells < width && NOT_ONE_CELL_RE.test(title))
}

/** The effort marker of 2.1.354 (`◐ medium · /effort`), last on the footer's row, or on a row of its own where that has no room. */
const EFFORT_RE = /(?:^| )[^\s\p{L}\p{N}\u276f>] [a-z]{3,12} · \/effort$/u
/** The footers of a mode, without the mark before it, built from the parts recorded: its hint, a turn that runs, and
 * the agents, always in that order. Not every combination of them was recorded. */
const CYCLE = ['', ' (shift+tab to cycle)']
const AGENTS = ['', ' · ← for agents']
const footersOf = (mode) => CYCLE.flatMap((cycle) => ['', ' · esc to interrupt'].flatMap((turn) => AGENTS.map((agents) => mode + cycle + turn + agents)))
const BYPASS_FOOTERS = footersOf('bypass permissions on')
const EDITS_FOOTERS = footersOf('accept edits on')
const MANUAL_FOOTERS = ['manual mode on', ...[' · ? for shortcuts', ' · esc to interrupt'].flatMap((hint) => AGENTS.map((agents) => `manual mode on${hint}${agents}`))]

/** Whether `words` is one of these footers, or one a narrow window cut after its mode ("... · ← for a…", recorded at 60 columns). */
function isFooterOf(footers, words) {
  if (footers.includes(words)) return true
  const cut = words.endsWith('…') ? words.slice(0, -1) : ''
  return cut.length >= footers[0].length && footers.some((footer) => footer.length > cut.length && footer.startsWith(cut))
}

/** A footer row without its effort marker: '' for a blank row, and for one that holds the marker alone. */
const withoutEffort = (row) => row.trim().replace(EFFORT_RE, '').trim()
const isEffortRow = (row) => !!row.trim() && !withoutEffort(row)
const isBypassFooter = (row) => isFooterOf(BYPASS_FOOTERS, withoutEffort(row).replace(/^[⏵▶ ]+/, ''))

/** A row Claude Code draws under its message box: a mode, its hints, the effort marker, or nothing. */
export function isComposerFooter(row) {
  const text = withoutEffort(row)
  if (!text || text === '? for shortcuts' || text === 'paste again to expand') return true
  if (text.startsWith('⏸ ')) return isFooterOf(MANUAL_FOOTERS, text.slice(2))
  return isBypassFooter(text) || isFooterOf(EDITS_FOOTERS, text.replace(/^[⏵▶ ]+/, ''))
}

/** Is a chat up, with no question under it? Its message box with nothing under it that looks like one (questionRow), or the
 * live footer with nothing but footers under it. */
export function sessionUp(text) {
  const live = typeof text === 'string' && liveBoundary(paneOf(text).text)
  if (!live) return false
  return live.rows.slice(live.end + 1).every(isComposerFooter) || (live.box >= 0 && noQuestionUnder(live.rows.slice(live.box + 1)))
}

/**
 * The draft in the message box at the BOTTOM of the pane, or null when the pane does not end in one. The
 * box: its top rule (which may carry the chat's title), the prompt, its bottom rule (the same rule), then any
 * rows but one that looks like a question (questionRow). Above it any
 * transcript, with no foreign row anywhere (foreignRow). The bottom rule may carry hoai's own launch line of a
 * live start over its first cells, as long as the top rule, cell for cell. Recovery only (after Continue: is
 * the session up?): a draft on several rows, and a console's live footer under transcript alone.
 */
export function plainComposer(pane, recovery = false) {
  return composerOf(pane, recovery)?.draft ?? null
}

/** hoai's launch line of a live start, printed over the bottom rule (plugins before round 4 did; 2.1.319, recorded). */
const LAUNCH_RULE_RE = /^\[hoai\] launch: outcome=live [^─━]+?(─+|━+)$/
/** Whether this row can be the last one of a message box. */
const closesBox = (row) => RULE_RE.test(row) || LAUNCH_RULE_RE.test(row) || /^╰─{4,}╯$/.test(row)

/**
 * The pane without the unknown rows under its message box: a status line is drawn again at any time, also between two reads
 * of one screen. The pane as it is when it does not end in such a box. Colours may stand in it.
 */
export function withoutLooseRows(pane) {
  const rows = pane.split('\n')
  const plain = rows.map((row) => row.replace(/\x1b\[[0-9;:]*m/g, '').trimEnd())
  if (composerOf(plain.join('\n'), true) === null) return pane
  const end = plain.findLastIndex(closesBox)
  return end < 0 ? pane : rows.filter((_, i) => i <= end || isComposerFooter(plain[i])).join('\n')
}

/** The same, with the rows of the box and its known footer (`box`), from its top rule on: what stands above may change while
 * a turn runs, and an unknown row under it at any time. */
export function composerOf(pane, recovery = false) {
  const { text } = paneOf(pane)
  const rows = text.split(/\r?\n/).map((row) => row.trimEnd())
  while (rows[0] === '') rows.shift()
  while (rows.at(-1) === '') rows.pop()
  // A console that shows no box: the live footer last, only transcript above it.
  const foot = rows.length > 1 && isEffortRow(rows.at(-1)) ? rows.length - 2 : rows.length - 1
  if (recovery && foot >= 0 && isBypassFooter(rows[foot]) &&
      !foreignRows(rows.slice(0, foot)) && !rows.slice(0, foot).some((row) => RULE_RE.test(row.trim()) || TITLED_RULE_RE.test(row))) return { draft: '', box: rows.slice(foot).join('\n') }
  // What stands under the box, from the bottom.
  const end = rows.findLastIndex(closesBox) + 1
  if (!noQuestionUnder(rows.slice(end))) return null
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
    if (!prompt || top < 0) return null
    draft = prompt[1] ?? ''
    if (p < end - 2) {
      if (!draft) return null
      draft += '\n' + rows.slice(p + 1, end - 1).map((row) => row.slice(2)).join('\n')
    }
    // The launch line's rule part: one glyph only, the top rule's (round 6: a last cell of another rule is no rule).
    const clobbered = LAUNCH_RULE_RE.exec(bottom)
    if (!topsBox(rows[top], bottom) && !(clobbered && RULE_RE.test(rows[top]) && clobbered[1][0] === rows[top][0] && [...bottom].length === [...rows[top]].length)) return null
  }
  if (foreignRows(rows.slice(0, top))) return null
  return { draft, box: rows.slice(top).filter((row, i) => top + i < end || isComposerFooter(row)).join('\n') }
}

export function recoveredChat(text) {
  return typeof text === 'string' && plainComposer(text, true) !== null
}
