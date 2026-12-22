/**
 * What the gate block's old chat rule (lib/gate-block.tcl, THE OLD CHAT RULE) must tell apart, as whole starts: each is a
 * recorded start of Claude Code (test/fixtures/old-chat-questions.json) with one edit, or a question of another kind
 * drawn the way Claude Code draws its own (a line, the heading, the options, the footer, each word placed by a cursor
 * move) under the end of an old chat.
 *
 * They come from a review of the first rule for "Resume this conversation?". It read the first "Resume" or "Start" anywhere
 * under the marker, sent a digit, and ran from the first "Resume this conversation" in the old chat to the next footer of
 * ANY screen, so it pressed Enter on an MCP approval and on a permission prompt; and after the dev channels warning it
 * opened every other rule too. The rule before it, for "Resuming", had the same reach: its two words in the old chat were
 * enough for an Enter on whatever stood below. The same frames are walked on the check's replayed terminal and under a
 * real expect (test/gate-block.test.ts).
 */
import { readFileSync } from 'node:fs'

type Piece = { t: number; text: string }
export type Start = { size: number[]; keys: string[]; parts: Piece[][] }
type Recorded = Start & { asksAt: number }
/** One start and what the block must do with it: the key at its last question (null: none), and how it ends. */
export type Frame = { name: string; start: Start; key: 'enter' | null; outcome: string; answered: string[] }

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8')).starts
export const textOf = (part: Piece[]) => part.map((piece) => piece.text).join('')

