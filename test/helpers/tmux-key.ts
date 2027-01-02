/**
 * What tmux does with the Helper's Enter (lib/limit-keys.mjs tmuxEnterArgs), as seen on tmux 3.4: in ONE step of its server it looks
 * where the cursor is, and where on the pane each of the given patterns is found, compares all of that with where they are to be, and
 * sends the key only where that is the same. `pane`: what the pane shows at that moment, with the cursor under its last row.
 * The question where the cursor is, right before it (tmuxCursorArgs), presses nothing.
 * The question which process the pane runs (lib/account-keys.mjs, before a key of the account question) presses nothing either.
 * `key`: the one key it may be. Null: none of these, so nothing the Helper may run.
 */
/** The process the pretend pane runs. */
export const PANE_PID = 50

export function tmuxKey(args: string[], pane: string): { pressed: boolean; stdout: string; key?: string } | null {
  const [flag, socket, ...rest] = args
  if (flag !== '-L') return null
  const cursor = `0 ${pane.trimEnd().split('\n').length}`
  if (JSON.stringify(rest) === JSON.stringify(['display-message', '-p', '-t', `=${socket}:`, '#{cursor_x} #{cursor_y}'])) return { pressed: false, stdout: `${cursor}\n` }
  if (JSON.stringify(rest) === JSON.stringify(['display-message', '-p', '-t', `=${socket}:`, '#{pane_pid}'])) return { pressed: false, stdout: `${PANE_PID}\n` }
  const [, asked, wanted] = /^#\{==:#\{cursor_x\} #\{cursor_y\} ((?:#\{C:[^{}#,:;]+\} ?)+),(\d+(?: \d+)*)\}$/.exec(rest[4] ?? '') ?? []
  // The account question's keys too, and no other: Up and Down, never a text.
  const key = / (Up|Down|Enter) ; /.exec(rest[5] ?? '')?.[1]
  const command = ['if-shell', '-F', '-t', `=${socket}:`, rest[4], `send-keys -t =${socket}: ${key} ; display-message -p sent`, 'display-message -p kept']
  if (asked === undefined || JSON.stringify(rest) !== JSON.stringify(command)) return null
  const pressed = [cursor, ...[...asked.matchAll(/#\{C:([^{}#,:;]+)\}/g)].map(([, pattern]) => rowOn(pane, pattern!))].join(' ') === wanted
  return { pressed, key, stdout: pressed ? 'sent\n' : 'kept\n' }
}

/** The first row of the pane that has this pattern, from 1, or 0. One of fnmatch, somewhere in a row: `?` is any one character, `[!x]`
 *  any one but x. */
export function rowOn(pane: string, pattern: string): number {
  const parts = pattern.split(/(\[!?.\]|\?)/).map((part) => (part === '?' ? '.' : /^\[!?.\]$/.test(part) ? part.replace('[!', '[^') : part.replace(/[.*+^$()|[\]\\]/g, '\\$&')))
  const found = new RegExp(parts.join(''), 'u')
  return pane.split('\n').findIndex((line) => found.test(line.trimEnd())) + 1
}

/** What one tmux command of guardedTmux puts into the pane: typed text, or the one key tmux sends in the step that looks once more
 *  (lib/compact-inject.ts untilQuestion). */
export function keyOf(argv: readonly string[]): string {
  const typed = /^send-keys -t \S+ -l -- ('.*')$/s.exec(argv.at(-2)!)?.[1]
  if (typed) return typed.split(`"'"`).map((part) => part.slice(1, -1)).join("'")
  return /^send-keys -t \S+ (\S+)$/.exec(argv.at(-2)!)?.[1] ?? argv.at(-1)!
}

/** Does this command of guardedTmux type text, in the step that looks once more, and not press a key? */
export const typesText = (argv: readonly string[]): boolean => /^send-keys -t \S+ -l -- '/.test(argv.at(-2)!)
