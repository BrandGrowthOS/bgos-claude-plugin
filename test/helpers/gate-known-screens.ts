/**
 * The C# twin's known screens (bin/win32-accept-dev-channels.ps1, $KnownGates and Test-KnownGate), read off the
 * script for the tests that run everywhere. ACCTSCREEN8: the twin presses Enter only when the whole console, rows
 * joined by one space and every run of spaces one space, is one of its known screens word for word. As a regular
 * expression over the console's text that is: each space of a known screen one run of whitespace, and whitespace
 * only around the whole. test/gate-block.test.ts (round 8 twin parity) runs the script's own Test-KnownGate in
 * PowerShell, where there is one, beside this reading and the gate's own list.
 */
import { readFileSync } from 'node:fs'

const SCRIPT = new URL('../../bin/win32-accept-dev-channels.ps1', import.meta.url)

/** The known screens as the script lists them, placeholders and all. */
export function twinKnownScreens(): string[] {
  const src = readFileSync(SCRIPT, 'utf8')
  const list = src.match(/^\$KnownGates = @\(\n([^]*?)\n\)$/m)
  if (!list) throw new Error('the twin lists its known screens in $KnownGates')
  return list[1]!.split('\n').map((line) => {
    const known = line.match(/^ {2}'([^']+)'$/)
    if (!known) throw new Error(`a known screen is one quoted line: ${line}`)
    return known[1]!
  })
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** One expression that matches the console text of every known screen and nothing else. */
export function twinGate(): RegExp {
  const screens = twinKnownScreens().map((known) =>
    escape(known)
      .replace(/ +/g, '\\s+')
      .replace('<RULE>', '\u2500+')
      .replace('<CHANNEL>', '[A-Za-z0-9_.-]+')
      .replace('<MARK>', '(?:\u276f|>)')
      .replace('<FOOTER>', '(?:Enter to confirm|enter to confirm \u00b7 esc to cancel)'.replace(/ /g, '\\s+'))
      .replace('<OLDFOOTER>', 'Enter to confirm \u00b7 Esc to cancel'.replace(/ /g, '\\s+')),
  )
  return new RegExp(`^\\s*(?:${screens.join('|')})\\s*$`)
}
