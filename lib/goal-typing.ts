/**
 * What stands in the composer before the goal lane types a line there, and
 * before it presses Enter.
 *
 * A line is keystrokes: its words, then Enter. So the lane types only into a
 * composer that is proven empty, with the arrow in front, and presses Enter
 * only when exactly its own words stand there. Whatever else the screen shows
 * holds the line up:
 *
 *   A line somebody has begun. The two become one and our Enter sends both:
 *   "please do not" turned into "please do not/goal clear" and went to the
 *   agent. Behind another prompt it is worse: after "!" the line is a shell
 *   command, and "! echo half" ran as "echo half/goal clear".
 *
 *   A question, or a menu. While the composer is empty Claude Code draws none
 *   and gives the question the keys, so one Enter is a yes to it. While text
 *   stands in the composer it is drawn below the question and has the keys
 *   (2.1.358), so an Enter on our own words never answers one.
 *
 *   A screen that cannot be read, or another pane than the agent's own. It may
 *   be any of these.
 *
 * The screen is read with the readers of the model control, whose "empty" and
 * "draft" are proven, and the pane is proven as it does it
 * (lib/model-effort-pane.ts).
 */

import { buildPaneCaptureArgs, buildPaneStateArgs, type TmuxTarget } from './compact-inject.ts'
import { agentOwnsPane, cursorFollows, parsePaneState, plain, readComposer, type PaneState, type ProcessEntry, type TerminalCursor } from './model-effort-pane.ts'

/**
 * `free`: empty, and an Enter there does nothing. `ours`: exactly the line this daemon typed, whole, with the cursor behind
 * it. `ours asked`: that line, with a question open above it. `draft`: anything else somebody typed, behind any prompt.
 * `question`: a question or a menu has the keys. `unread`: none of these, so nobody can say what an Enter does. `unseen`:
 * the terminal did not answer.
 */
export type GoalComposer = 'free' | 'ours' | 'ours asked' | 'draft' | 'question' | 'unread' | 'unseen'

/** The cells a text takes on the screen: two for a wide letter and for a sign made of several, none for a mark on the
 *  one before it. */
