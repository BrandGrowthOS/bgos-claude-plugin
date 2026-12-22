/**
 * The screens that must get no key from the gate block (lib/gate-block.tcl), as whole starts: test/fixtures/hostile-screens.json
 * in words, drawn here the way Claude Code draws its own questions. Another question under an old chat that says the
 * words of a start up gate or quotes one row for row, another question with such a word of its own (a path, its prose),
 * and the known questions with something about them changed.
 *
 * Until 0.92.75 the block looked for "safety", "Bypass" or "development channels" anywhere on the screen and then for a
 * word of each option: it pressed Yes on an import of files, on an API key and on "don't ask again", and took usage
 * credits, on whatever stood there. test/gate-block.test.ts walks each on the check's replayed terminal and under a real
 * expect; test/win32-old-chat-question.test.ts reads them the way the Windows helper reads a console.
 */
import { readFileSync } from 'node:fs'
import { drawn, rowsOf, textOf, words, type Drawn, type Frame, type Start } from './old-chat-frames'

type Hostile = { screen: string; chat?: string; ends: string; after?: string }
const read = (name: string) => JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8'))
const { chats, screens, frames }: { chats: Record<string, string[]>; screens: Record<string, Drawn>; frames: Hostile[] } = read('hostile-screens.json')
const recorded: Record<string, Start & { question: string }> = read('old-chat-questions.json').starts

/** Every chat of the fixture, drawn: what may stand above a question that is answered all the same. */
export const chatsAbove = (): { name: string; text: string }[] => Object.entries(chats).map(([name, rows]) => ({ name, text: rowsOf(rows.map((row) => words(row))) }))

/** All the frames: no key goes to the last screen of any of them. */
export function hostileFrames(): Frame[] {
  return frames.map(({ screen, chat, ends, after }) => {
    const text = (chat ? rowsOf(chats[chat]!.map((row) => words(row))) : '') + drawn(screens[screen]!)
    const before = after ? recorded[after]! : null
    const parts = [...(before ? [[{ t: 100, text: textOf(before.parts[0]!) }]] : []), [{ t: 200, text }]]
    const name = `${screen}${chat ? `, under a chat that ${chat}` : ''}${after ? ', after "Resume this conversation?" was answered' : ''}`
    return { name, start: { size: [120, 45], keys: before ? ['enter'] : [], parts }, key: null, outcome: ends, answered: before ? ['conversation'] : [] }
  })
}
