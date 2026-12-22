/**
 * The screens that must get no key from the gate block (lib/gate-block.tcl), as whole starts: test/fixtures/hostile-screens.json
 * in words, drawn here the way Claude Code draws its own questions. Another question under an old chat that says the
 * words of a start up gate or quotes one row for row, another question with such a word of its own (a path, its prose),
 * the known questions with something about them changed, and a known question that is not on the screen any more.
 *
 * Until 0.92.75 the block looked for "safety", "Bypass" or "development channels" anywhere on the screen and then for a
 * word of each option: it pressed Yes on an import of files, on an API key and on "don't ask again", and took usage
 * credits, on whatever stood there. test/gate-block.test.ts walks each on the check's replayed terminal and under a real
 * expect; test/win32-old-chat-question.test.ts reads them the way the Windows helper reads a console.
 */
import { readFileSync } from 'node:fs'
import { BACK, drawn, rowsOf, textOf, TO_THE_OTHER, words, type Drawn, type Frame, type Start } from './old-chat-frames'

type Hostile = { screen?: string; chat?: string; ends: string; after?: string; below?: string[]; hides?: string; mode?: number; gone?: string; how?: string }
const read = (name: string) => JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8'))
const { chats, screens, frames }: { chats: Record<string, string[]>; screens: Record<string, Drawn>; frames: Hostile[] } = read('hostile-screens.json')
const recorded: Record<string, Start & { question: string }> = read('old-chat-questions.json').starts

/** Every chat of the fixture, drawn: what may stand above a question that is answered all the same. */
export const chatsAbove = (): { name: string; text: string }[] => Object.entries(chats).map(([name, rows]) => ({ name, text: rowsOf(rows.map((row) => words(row))) }))

/** How a question that was painted goes off the screen with nothing erased: what is written before it, and after it. */
const GOES: Record<string, [string, string]> = {
  'on the other screen, which is gone again': [TO_THE_OTHER, BACK],
  'and the way back from another screen nobody saw the terminal go to': ['', BACK],
  'on the first screen, emptied by a full reset on the other one': ['', `${TO_THE_OTHER}\u001bc${BACK}`],
  'its rows moved up out of the window': ['', '\u001b[60S'],
  'its rows moved down out of the window': ['', '\u001b[60T'],
  'lines put in above it until it is out of the window': ['', '\u001b[H\u001b[60L'],
  'its lines taken out': ['', '\u001b[H\u001b[60M'],
  'the window set to another width, which empties it': ['', '\u001b[?3h'],
}
/** Rows enough above a question that what is painted from the top of the other screen on leaves its rows alone. */
const LOWER = '\r\r\n'.repeat(14)

/** All the frames: no key goes to the last screen of any of them. */
export function hostileFrames(): Frame[] {
  return frames.map(({ screen, chat, ends, after, below = [], hides, mode = 1049, gone, how }) => {
    const text = (chat ? rowsOf(chats[chat]!.map((row) => words(row))) : '') + (screen ? drawn(screens[screen]!) : '') + rowsOf(below.map((row) => words(row)))
    const before = after ? recorded[after]! : null
    const start = (parts: Start['parts']): Start => ({ size: [120, 45], keys: before ? ['enter'] : [], parts: [...(before ? [[{ t: 100, text: textOf(before.parts[0]!) }]] : []), ...parts] })
    if (hides) return { name: `${screen}, on the other screen${mode === 1049 ? '' : ` (mode ${mode})`}, over ${hides}`, start: start([[{ t: 200, text: LOWER + drawn(screens[hides]!) }, { t: 700, text: TO_THE_OTHER.replace('1049', String(mode)) + text }]]), key: null, outcome: ends, answered: [] }
    if (gone) {
      const [first, then] = GOES[how!]!
      return { name: `${gone}, ${how}`, start: start([[{ t: 200, text: first + drawn(screens[gone]!) }, { t: 700, text: then }]]), key: null, outcome: ends, answered: [] }
    }
    const name = `${screen}${below.length ? `, "${below.join(' ')}" under its footer` : ''}${chat ? `, under a chat that ${chat}` : ''}${after ? ', after "Resume this conversation?" was answered' : ''}`
    return { name, start: start([[{ t: 200, text }]]), key: null, outcome: ends, answered: before ? ['conversation'] : [] }
  })
}