function cells(text: string): number {
  const letters = text
    .replace(/\p{RI}\p{RI}|[^\p{Emoji_Presentation}]\ufe0f/gu, '\u2705')
    .replace(/\u200d\p{Extended_Pictographic}|\p{Emoji_Modifier}|[\p{Mn}\p{Me}\u200b-\u200d]/gu, '')
  const wide = letters.match(/\p{Emoji_Presentation}|[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/gu)
  return [...letters].length + (wide?.length ?? 0)
}

const firstSign = (text: string): string => [...new Intl.Segmenter().segment(text)][0]?.segment ?? ''

const RULE_RE = /^\s*[─━]{8,}\s*$/
/** The top line of the composer in a session that has a name: the name stands in it. */
const NAMED_RULE_RE = /^\s*[─━]{2,}.*\S.*[─━]\s*$/
/** A prompt of one sign that is not the arrow, then its space. "!" is the shell's; one nobody here knows counts too. */
const OTHER_PROMPT_RE = /^\s*[^\s❯>─━][ \u00a0]/
/** The top line of a composer whose text is taller than it: its last rows are drawn, under how many are out of sight. */
const CUT_RULE_RE = /^\s*[─━]{2,} ↑ \d+ more /
/** A row holds so many cells less than its box: the arrow and its space, and two that stay free. */
const ROW_LESS = 4
/** What Claude Code writes between an open question and the composer: while text stands there, and for a moment after it
 *  is gone. Then the composer goes too, and the question has the keys. Some questions, like a plan to approve, are away
 *  altogether for that time. */
const ASKED_RE = /^\s*(?:Claude has a (?:question|suggestion) for you\b|Send or clear your message to answer\b|You can answer in a moment\b)/
/** Such a question, in the moment before it comes back. Right above the composer, and not behind the dot of a reply: an
 *  agent says these words too. */
const AWAY_RE = /^\s*(?:[^\s\u25cf\u23fa]\s+)?Waiting for (?:permission|your answer)\u2026/

/** Below the box: Enter does something else there. The list of sessions, which Left opens in an empty composer, has a box
 *  that looks the same, and starts another session with what is typed into it. The composer has such hints too: how a
 *  new line is made, and that Enter interrupts the turn (its responsive mode). */
const OTHER_ENTER_RE = /\benter to (?!interrupt and send\b|queue\b|add\b)/i

/** What a question or a menu draws: the arrow at one of its numbered answers, or the keys it takes. */
const MENU_RE = /^\s*\u276f \d+\. |\bEsc to (?:cancel|close|exit|go back)\b|\bEnter to (?:confirm|select|submit)\b/i

/** The last line that is one, -1 when none is. */
function lastLine(lines: readonly string[], is: (line: string, i: number) => boolean): number {
  for (let i = lines.length - 1; i >= 0; i--) if (is(lines[i]!, i)) return i
  return -1
}

/** The screen with a plain line where a name stands in the top line of the composer: its readers know only that one. */
function unnamed(screen: string): string {
  const lines = screen.split('\n')
  const at = lastLine(lines, (line, i) =>
    i < lines.length - 1 && NAMED_RULE_RE.test(plain(line)) && !RULE_RE.test(plain(line)) && !CUT_RULE_RE.test(plain(line)) && /^\s*\S[ \u00a0]/.test(plain(lines[i + 1]!)))
  if (at >= 0) lines[at] = '\u2500'.repeat(40)
  return lines.join('\n')
}

/** The top and the bottom line of the last box on the screen, -1 where there is none. */
function lastBox(lines: readonly string[]): { top: number; end: number } {
  const end = lastLine(lines, (line) => RULE_RE.test(line))
  return { end, top: lastLine(lines.slice(0, Math.max(end, 0)), (line) => RULE_RE.test(line) || CUT_RULE_RE.test(line)) }
}

/** Is the last box on the screen a composer behind another prompt than the arrow? */
function otherPrompt(lines: readonly string[]): boolean {
  const { top } = lastBox(lines)
  return top >= 0 && OTHER_PROMPT_RE.test(lines[top + 1]!)
}

/** Is a question open above the composer, or is its box another one? A notice may stand between the question and the
 *  composer. Further up it is only talk about one. */
function isAsked(lines: readonly string[]): boolean {
  const { top, end } = lastBox(lines)
  if (top < 0) return false
  const above = lines.slice(0, top).filter((line) => line.trim() !== '')
  return above.slice(-3).some((line) => ASKED_RE.test(line)) || AWAY_RE.test(above.at(-1) ?? '')
    || lines.slice(end + 1).some((line) => OTHER_ENTER_RE.test(line))
}

/**
 * Does the last box on the screen hold this very line, each space and each sign of it, with the cursor right behind it?
 * On the screen a long line is broken over rows. A row that ends where its next word had room was ended by somebody.
 */
function isLine(raw: readonly string[], lines: readonly string[], cursor: TerminalCursor | undefined, ours: string): boolean {
  const { top, end } = lastBox(lines)
  if (top < 0) return false
  const room = cells(lines[end]!.trim()) - ROW_LESS
  const line = ours.normalize('NFC')
  let at = 0
  /** Spaces that had no room behind the row before: they count at the start of this one, and are not drawn. */
  let over = 0
  for (let y = top + 1; ; y++) {
    const row = lines[y]!.trimEnd()
    if (!(y === top + 1 ? /^[❯>][ \u00a0]/ : /^ {2}/).test(row)) return false
    const text = row.slice(2).normalize('NFC')
    if (!line.startsWith(text, at)) return false
    const from = at
    at += text.length
    const [next, gap] = /^( *)[^ ]*/.exec(line.slice(at))!
    if (y === end - 1) {
      if (next !== gap) return false
      return cursorFollows(raw.slice(top, end + 1).join('\n'), row.slice(2) + gap) || (cursor?.y === y && cursor.x === 2 + cells(line.slice(from)))
    }
    const used = over + cells(text)
    // A word goes on behind a full row, a wide letter also behind one with a single cell left.
    if (used + cells(gap === '' ? firstSign(next) : next) <= room) return false
    over = Math.max(0, used + gap!.length - room)
    at += gap!.length
  }
}

export function goalComposerHolds(drawn: string, cursor: TerminalCursor | undefined, ours: string | null): GoalComposer {
  const screen = unnamed(drawn)
  const raw = screen.split('\n')
  const lines = raw.map((line) => plain(line).replace(/\r$/, ''))
  const { top, end } = lastBox(lines)
  // A menu below the box has the keys, whatever stands in the box.
  if (lines.slice(end + 1).some((line) => MENU_RE.test(line))) return 'question'
  const asked = isAsked(lines)
  // In a window that is not in front (tmux with focus-events on) no cursor is drawn. It still stands where one types.
  const state = readComposer(screen, cursor && { ...cursor, visible: true })
  if (state === 'empty') return asked ? 'question' : 'free'
  if (ours !== null && isLine(raw, lines, cursor, ours)) return asked ? 'ours asked' : 'ours'
  if (asked || lines.some((line) => MENU_RE.test(line))) return 'question'
  const cut = top >= 0 && CUT_RULE_RE.test(lines[top]!)
  // Nobody can say whose a text is that is not whole on the screen, but where nothing of ours stands it is a person's.
  return cut ? (ours === null ? 'draft' : 'unread') : state === 'draft' || otherPrompt(lines) ? 'draft' : 'unread'
}

/** The agent's own terminal, as the goal lane sees it. */
export interface GoalTerminal {
  /** Where keys go: its pane, by its own id. Null until a look has proven it. */
  readonly pane: TmuxTarget | null
  /** What stands in its composer now. Never throws. */
  look(ours: string | null): Promise<GoalComposer>
}

/**
 * `target` may name a session, and a session means whatever pane is in front. So the pane is found once, proven to be the
 * agent's own (lib/model-effort-control.ts checkPane), and from then on every look and every key goes to that very pane.
 * One that died or runs another program is not read any more.
 */
export function openGoalTerminal(
  target: TmuxTarget,
  run: (argv: string[]) => Promise<string>,
  ancestry: () => Promise<readonly ProcessEntry[]>,
): GoalTerminal {
  let own: PaneState | null = null
  const paneOf = ({ paneId }: PaneState): TmuxTarget => ({ ...target, target: paneId })
  return {
    get pane() {
      return own && paneOf(own)
    },
    async look(ours) {
      try {
        const now = parsePaneState(await run(buildPaneStateArgs(own === null ? target : paneOf(own))))
        if (now === null || now.dead) return 'unread'
        if (own === null ? !agentOwnsPane(now.tty, now.pid, await ancestry())
          : now.paneId !== own.paneId || now.pid !== own.pid || now.tty !== own.tty) return 'unread'
        own ??= now
        const drawn = await run(buildPaneCaptureArgs(paneOf(own)))
        // Scrolled back: older rows, and tmux keeps the keys for itself.
        return now.inMode ? 'unread' : goalComposerHolds(drawn, now.cursor, ours)
      } catch {
        return 'unseen'
      }
    },
  }
}