const LINE = '\u2500'.repeat(120)
/** One row the way Claude Code writes it: every word placed by a cursor move, from column `col` on. */
export function words(row: string, col = 3): string {
  let at = col
  return row
    .split(' ')
    .map((word) => {
      const placed = `\u001b[${at}G${word}`
      at += [...word].length + 1
      return placed
    })
    .join('')
}
export const rowsOf = (rows: string[]) => rows.map((row) => `${row}\r\r\n`).join('')
/** A question in words: the marker on option `at` (none: -1), a line drawn over it or not, `over`: rows between that line and its heading. */
export type Drawn = { heading: string; prose?: string[]; options: string[]; at?: number; foot?: string; mark?: string; line?: boolean; over?: string[] }
/** It drawn as Claude Code draws them. */
export function drawn({ heading, prose = [], options, at = 0, foot = 'enter to confirm \u00b7 esc to cancel', mark = '\u276f', line = true, over = [] }: Drawn): string {
  return rowsOf([...(line ? [LINE] : []), ...over.map((row) => words(row)), words(heading), '', ...prose.map((row) => words(row)), '', ...options.map((option, i) => `${i === at ? `\u001b[3G${mark}` : ''}${words(option, 5)}`), '', words(foot)])
}
/** The terminal has two screens, and shows one. Claude Code has only ever been seen to switch with an erase right after. */
export const TO_THE_OTHER = '\u001b[?1049h\u001b[H'
export const BACK = '\u001b[?1049l'
/** A message and its answer in the old chat above a question. */
const said = (message: string) => `\u001b[48;5;236m\u001b[38;5;248m\u276f \u001b[38;5;231m${message}\u001b[39m  \u001b[49m\r\r\n\r\r\n\u001b[38;5;231m\u25cf\u001b[3G\u001b[39mok\r\r\n\r\r\n`

// The recorded rows of "Resume this conversation?" as Claude Code writes them: the number, a colour, the row's own words.
const ROW_ONE = /(1\.\x1b\[8G\x1b\[38;5;153m)Resume(\x1b\[34G)/
const ROW_TWO = /(2\.\x1b\[8G\x1b\[39m)(Start[^\r]*?)(\x1b\[39m\r)/
function must(text: string, changed: string): string {
  if (changed === text) throw new Error('the edit changed nothing')
  return changed
}
/** A recorded start up to its question, and that one with a row more under what it says: made up, Claude Code never wrote it. */
export function saysMore(walk: Recorded, row: string): Start {
  const asked = textOf(walk.parts[walk.asksAt]!)
  const text = must(asked, asked.replace('limit.\r\r\n', `limit.\r\r\n${words(row)}\r\r\n`))
  return { size: walk.size, keys: walk.keys.slice(0, walk.asksAt), parts: [...walk.parts.slice(0, walk.asksAt), [{ t: 200, text }]] }
}
const rowOne = (row: string) => (text: string) => must(text, text.replace(ROW_ONE, (_, before, after) => `${before}${row}${after}`))
const rowTwo = (row: string) => (text: string) => must(text, text.replace(ROW_TWO, (_, before, _words, after) => `${before}${row}${after}`))
/** The question's own marker (the last one) taken off row 1; onto row 2 when `onTwo`. */
const unmark = (onTwo: boolean) => (text: string) => {
  const at = text.lastIndexOf('\u276f')
  const bare = `${text.slice(0, at)} ${text.slice(at + 1)}`
  if (!onTwo) return must(text, bare)
  return must(bare, bare.replace(/(\x1b\[5G)((?:\x1b\[[0-9;]*m)*2\.\x1b\[8G\x1b\[39mStart)/, '\u001b[3G\u276f$1$2'))
}
const chatSays = (message: string) => (text: string) => must(text, text.replace('Reply with the word ok.', message))

/** All the frames, each as a start of its own; `{alone, warned}`: with nothing before it, and in the frame that follows
 *  the dev channels warning's Enter, under the channels notice, whose "(experimental)" is a word of a live session. */
export function oldChatFrames(): Frame[] {
  const old: Record<string, Recorded> = fixture('old-chat-questions.json')
  const gates: Record<string, Start> = fixture('gate-starts.json')
  const warning = old['conversation-after-warning-2.1.354']!.parts[0]!
  const question = {
    conversation: { alone: textOf(old['conversation-alone-2.1.354']!.parts[0]!), warned: textOf(old['conversation-after-warning-2.1.354']!.parts[1]!) },
    summary: { alone: textOf(old['summary-alone-2.1.354']!.parts[0]!), warned: textOf(old['summary-after-warning-2.1.354']!.parts[1]!) },
  }
  const session = { conversation: old['conversation-alone-2.1.354']!.parts.at(-1)!, summary: old['summary-alone-2.1.354']!.parts.at(-1)! }
  /** What the frame after the warning paints above the question: the banner, the notice, the old chat. */
  const notice = question.conversation.warned.slice(0, question.conversation.warned.lastIndexOf(LINE))
  /** The summary question alone, from its own line on. */
  const summaryOnly = question.summary.alone.slice(question.summary.alone.lastIndexOf(LINE))

  const frames: Frame[] = []
  const at = (kind: 'alone' | 'warned', text: string, after: Piece[] | null): Start => {
    const parts = [...(kind === 'warned' ? [warning] : []), [{ t: 200, text }], ...(after ? [after] : [])]
    return { size: [120, 45], keys: parts.slice(1).map(() => 'enter'), parts }
  }
  /** No key: `alone` and `warned` give how each ends (left out: not tried that way). */
  const none = (name: string, text: { alone?: string; warned?: string }, ends: { alone?: string; warned?: string }) => {
    if (text.alone !== undefined) frames.push({ name: `${name}, alone`, start: at('alone', text.alone, null), key: null, outcome: ends.alone!, answered: [] })
    if (text.warned !== undefined) frames.push({ name: `${name}, after the warning`, start: at('warned', text.warned, null), key: null, outcome: ends.warned!, answered: ['channels'] })
  }
  /** The question itself, whatever stands above it: one Enter, and the session that follows. */
  const kept = (name: string, which: 'conversation' | 'summary', text: { alone?: string; warned?: string }) => {
    const gate = which === 'summary' ? 'resume' : 'conversation'
    if (text.alone !== undefined) frames.push({ name: `${name}, alone`, start: at('alone', text.alone, session[which]), key: 'enter', outcome: 'live', answered: [gate] })
    if (text.warned !== undefined) frames.push({ name: `${name}, after the warning`, start: at('warned', text.warned, session[which]), key: 'enter', outcome: 'live', answered: ['channels', gate] })
  }
  const edited = (which: 'conversation' | 'summary', ...edits: ((text: string) => string)[]) => {
    const run = (text: string) => edits.reduce((t, edit) => edit(t), text)
    return { alone: run(question[which].alone), warned: run(question[which].warned) }
  }
  const under = (above: string, screen: string) => ({ alone: above + screen, warned: notice + above + screen })

  // 1. The marked row decides, by all of its words, and nothing under it: never a word further down, never a number.
  const unreadable = { alone: 'gate-unreadable:conversation', warned: 'gate-unreadable:conversation' }
  none('"1. Continue" marked over "2. Resume later or Start a new conversation"', edited('conversation', rowOne('Continue'), rowTwo('Resume later or Start a new conversation')), unreadable)
  none('"1. Resume with extra usage" marked', edited('conversation', rowOne('Resume with extra usage')), unreadable)
  none('"1. Resume, upgrade plan" marked', edited('conversation', rowOne('Resume, upgrade plan')), unreadable)
  none('"1. Continue" marked over "2. Resume full chat (uses extra usage)"', edited('conversation', rowOne('Continue'), rowTwo('Resume full chat (uses extra usage)')), unreadable)
  none('"1. Resume" marked over "2. Resume later"', edited('conversation', rowTwo('Resume later')), unreadable)
  none('the marker on "2. Start a new conversation"', edited('conversation', unmark(true)), unreadable)
  none('no marker at all', edited('conversation', unmark(false)), unreadable)
  none('a marker on both rows, a repaint half done', edited('conversation', (text) => must(text, text.replace(/(\x1b\[5G)((?:\x1b\[[0-9;]*m)*2\.\x1b\[8G\x1b\[39mStart)/, '\u001b[3G\u276f$1$2'))), unreadable)
  none('"1. Continue" marked, the chat says "Bypass ... exit or Yes"', edited('conversation', rowOne('Continue'), chatSays('Bypass the build? Say exit or Yes.')), unreadable)
  const three = (options: string[]) => drawn({ heading: 'Resume this conversation?', prose: ['This conversation has been inactive for 3d and is 21k tokens long. Resuming it will use about 21% of', 'your 5-hour usage limit.'], options, foot: 'enter to confirm \u00b7 esc to resume' })
  none('"1. Continue" marked over "2. Resume" and "3. Start a new conversation"', under('', three(['1. Continue', '2. Resume', '3. Start a new conversation'])), unreadable)
  none('"1. Start a new conversation" marked over "2. Don\'t ask again" and "3. Resume"', under('', three(['1. Start a new conversation', "2. Don't ask again", '3. Resume'])), unreadable)

  // 2. Another screen under an old chat that names the question, in a sentence or row for row: that screen's, never this rule's.
  const other = { alone: 'gate-unrecognised', warned: 'live' }
  const sentence = said('Why does "Resume this conversation?" stop the agent? It should pick Resume and never Start a new one.')
  const rowForRow = rowsOf(['Resume this conversation?', '\u276f 1. Resume', '2. Start a new conversation', 'enter to confirm \u00b7 esc to resume'].map((row) => words(row)))
  const mcp = { heading: 'New MCP server found in .mcp.json: made-up', prose: ['MCP servers may execute code or access system resources. All tool calls require approval.'], options: ['1. Use this and all future MCP servers in this project', '2. Use this MCP server', '3. Continue without using this MCP server'] }
  none('an MCP approval under a quote', under(sentence, drawn(mcp)), other)
  none('a Bash permission prompt under a quote', under(sentence, drawn({ heading: 'Bash command', prose: ['git push', 'Do you want to proceed?'], options: ['1. Yes', "2. Yes, and don't ask again for git push commands", '3. No, and tell Claude what to do differently'] })), other)
  none('"Use this login on all computers?" under a quote', under(sentence, drawn({ heading: 'Use this login on all computers?', options: ['1. Yes, use on all computers', '2. Only this computer'] })), other)
  none('the limit menu marked on "3. Upgrade your plan" under a quote', under(sentence, drawn({ heading: 'What do you want to do?', options: ['1. Stop and wait for limit to reset', '2. Wait here, then continue automatically at 2:20am', '3. Upgrade your plan'], at: 2 })), other)
  none('an MCP approval under the whole question quoted row for row', under(rowForRow, drawn(mcp)), other)
  none('the same, its marker a glyph nobody knows', under(rowForRow, drawn({ ...mcp, mark: '\u25b8' })), other)
  const noLine = drawn({ ...mcp, mark: '\u25b8', line: false })
  none('the same, with no line drawn over it', under(rowForRow, noLine), unreadable)
  none('the same, the quote without its footer', under(rowForRow.slice(0, rowForRow.lastIndexOf(words('enter to confirm \u00b7 esc to resume'))), noLine), unreadable)

  // The words of the other question, "recommended" and "as-is" after a "Resuming", which a rule of their own took anywhere.
  const summarySentence = said('Resuming asked "1. Resume from summary (instant, recommended)" or "2. Resume full session as-is" and stood there.')
  const summaryRows = rowsOf(['This session is 3d old and 930k tokens.', 'Resuming the full session uses a lot of your usage limits. Resuming from a summary uses less.', '\u276f 1. Resume from summary (instant, recommended)', '2. Resume full session as-is', "3. Don't ask again", 'enter to confirm \u00b7 esc to cancel'].map((row) => words(row)))
  const bash = (command: string) => drawn({ heading: 'Bash command', prose: [command, 'Do you want to proceed?'], options: ['1. Yes', "2. Yes, and don't ask again for git push commands", '3. No, and tell Claude what to do differently'] })
  none('an MCP approval under the words of the summary question', under(summarySentence, drawn(mcp)), other)
  none('a Bash permission prompt under the words of the summary question', under(summarySentence, bash('git push')), other)
  none('an MCP approval under the summary question quoted row for row', under(summaryRows, drawn(mcp)), other)
  none('a Bash permission prompt under the summary question quoted row for row', under(summaryRows, bash('git push')), other)
  none('an MCP approval with no line drawn over it, under the words of the summary question', under(summarySentence, drawn({ ...mcp, line: false })), other)
  none('a Bash permission prompt whose own command has the words', under('', bash('git commit -m "Resuming: recommended, not as-is"')), other)

  // 3. After the warning only the two old chat questions are answered: every other one is left alone, as before.
  const asIs = { warned: 'live' }
  none('the folder trust prompt', { warned: notice + textOf(gates['trust-2.1.354']!.parts[0]!) }, asIs)
  none('the bypass warning', { warned: notice + textOf(gates['bypass-2.1.354']!.parts[0]!) }, asIs)
  none('an MCP approval', { warned: notice + drawn(mcp) }, asIs)
  none('the question under a session that is up, its live footer in the frame', { warned: `${notice}${rowsOf([LINE, '\u276f\u00a0', LINE, words('\u23f5\u23f5 bypass permissions on (shift+tab to cycle)')])}${question.conversation.warned.slice(notice.length)}` }, asIs)
  // The marker on "3. Don't ask again": not the recorded screen.
  none('the summary question marked on "3. Don\'t ask again" under a quote', under(sentence, drawn({ heading: 'This session is 3d old and 930k tokens.', prose: ['Resuming the full session uses a lot of your usage limits. Resuming from a summary uses less.'], options: ['1. Resume from summary (instant, recommended)', '2. Resume full session as-is', "3. Don't ask again"], at: 2 })), { alone: 'gate-unreadable:resume', warned: 'gate-unreadable:resume' })

  // 4. The question itself, under an old chat with any words: answered as what stands there.
  for (const [say, message] of [
    ['quotes the question', 'Why does "Resume this conversation?" stop the agent? It should pick Resume and never Start a new one.'],
    ['says "Bypass ... Yes or exit"', 'Bypass the build? Say Yes or exit.'],
    ['says "Bypass ... exit or Yes"', 'Bypass the build? Say exit or Yes.'],
    ['says "safety ... exit or Yes"', 'Is that a safety risk? Say exit or Yes.'],
  ] as const) {
    kept(`"Resume this conversation?", the chat ${say}`, 'conversation', edited('conversation', chatSays(message)))
    kept(`"Resume from summary", the chat ${say}`, 'summary', edited('summary', chatSays(message)))
  }
  kept('"Resume from summary" under "Resume this conversation?" quoted row for row', 'summary', { alone: rowForRow + summaryOnly, warned: notice + rowForRow + summaryOnly })
  // Hidden for a while by the terminal's other screen, and there again: its marker is painted only once it is back, with no
  // move before it, where the cursor stood when the terminal left (Claude Code leaves it on that row).
  const away = `${TO_THE_OTHER}${drawn({ heading: 'Bash command', prose: ['git push'], options: ['1. Yes', '2. No'], foot: 'Esc to cancel' })}${BACK}`
  kept('"Resume this conversation?" that another screen on the terminal\'s other screen hid until the way back', 'conversation', edited('conversation', unmark(false), (text) => `${text}${away}\u276f`))
  // The question with a sentence of its prose missing: what else it says now, nobody has seen, and it may be a price.
  none('"Resume this conversation?" without its sentence on the usage limit', edited('conversation', (text) => must(text, text.replace(/\x1b\[70GResuming[\s\S]*?limit\./, ''))), unreadable)
  return frames
}
