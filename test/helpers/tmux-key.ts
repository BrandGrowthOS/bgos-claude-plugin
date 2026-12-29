/**
 * What tmux does with the Helper's Enter (lib/limit-keys.mjs tmuxEnterArgs), as seen on tmux 3.4: in ONE step of its server it looks
 * for the approved row on the pane, and sends the key only where that row is there. `pane`: what the pane shows at that moment.
 * The words it searches for are a pattern (fnmatch): `?` is any one character.
 * Null: not that command, so nothing the Helper may run.
 */
export function tmuxKey(args: string[], pane: string): { pressed: boolean; stdout: string } | null {
  const [flag, socket, ...rest] = args
  const row = /^#\{C:([^{}#,]+)\}$/.exec(rest[4] ?? '')?.[1]
  const wanted = ['if-shell', '-F', '-t', `=${socket}:`, rest[4], `send-keys -t =${socket}: Enter ; display-message -p sent`, 'display-message -p kept']
  if (flag !== '-L' || row === undefined || JSON.stringify(rest) !== JSON.stringify(wanted)) return null
  const pattern = new RegExp(row.replace(/[.*+^$()|[\]\\]/g, '\\$&').replaceAll('?', '.'), 'u')
  const pressed = pane.split('\n').some((line) => pattern.test(line))
  return { pressed, stdout: pressed ? 'sent\n' : 'kept\n' }
}
