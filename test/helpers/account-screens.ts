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

/** The rows a terminal of 120 by 29 shows after these bytes: the moves and erases the recording uses. */
function shown(bytes: string): string {
  const rows = Array.from({ length: 29 }, () => Array<string>(120).fill(' '))
  let row = 0
  let col = 0
  for (const token of bytes.match(/\x1b\[[0-9;?<>]*[@-~]|\x1b\([A-Z]|[\r\n\x0f]|[^\x1b\r\n\x0f]+/g) ?? []) {
    const move = /^\x1b\[([0-9;]*)([A-Z])$/.exec(token)
    const n = Number(move?.[1]?.split(';')[0] || '1')
    if (move?.[2] === 'H') [row, col] = [n - 1, Number(move[1]!.split(';')[1] || '1') - 1]
    else if (move?.[2] === 'G') col = n - 1
    else if (move?.[2] === 'A') row -= n
    else if (move?.[2] === 'B') row += n
    else if (move?.[2] === 'C') col += n
    else if (move?.[2] === 'K') rows[row]!.fill(' ', col)
    else if (token === '\r') col = 0
    else if (token === '\n') row += 1
    else if (token[0]! >= ' ') for (const cell of token) rows[row]![col++] = cell
  }
  return rows.map((cells) => cells.join('').trimEnd()).join('\n')
}

/**
 * The recorded session, look by look, as a pane or a console shows it: the account screen as it opens,
 * after each of the two Downs, the confirm screen painted over it, and that one after its Up.
 */
export const RECORDED_LOGIN = 'owner-b-long@example.com'
export function recordedLooks(): string[] {
  const account = recorded['account-2.1.352']!
  const confirm = recorded['copy-confirm-2.1.352']!
  const parts = [account.screen, ...account.down!, confirm.screen, ...confirm.up!]
  return parts.map((_, i) => shown(parts.slice(0, i + 1).join('')))
}

type ScreenOpts = { at?: number; marker?: string; options?: string[]; numbered?: boolean; footer?: string | null; above?: string[]; below?: string[] }

/** What a running agent's screen shows above the heading: the message that brought it up, with its own marker. */
export const ABOVE = ['✻ Worked for 40m 6s · done 2:24 PM', '', '❯ Next step, yours: read the report and', '  send me the two numbers', '▔'.repeat(60)]

function menu(head: string[], options: string[], opts: ScreenOpts): string {
  const { at = 0, marker = '❯', numbered = false, footer = 'enter to confirm · esc to exit', below = [] } = opts
  // A console that shows the marker as ">" shows it so on the message above, too.
  const above = opts.above ?? ABOVE.map((row) => row.replace('❯', marker))
  const rows = options.map((option, i) => `  ${i === at ? marker : ' '} ${numbered ? `${i + 1}. ` : ''}${option}`)
  return [...above, ...head.map((row) => (row ? `  ${row}` : '')), '', ...rows, ...(footer === null ? [] : ['', '', `  ${footer}`]), ...below].join('\n')
}

/**
 * What a running agent's Windows console shows: the marker is a plain ">" (seen on one), on the chat
 * and on the message box above the menu as well. What becomes of the arrow in the last row and of the
 * dot in the footer was not seen there, so `glyph` stands for both.
 */
export function windowsScreen(text: string, glyph = '?'): string {
  return text.replace(/❯/g, '>').replace(/[→·]/g, glyph).replace(/▔/g, ' ').replace(/^/, '> an older message\n\n> \n')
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

/** An ordinary chat: the message box's own marker is the last thing on it. */
export const CHAT = ['  ● Done. The report is in the folder.', '', '────────────────────', '❯ ', '────────────────────', '  ? for shortcuts'].join('\n')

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
