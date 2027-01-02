/**
 * Claude Code's account screens for the tests, as a console or a tmux pane shows them: plain rows.
 *
 * `recordedLooks` turns the recording's own bytes (test/fixtures/gate-paints.json, 2.1.352) into the rows
 * they leave on a screen, and `accountScreen` and `confirmScreen` move the marker over those same rows,
 * with a sent message and the rule above the heading, as a running agent showed them. Every login is
 * made up. `pretendClaude` is a pretend session showing them: it takes keys, and can repaint late.
 */
import { readFileSync } from 'node:fs'

export const LOGIN_A = 'owner-a@example.com'
export const LOGIN_B = 'owner-b@example.com'
export const LOGIN_C = 'owner-c@example.com'

type Paint = { screen: string; down?: string[]; up?: string[] }
const recorded = (JSON.parse(readFileSync(new URL('../fixtures/gate-paints.json', import.meta.url), 'utf8')) as { paints: Record<string, Paint> }).paints

/**
 * The rows a terminal of `width` by `height` shows after these bytes, each without its blank end (as
 * `tmux capture-pane -p` gives them): the moves and erases the recordings use. A row that fills up wraps.
 */
export function shown(bytes: string, width = 120, height = 29): string {
  const rows = Array.from({ length: height }, () => Array<string>(width).fill(' '))
  let row = 0
  let col = 0
  const scroll = () => {
    while (row >= height) {
      rows.shift()
      rows.push(Array<string>(width).fill(' '))
      row--
    }
  }
  for (const token of bytes.match(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b[=>78]|[\r\n\x0f\x07\x08]|[^\x1b\r\n\x0f\x07\x08]+/g) ?? []) {
    const move = /^\x1b\[([0-9;]*)([A-Za-z])$/.exec(token)
    const n = Number(move?.[1]?.split(';')[0] || '1')
    const m = Number(move?.[1]?.split(';')[0] || '0')
    if (move?.[2] === 'H') [row, col] = [n - 1, Number(move[1]!.split(';')[1] || '1') - 1]
    else if (move?.[2] === 'G') col = n - 1
    else if (move?.[2] === 'A') row = Math.max(0, row - n)
    else if (move?.[2] === 'B') row = Math.min(height - 1, row + n)
    else if (move?.[2] === 'C') col = Math.min(width - 1, col + n)
    else if (move?.[2] === 'D') col = Math.max(0, col - n)
    else if (move?.[2] === 'K') m === 2 ? rows[row]!.fill(' ') : m === 1 ? rows[row]!.fill(' ', 0, col + 1) : rows[row]!.fill(' ', col)
    else if (move?.[2] === 'J') {
      if (m === 0) { rows[row]!.fill(' ', col); for (let r = row + 1; r < height; r++) rows[r]!.fill(' ') }
      else if (m >= 2) for (const cells of rows) cells.fill(' ')
    } else if (token === '\r') col = 0
    else if (token === '\n') { row += 1; scroll() }
    else if (token === '\x08') col = Math.max(0, col - 1)
    else if (token[0]! >= ' ') for (const cell of token) {
      if (col >= width) { col = 0; row += 1; scroll() }
      rows[row]![col++] = cell
    }
  }
  return rows.map((cells) => cells.join('').trimEnd()).join('\n')
}

/**
 * What a tmux read of an agent's pane ends with (lib/account-keys.mjs tmuxAccountCaptureArgs): the pane's
 * width, which the capture itself leaves out. The recording was made 120 columns wide.
 */
export const WIDTH = 120
export const widthRow = (width = WIDTH) => `hoai-pane-width:${width}`

/**
 * The recorded session, look by look, as a pane shows it: the account screen as it opens, after each of
 * the two Downs, the confirm screen painted over it, and that one after its Up, each read with its width.
 */
export const RECORDED_LOGIN = 'owner-b-long@example.com'
export function recordedLooks(): string[] {
  const account = recorded['account-2.1.352']!
  const confirm = recorded['copy-confirm-2.1.352']!
  const parts = [account.screen, ...account.down!, confirm.screen, ...confirm.up!]
  return parts.map((_, i) => shown(parts.slice(0, i + 1).join('')) + '\n' + widthRow())
}

type Start = { size: [number, number]; parts: { t: number; text: string }[][] }
const startsOf = (file: string) => (JSON.parse(readFileSync(new URL(`../fixtures/${file}`, import.meta.url), 'utf8')) as { starts: Record<string, Start> }).starts

/**
 * Every pane of a recorded start as a plain capture reads it, one per piece Claude Code wrote (`<part>/<piece>`):
 * test/fixtures/helper-check-questions.json (2.1.354, with a turn that runs, the account question and what stands
 * after Copy and Continue) and test/fixtures/gate-starts.json (2.1.352 to 2.1.355, in windows of 50 to 200 columns).
 */
export function recordedStart(name: string, file = 'helper-check-questions.json'): Record<string, string> {
  const { size, parts } = startsOf(file)[name]!
  const panes: Record<string, string> = {}
  let bytes = ''
  for (const [i, part] of parts.entries()) {
    for (const [j, piece] of part.entries()) {
      bytes += piece.text
      panes[`${i}/${j}`] = shown(bytes, ...size)
    }
  }
  return panes
}

/** The recorded 2.1.354 panes with a session up, by what stands under the message box (rvplug533, finding 1). */
export const LIVE_354: Record<string, { pane: string; width: number }> = {
  'idle, the plain footer': { pane: recordedStart('channels')['1/9']!, width: 120 },
  'idle, the footer with agents': { pane: recordedStart('channels')['1/8']!, width: 120 },
  'soon after the start, the effort on the footer row': { pane: recordedStart('channels')['1/4']!, width: 120 },
  'soon after the start, the whole footer and the effort': { pane: recordedStart('channels')['1/7']!, width: 120 },
  'a turn that begins': { pane: recordedStart('limit')['0/3']!, width: 100 },
  'in a turn': { pane: recordedStart('limit')['0/9']!, width: 100 },
  'in a turn, later': { pane: recordedStart('limit')['0/10']!, width: 100 },
  'after Copy and Continue, the title in the top line': { pane: recordedStart('account')['6/1']!, width: 120 },
}

/** The login the recorded 2.1.354 account question names. It does not name the one before: "another account". */
export const LOGIN_354 = 'second@example.com'
/** That question look by look, each read with its width: as it opens, after two Downs, the confirm screen, after its Up. */
export function looks354(): string[] {
  const panes = recordedStart('account')
  return ['1/4', '2/0', '3/0', '4/0', '5/0'].map((at) => `${panes[at]!}\n${widthRow()}`)
}

type ScreenOpts = { at?: number; marker?: string; options?: string[]; numbered?: boolean; footer?: string | null; above?: string[]; below?: string[] }

/**
 * What a running agent's screen shows above the heading: the message that brought it up, with its own
 * marker, and the menu's rule, as wide as the pane (round 4 drew it 60 cells, which no real pane of 120 does).
 */
export const ABOVE = ['✻ Worked for 40m 6s · done 2:24 PM', '', '❯ Next step, yours: read the report and', '  send me the two numbers', '▔'.repeat(WIDTH)]

function menu(head: string[], options: string[], opts: ScreenOpts): string {
  const { at = 0, marker = '❯', numbered = false, footer = 'enter to confirm · esc to exit', below = [] } = opts
  // A console that shows the marker as ">" shows it so on the message above, too.
  const above = opts.above ?? ABOVE.map((row) => row.replace('❯', marker))
  const rows = options.map((option, i) => `  ${i === at ? marker : ' '} ${numbered ? `${i + 1}. ` : ''}${option}`)
  return [...above, ...head.map((row) => (row ? `  ${row}` : '')), '', ...rows, ...(footer === null ? [] : ['', '', `  ${footer}`]), ...below, widthRow()].join('\n')
}

/**
 * What a running agent's Windows console shows: the marker is a plain ">" (seen on one), on the chat
 * and on the message box above the menu as well. What becomes of the arrow in the last row and of the
 * dot in the footer was not seen there, so `glyph` stands for both. A console read carries no width row.
 */
export function windowsScreen(text: string, glyph = '?'): string {
  return text.replace(/\n?hoai-pane-width:\d+\s*$/, '').replace(/❯/g, '>').replace(/[→·]/g, glyph).replace(/▔/g, ' ').replace(/^/, '> an older message\n\n> \n')
}

export const accountOptions = (copyTo = LOGIN_B, from = LOGIN_A) => ['Exit Claude Code', 'Change login', `Copy to ${copyTo} and continue`, `Continue, and don't ask again for ${from} → ${copyTo}`]

/** The account screen with the marker on option `at` (0: Exit Claude Code, as it opens). */
export function accountScreen(opts: ScreenOpts & { now?: string; from?: string; copyTo?: string; head?: string } = {}): string {
  const { now = LOGIN_B, from = LOGIN_A, copyTo = now, head = 'This session belongs to another account' } = opts
  return menu([head, '', `Started as    ${from}`, `Logged in as  ${now}`], opts.options ?? accountOptions(copyTo, from), opts)
}

/** The screen after Copy with the marker on option `at` (1: Go Back, as it opens). */
export function confirmScreen(opts: ScreenOpts & { to?: string; mark?: string } = {}): string {
  const { to = LOGIN_B, at = 1, mark = '?' } = opts
  return menu(
    [`Copy this session to ${to}${mark}`, '', 'Continuing this conversation in a new account shares its history, including the files that Claude read, with that', 'account.'],
    opts.options ?? ['Continue', 'Go Back'],
    { ...opts, at },
  )
}

/**
 * What agents and their tools really print above a screen, as Claude Code shows it: a reply row (●), its
 * wrapped rows, a tool's result (⎿), the owner's own message (❯). Each holds words a dialog also uses. The
 * rvacctscreen5 review found all but the control refused a known screen on round 5; these are transcript.
 */
export const ORDINARY_ROWS: Record<string, string[]> = {
  'control: a plain reply': ['❯ fix the build', '', '● Done. The build is green again.'],
  'a reply asks "Do you want to proceed"': ['❯ fix the build', '', '● Two fixes are ready. Do you want to proceed with the first one?'],
  'a reply asks "Do you want to continue"': ['❯ fix the build', '', '● The suite is half done. Do you want to continue now or after lunch?'],
  'a tool prints "Press Enter to continue"': ['● Bash(npx some-cli init)', '  ⎿  Press Enter to continue...'],
  'a tool prints "Not logged in"': ['● Bash(gh pr view 12)', '  ⎿  Not logged in to any hosts. Run gh auth login.'],
  'a tool prints "Logged in as"': ['● Bash(npx vercel whoami)', '  ⎿  Logged in as kc-team'],
  'a wrapped reply row starts "Copy to"': ['● I made the release notes. Next I will run the script that does the', '  Copy to the docs folder and then push the branch.'],
  'a wrapped reply row starts "Continuing this"': ['● Round one is in.', '  Continuing this round, I ran the full suite: 412 passed.'],
  'the owner\'s message "Continue"': ['❯ Continue', '', '● Picking up where I stopped.'],
  'a reply quotes "Go Back"': ['● The dialog has two buttons, Continue and Go Back.'],
}

/**
 * Round 8 (ACCTSCREEN8): no row is let off for standing under a reply any more. Rounds 6 and 7 let a reply's
 * own wrapped row stop where a word of a known row stops, and rvacctscreen7 finding 2 found the reply state
 * running on through a row marked ">" to the unmarked row under it. The relief is gone: these rows, under a
 * reply, are the first words of a known screen like any other, so nothing is typed and the pane is reported.
 */
export const UNDER_A_REPLY: string[][] = [
  ['● The check passes on every pane. The one that failed was the old', '  This'],
  ['● Done.', '  > Yes', '  Copy this'], ['● Done.', '  > Yes', '  Started as'], ['● Done.', '  > No, exit', '  Do you want to'],
  ['⏺ Done.', '  > Yes', '  Trust this'], ['● Done.', '  > Yes', '  Quick safety'], ['● Done.', '  > Yes', '  Select'],
]

/**
 * Rows of another screen marked ">" (a console's marker, at the first column or indented) right under a reply,
 * with no blank row between (round 7, rvacctscreen6 finding 2). Each reads as the first words of a known row.
 * Only a reply's own wrapped row, unmarked and indented, may stop where a word of a known row stops; a row
 * marked ">" is not one, so these keep every rule, as round 5 held them.
 */
export const GT_UNDER_REPLY: string[][] = [
  ['● Done.', '> Copy this'], ['● Done.', '> This'], ['● Done.', '> Trust this'], ['● Done.', '> Do you want to'],
  ['● Done.', '> Started as'], ['● Done.', '> Select'], ['● Done.', '> Quick safety'], ['● Done.', '  > Copy this'],
]

/**
 * Rows of another screen that stay refused above a known one: a known row partly drawn (cut inside a word,
 * or standing alone after a blank row, or under a message or a tool's result rather than a reply), a
 * dialog's words in a reply's unmarked wrapped row, an address row of the account screens, an unnumbered
 * marker row (round 6, rvacctscreen5 F5 and F6 and the narrowed rule's own lines).
 */
export const PARTIAL_ROWS: string[][] = [
  ['❯ fix the build', '', '  This sess'], ['❯ fix the build', '', '  Copy this se'], ['❯ fix the build', '', '  Trust this fol'],
  ['❯ fix the build', '', '  Logged in'], ['❯ fix the build', '', '  ❯ Yes, proceed'], ['❯ fix the build', '', '  ❯ Copy and continue'],
  ['● Done.', '  This sess'], ['● Done.', '  Logged i'], ['● Done.', '', '  Logged in'], ['● Done.', '', '  This'],
  ['❯ fix the build', '  Logged in'], ['● Bash(gh auth status)', '  ⎿  ok', '  Logged in'],
  ['● Two fixes are ready, and', '  Do you want to proceed?'], ['● Done.', '  Started as    owner-a@example.com'],
  ['● Done.', '  Copy to owner-b@example.com and cont'], ['● Done.', '  ❯ Yes, apply it'],
  // a console shows the marker as ">": indented, it is another dialog's option, not the owner's message
  ['❯ fix the build', '', '  > Continue'], ['● Done.', '  > Go Back'],
  // and at the first column, a dialog being repainted at the top of the pane (round 4)
  ['> Continue'], ['● Done.', '', '> Copy this'],
  ...GT_UNDER_REPLY,
  ...UNDER_A_REPLY,
]

/**
 * The same rows as a Mac draws them (round 7, rvacctscreen6 finding 3): Claude Code on macOS marks a reply ⏺
 * (U+23FA; the plugin's own recorded panes under docs/reports/ do), Linux and Windows ● (U+25CF).
 */
const onMac = (rows: string[]) => rows.map((row) => row.replace('●', '⏺'))
export const MAC_ORDINARY_ROWS: Record<string, string[]> = Object.fromEntries(Object.entries(ORDINARY_ROWS).map(([what, rows]) => [what, onMac(rows)]))
export const MAC_PARTIAL_ROWS: string[][] = PARTIAL_ROWS.filter((rows) => rows.some((row) => row.includes('●'))).map(onMac)

/** An ordinary chat: the message box's own marker is the last thing on it. */
export const CHAT = ['  ● Done. The report is in the folder.', '', '────────────────────', '❯ ', '────────────────────', '  ? for shortcuts'].join('\n')

/**
 * What can stand under the message box of a live chat and is in no recording: a status line of the owner's own, a background
 * shell, plan mode, auto mode, usage words. HAND BUILT: the words are Claude Code's or a status line's, the layout is not recorded.
 */
const BYPASS = '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
const EDITS = '  ⏵⏵ accept edits on (shift+tab to cycle)'
const PLAN = '  ⏸ plan mode on (shift+tab to cycle)'
/** Every mode row Claude Code draws under the box: the row that says a status line may stand above it. */
export const MODE_ROWS = [BYPASS, EDITS, PLAN, '  ⏸ manual mode on', '  ⏵⏵ auto mode on (shift+tab to cycle)']
/** Status lines with a sign that questions have too. Above a mode row they are a status line, and anywhere else a possible question. */
export const SIGNED_STATUS_LINES: Record<string, string[]> = {
  'arrows between the parts': ['  ava ❯ main ❯ 42%'],
  'an arrow first': ['  ❯ ~/agents/ava  main'],
  'an arrow alone on the second row': ['  ~/agents/ava  main', '  ❯'],
  'a bar of thick lines': ['  ━━━━━━━━━━━━────── 42%'],
  'a bar of thin lines': ['  5h ──────────── 31%'],
  'git\'s sign for new files': ['  Ava main ?'],
  'a number and a dot first': ['  3. main  42%'],
  'the very first column': ['ava@host ~/agents/ava main'],
  'an arrow in the first column': ['❯ ~/agents/ava'],
  'three rows with a sign each': ['➜  ava git:(main)', '━━━━━━━━────────  42%', '  Opus main* ?'],
}
export const UNDER_BOX: Record<string, string[]> = {
  ...Object.fromEntries(Object.entries(SIGNED_STATUS_LINES).flatMap(([what, rows]) => MODE_ROWS.map((mode) => [`${what}, over${mode.slice(4).replace(/ \(.*/, '')}`, [...rows, mode]]))),
  'a status line alone': ['  opus-5 | main | 42% context | $1.20'],
  'a status line over the mode': ['  ~/agents/ava  main*  42%', BYPASS],
  'a status line of three rows': ['  ava@host ~/agents/ava', '  ▓▓▓░░ 42% · 5h 31% · 7d 92%', '  14:02:11', BYPASS],
  'one shell': [`${BYPASS} · 1 shell`],
  'two shells and the tasks hint': [`${BYPASS} · 2 shells · ctrl+t to hide tasks`],
  'plan mode': ['  ⏸ plan mode on (shift+tab to cycle)'],
  'plan mode in a turn, with the effort marker': ['  ⏸ plan mode on (shift+tab to cycle) · esc to interrupt', `${' '.repeat(80)}◐ medium · /effort`],
  'auto mode': ['  ⏵⏵ auto mode on (shift+tab to cycle)'],
  'usage words at the right': [BYPASS, `${' '.repeat(62)}You've used 92% of your weekly limit`],
  'usage words beside the mode': [`${BYPASS}${' '.repeat(20)}You've used 92% of your weekly limit`],
  'two modes, as no window was recorded': [BYPASS, '  ⏸ manual mode on', '  ? for shortcuts'],
  'an agent that runs': [BYPASS, '  ● main', '  ○ reviewer  Reads the change · 12s'],
  // this one is recorded (test/fixtures/limit-screens-2.1.357.json, five-auto)
  'a limit that ends by itself': ['  ⚠ Usage limit reached · limit resets 11:10am', '    Continuing automatically at 11:10am · esc to cancel', `${BYPASS} · ← for agents`],
  'no login any more': [`${BYPASS}${' '.repeat(20)}Not logged in · Run /login`],
}

/** Rows that look like a question, under the same box: with one of them it is no proof of a chat. */
export const QUESTION_UNDER_BOX: string[][] = [
  ['  This session belongs to another account'], ['  This sess'], ['This session belongs to', 'another account'], ['  Started as    owner-a@example.com'],
  ['  Logged in as  owner-b@example.com'], ['  Copy this session to owner-b@example.com?'], ['  Exit Claude Code'], ['    Change login'], ['    Copy to owner-b@example.com and cont'],
  ['  ❯ Exit Claude Code'], ['  ❯ Yes, apply it'], ['  > Yes, apply it'], ['> Continue'], ['❯ '], ['  1. Yes'], ['  2) No, exit'], ['  │ ❯ 1. Yes │'], ['  ● 1. Yes'],
  ['  enter to confirm · esc to exit'], ['  Enter to select · ↑/↓ to navigate · Esc to cancel'], [`${BYPASS} · enter to confirm`], [`${BYPASS} · y to approve`], ['  Apply it (y/n)'], ['  Press enter when you are done'],
  ['  Do you want to proceed?'], ['  Trust this folder?'], ['  What do you want to do?'], ['  Switch model?'], ['  Change effort level?'], ['  Resume this conversation?'], ['  Select login method:'], ['  Paste code here if prompted'],
  ['▔'.repeat(40)], ['─'.repeat(40)], ['  ╭──────────╮'], ['  │ Permission │'], ['\x1b[2J'], ['\ufffd'],
  // what starts at the very first column is not Claude Code's: a wrapped heading, a shell's prompt, hoai's own line
  ['unrecognized'], ['中'], ['ion belongs to another account'], ['ava@host ~ %'], ['➜  ava'], ['[hoai] claude ended (exit 0)'],
]

/** Every single row above, and each with one sign of a question put into it or taken off: what the three readers of this rule are compared on. */
export function underBoxRows(): string[] {
  const rows = [...Object.values(UNDER_BOX), ...QUESTION_UNDER_BOX, ...Object.values(ORDINARY_ROWS), ...PARTIAL_ROWS].flat().filter((row) => row.trim() && !/[\x00-\x1f\ufffd]/.test(row))
  return [...new Set(rows.flatMap((row) => [
    row, row.trim(), `  ${row}`, `${row}?`, `${row} · enter to confirm`, `  ● ${row.trim()}`, `  1. ${row.trim()}`, row.slice(0, Math.ceil(row.length / 2)), row.replace(/[❯>?│─]/g, ''),
  ]))].filter((row) => row.trim())
}

/** A recorded chat (2.1.354), with these rows under its message box in place of its own. */
export function chatUnder(under: string[], above: string[] = []): string {
  const rows = LIVE_354['idle, the plain footer']!.pane.replace(/\s+$/, '').split('\n')
  const mode = rows.findIndex((row) => row.includes('bypass permissions on'))
  return [...above, ...rows.slice(0, mode), ...under].join('\n')
}

/** Printed words that look like the account question, in a reply or a tool's result: words in a chat, whatever stands under the box. */
export function questionLookalikes(): string[][] {
  const bare = (look: string) => look.split('\n').filter((row) => row.trim() && !/^hoai-pane-width:/.test(row))
  const looks = [accountScreen({ above: [] }), accountScreen({ above: [], at: 2 }), confirmScreen({ above: [] }), looks354().map((look) => look.slice(look.indexOf('  This session belongs')))[0]!]
  const marks: Array<[string, string]> = [['● ', '  '], ['⏺ ', '  '], ['  ⎿  ', '     '], ['❯ ', '  '], ['', '']]
  return looks.flatMap((look) => marks.map(([first, rest]) => bare(look).map((row, i) => (i === 0 ? first : rest) + row)))
}

export type Key = 'up' | 'down' | 'enter'
type Pretend = {
  /** ms between a key arriving and the screen showing it. Infinity: it never shows. */
  lateMs?: number
  /** The key that never shows (1 is the first key), the others `lateMs` late. */
  deafTo?: number
  account?: Parameters<typeof accountScreen>[0]
  confirm?: Parameters<typeof confirmScreen>[0]
  /** What Enter on the wanted row of each screen leads to. */
  afterCopy?: 'confirm' | 'chat' | string
  /** What Continue on the confirm screen leads to: the live chat, or a screen with no session on it. */
  afterContinue?: 'chat' | string
  start?: 'account' | 'confirm' | 'chat'
  /** Show every paint as a Windows console does. */
  windows?: boolean
}

/**
 * A pretend Claude Code on a pretend clock. Every key is taken the moment it arrives, in order, as a
 * real terminal does; only the PAINT is late. So a second arrow sent before the first one shows moves
 * the real selection two rows, which is how an Enter could land on the row under Copy. `picked` is what
 * each Enter really chose.
 */
export function pretendClaude(clock: { now: () => number }, opts: Pretend = {}) {
  const { lateMs = 0, deafTo = 0, afterCopy = 'confirm', afterContinue = 'chat' } = opts
  const account = { ...opts.account }
  const confirm = { ...opts.confirm }
  const optionsOf = { account: account.options ?? accountOptions(account.copyTo ?? account.now ?? LOGIN_B, account.from ?? LOGIN_A), confirm: confirm.options ?? ['Continue', 'Go Back'] }
  let state: { screen: string; at: number } = { screen: opts.start ?? 'account', at: opts.start === 'confirm' ? (confirm.at ?? 1) : (account.at ?? 0) }
  const paints: Array<{ fromMs: number; text: string }> = []
  const paint = () => (opts.windows ? windowsScreen(drawn()) : drawn())
  const drawn = () => (state.screen === 'account' ? accountScreen({ ...account, at: state.at }) : state.screen === 'confirm' ? confirmScreen({ ...confirm, at: state.at }) : state.screen === 'chat' ? CHAT : state.screen)
  paints.push({ fromMs: Number.NEGATIVE_INFINITY, text: paint() })
  const keys: Key[] = []
  const keyTimes: number[] = []
  const picked: string[] = []
  return {
    keys,
    keyTimes,
    picked,
    /** The screen as painted now. */
    screen: () => paints.filter((p) => p.fromMs <= clock.now()).at(-1)!.text,
    key(key: Key) {
      keys.push(key)
      keyTimes.push(clock.now())
      const options = state.screen === 'account' || state.screen === 'confirm' ? optionsOf[state.screen] : []
      if (key === 'enter') {
        picked.push(options[state.at] ?? '(nothing)')
        const pickedCopy = state.screen === 'account' && /^Copy to /.test(options[state.at] ?? '')
        const pickedContinue = state.screen === 'confirm' && options[state.at] === 'Continue'
        state = pickedCopy && afterCopy === 'confirm' ? { screen: 'confirm', at: confirm.at ?? 1 } : pickedCopy ? { screen: afterCopy, at: 0 } : pickedContinue ? { screen: afterContinue, at: 0 } : { screen: 'chat', at: 0 }
      } else if (options.length) state = { ...state, at: Math.min(options.length - 1, Math.max(0, state.at + (key === 'down' ? 1 : -1))) }
      const late = keys.length === deafTo ? Number.POSITIVE_INFINITY : lateMs
      if (Number.isFinite(late)) paints.push({ fromMs: clock.now() + late, text: paint() })
    },
  }
}

/** A clock the tests move themselves: a sleep only adds to it. */
export function pretendClock(start = 1_000_000) {
  let nowMs = start
  return {
    now: () => nowMs,
    sleep: async (ms: number) => {
      nowMs += ms
    },
  }
}
