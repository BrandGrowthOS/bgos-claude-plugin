/** The screens of real Claude Code 2.1.357 at a usage limit (test/fixtures/limit-screens-2.1.357.json), as a tmux capture. */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

type Row = string | { blank: number } | { rule: string; n: number; after?: string } | { spaces: number; text: string } | { answer: [number, number] }

const file = JSON.parse(readFileSync(fileURLToPath(new URL('../fixtures/limit-screens-2.1.357.json', import.meta.url)), 'utf8')) as {
  screens: Record<string, { rows: Row[] }>
}

function expand(row: Row): string[] {
  if (typeof row === 'string') return [row]
  if ('blank' in row) return Array.from({ length: row.blank }, () => '')
  if ('rule' in row) return [row.rule.repeat(row.n) + (row.after ?? '')]
  if ('spaces' in row) return [' '.repeat(row.spaces) + row.text]
  const [from, to] = row.answer
  return Array.from({ length: to - from + 1 }, (_, i) => [`  Line ${from + i} of an ordinary answer.`, '']).flat()
}

/** The rows of one recorded screen, top to bottom, as `tmux capture-pane -p` prints them. */
export function limitScreen(name: string): string {
  const screen = file.screens[name]
  if (!screen) throw new Error(`no recorded screen ${name}`)
  return screen.rows.flatMap(expand).join('\n')
}
