/**
 * Round 5 (ACCTSCREEN5, B1 to B3): the screens a REAL agent shows, from recorded bytes, not the helper's
 * six-row chat. Claude Code draws a banner, warnings, an effort row and the whole conversation above its
 * message box, and an account menu comes up under whatever the agent last said. A screen is known by its
 * structure at the bottom; anything may stand above it, except another question, menu, footer, dialog
 * border or partial heading.
 *
 *   test/fixtures/claude-2.1.310-composer/*.ansi   32 `tmux capture-pane -p -e` reads, 120 columns
 *   test/fixtures/claude-2.1.319-composer/pane.ansi an agent's pane, 200 columns, hoai's old launch line on its rule
 *   test/fixtures/trust-widths-2.1.353.json        Claude Code 2.1.353 live after its trust screen, 80 columns
 *   test/fixtures/gate-paints.json                  the 2.1.352 account and confirm screens, 120 columns
 */
import { keyOf, typesText } from './helpers/tmux-key.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { accountQuestionOn, accountScreenInfo, canOfferAccountCopy, plainComposer, planAccountScreen, recoveredChat } from '../lib/account-screen.mjs'
import {
  buildGoalSetInjectionSteps, buildInjectionSteps, buildInterruptSteps, buildSetEffortInjectionSteps, buildSetModelInjectionSteps,
  guardedTmux, type TmuxTarget,
} from '../lib/compact-inject.ts'
import { LIVE_354, LOGIN_354, MAC_ORDINARY_ROWS, MAC_PARTIAL_ROWS, MODE_ROWS, ORDINARY_ROWS, PARTIAL_ROWS, QUESTION_UNDER_BOX, RECORDED_LOGIN, SIGNED_STATUS_LINES, UNDER_BOX, chatUnder, looks354, questionLookalikes, recordedLooks, recordedStart, shown } from './helpers/account-screens.ts'

const plain = (text: string) => text.replace(/\x1b\[[0-9;:]*m/g, '')
/** The index of the last row that matches, or -1 (the typecheck's library has no findLastIndex). */
function lastRow(rows: string[], match: (row: string) => boolean): number {
  for (let i = rows.length - 1; i >= 0; i--) if (match(rows[i]!)) return i
  return -1
}
const DIR310 = new URL('./fixtures/claude-2.1.310-composer/', import.meta.url)
const RAW310 = readdirSync(DIR310).filter((f) => f.endsWith('.ansi')).sort().map((f) => ({ name: `2.1.310 ${f}`, raw: readFileSync(new URL(f, DIR310), 'utf8') }))
const RAW319 = readFileSync(new URL('./fixtures/claude-2.1.319-composer/pane.ansi', import.meta.url), 'utf8')
const LAUNCH = '[hoai] launch: outcome=live answered=[channels] compact=on'
const trust80 = (JSON.parse(readFileSync(new URL('./fixtures/trust-widths-2.1.353.json', import.meta.url), 'utf8')) as any).paints['trust-80-2.1.353']
/** Claude Code 2.1.353 live at 80 columns, as a plain capture shows it. */
const LIVE353 = shown(trust80.screen + trust80.down.join('') + trust80.live, 80, 30)

/** Every recorded live pane, as a plain capture reads it, with its width. */
const LIVE_PANES: Array<{ name: string; pane: string; width: number }> = [
  ...RAW310.map(({ name, raw }) => ({ name, pane: plain(raw), width: 120 })),
  { name: '2.1.319 launch line on the rule', pane: plain(RAW319), width: 200 },
  { name: '2.1.319 rule repaired', pane: plain(RAW319).replace(LAUNCH, '─'.repeat(LAUNCH.length)), width: 200 },
  { name: '2.1.353 at 80', pane: LIVE353, width: 80 },
]

/** The pane with its prompt row (the row on the bottom rule) holding `draft`. A plain capture reads a placeholder as a draft. */
function withDraft(pane: string, draft: string): string {
  const rows = pane.split('\n')
  const bottom = lastRow(rows, (row) => /^(?:─{8,}|\[hoai\] launch: .*─+)\s*$/.test(row))
  assert.ok(bottom > 1 && /^❯/.test(rows[bottom - 1]!), 'a prompt row on the bottom rule')
  rows[bottom - 1] = draft ? `❯ ${draft}` : '❯ '
  return rows.join('\n')
}

/** The empty composer: the recorded placeholders and 2.1.319's dim hint taken out (they read as a draft, as on every base). */
const EMPTY = LIVE_PANES.filter(({ name }) => /empty-placeholder|2b-cleared|2\.1\.319|2\.1\.353/.test(name)).map((p) => ({ ...p, pane: withDraft(p.pane, '') }))

/** What can stand above the box (or the menu): what agents really said, of every height. */
const TRANSCRIPTS: Record<string, string[]> = {
  'a one row message': ['❯ fix the build'],
  'a two row message': ['❯ Next step, yours: read the report and', '  send me the two numbers'],
  'a three row message': ['❯ Read the brief first, then the two reports, and tell me in one line which of the four', '  blockers is the one you would fix first, and why it is that one and not', '  another'],
  'an earlier reply': ['❯ what is left?', '', '● Two things: the typecheck and the report.', '  ⎿  Read 3 files (ctrl+o to expand)', '', '✻ Worked for 1m 12s'],
  'a long history': Array.from({ length: 60 }, (_, i) =>
    i % 6 === 0 ? `❯ step ${i / 6}: run the next part of the plan` : i % 6 === 1 ? '' : i % 6 === 2 ? `● Done with part ${i}. ${'The words wrap here. '.repeat(3)}` : i % 6 === 3 ? '  ⎿  Bash(npm test) · 498 passed' : i % 6 === 4 ? '  Updated 2 files' : ''),
}

/** The pane with `rows` standing right above the box's top rule (and above Claude Code's row over the box, if any). */
function withAbove(pane: string, rows: string[]): string {
  const lines = pane.split('\n')
  const bottom = lastRow(lines, (row) => /^(?:─{8,}|\[hoai\] launch: .*─+)\s*$/.test(row))
  const top = lastRow(lines.slice(0, bottom), (row) => /^─{8,}\s*$/.test(row))
  const over = lines[top - 1]?.trim() ? top - 1 : top
  return [...lines.slice(0, over), ...rows, '', ...lines.slice(over)].join('\n')
}

/** Rows that are never transcript: another screen being drawn, anywhere above the box. */
const FOREIGN = [
  '  This session belongs to another account', 'This sess', '  Copy this session to owner-b@example.com?', 'Copy thi', '  Started as    owner-a@example.com',
  '  Logged in as  owner-b@example.com', '  ❯ Exit Claude Code', '    Change login', '  enter to confirm · esc to exit', 'Enter to confirm · Esc to cancel', '▔'.repeat(40),
  '  ❯ 1. Yes', '❯ 2. No, exit', ' Do you want to proceed?', '  Trust this folder?', ' Accessing workspace:', 'Select model', '  ↑/↓ to select · enter to confirm', '中', 'unrecognized',
  '\x1b[2J', 'Continue', 'Go Back',
  // round 6 (rvacctscreen5 F5, F6): a row of another screen being drawn, indented as Claude Code indents a
  // dialog: the first part of a known row, and a marker row with no number
  '  This sess', '  Copy this se', '  Trust this fol', '  Logged in', '  ❯ Yes, proceed', '  ❯ Copy and continue',
]

const TARGET: TmuxTarget = { target: '=agent:', socketArgs: ['-L', 'agent'], source: 'env-session' }
/** Every tmux control that types into an agent, as server.ts sends it, with the composer each step expects. */
function controls() {
  return {
    'goal clear': buildInjectionSteps(TARGET, 'goalClear'),
    '/compact': buildInjectionSteps(TARGET, 'compact'),
    'goal set': buildGoalSetInjectionSteps(TARGET, 'ship the page')!,
    'steer Escape': buildInterruptSteps(TARGET),
    'set_model': buildSetModelInjectionSteps(TARGET, 'sonnet')!,
    'set_effort': buildSetEffortInjectionSteps(TARGET, 'high')!,
  }
}

/** Run one control's steps on a pane that shows what each step expects; the keys sent, or the refusal. */
async function drive(steps: ReturnType<typeof buildInterruptSteps>, pane: string, model: boolean): Promise<string[] | string> {
  const sent: string[] = []
  let draft = ''
  try {
    for (const step of steps) {
      const shownNow = withDraft(pane, draft)
      const run = async (argv: string[]) => {
        if (argv.includes('capture-pane')) return shownNow
        sent.push(keyOf(argv))
        if (typesText(argv)) draft = keyOf(argv)
        else if (keyOf(argv) === 'Enter') draft = ''
        return ''
      }
      await guardedTmux(step.argv, run, model ? { approvedPane: shownNow } : step.expected)
    }
  } catch (err) {
    return String(err)
  }
  return sent
}

// -- B1: the composer guard on real panes ---------------------------------------------------------------

test('B1: every tmux control types into a real recorded agent pane (2.1.310 at 120, 2.1.319 at 200, 2.1.353 at 80)', async () => {
  assert.equal(EMPTY.length, 11)
  for (const { name, pane } of EMPTY) {
    for (const [control, steps] of Object.entries(controls())) {
      const model = control.startsWith('set_')
      const sent = await drive(steps, pane, model)
      assert.ok(Array.isArray(sent), `${name}, ${control}: ${sent}`)
      assert.equal(sent[0], steps[0]!.argv.at(-1), `${name}, ${control}`)
    }
  }
})

test('B1: the same panes with any transcript above the box: a 1, 2 or 3 row message, an earlier reply, a long history', async () => {
  for (const { name, pane } of EMPTY) {
    for (const [what, rows] of Object.entries(TRANSCRIPTS)) {
      const above = withAbove(pane, rows)
      assert.equal(plainComposer(above), '', `${name}, ${what}`)
      assert.equal(plainComposer(withDraft(above, '/goal clear')), '/goal clear', `${name}, ${what}`)
      const sent = await drive(controls()['goal clear'], above, false)
      assert.deepEqual(sent, ['/goal clear', 'Enter'], `${name}, ${what}`)
    }
  }
})

test('B1 refusals stay: any other screen drawn anywhere above a real box stops every control', async () => {
  for (const { name, pane } of [EMPTY[0]!, EMPTY.at(-3)!, EMPTY.at(-1)!]) {
    for (const row of FOREIGN) {
      for (const where of ['top', 'over the box']) {
        const lines = pane.split('\n')
        const bad = where === 'top' ? [row, ...lines].join('\n') : withAbove(pane, ['❯ hello', '', row])
        assert.equal(plainComposer(bad), null, `${name}, ${JSON.stringify(row)} at ${where}`)
        assert.equal(recoveredChat(bad), false, `${name}, ${JSON.stringify(row)} at ${where}`)
        for (const [control, steps] of Object.entries(controls())) {
          const sent = await drive(steps, bad, control.startsWith('set_'))
          assert.equal(typeof sent, 'string', `${name}, ${control}, ${JSON.stringify(row)}`)
        }
      }
    }
  }
})

test('B1 refusals stay: a box that is not whole at the bottom is not a composer', () => {
  const pane = EMPTY.at(-1)!.pane
  const rows = pane.split('\n').map((row) => row.trimEnd())
  const bottom = lastRow(rows, (row) => /^─{8,}$/.test(row))
  const variants = {
    'clipped bottom rule': rows.map((row, i) => (i === bottom ? row.slice(1) : row)),
    'clipped top rule': rows.map((row, i) => (i === bottom - 2 ? row.slice(1) : row)),
    'no top rule': rows.filter((_, i) => i !== bottom - 2),
    'a row under the footer': [...rows, 'unrecognized'],
    'a footer that asks': [...rows.slice(0, -1), '  enter to confirm'],
    'a control byte': rows.map((row, i) => (i === 0 ? `\x1b[2J${row}` : row)),
    'two prompt rows': rows.flatMap((row, i) => (i === bottom - 1 ? [row, '❯ '] : [row])),
    'a cut after the prompt': rows.slice(0, bottom),
  }
  for (const [what, lines] of Object.entries(variants)) assert.equal(plainComposer(lines.join('\n')), null, what)
})

// -- B2: recovery after Continue on real panes ------------------------------------------------------------

test('B2: every recorded live pane is a session up, with or without a draft, a paste or a transcript above', () => {
  assert.equal(LIVE_PANES.length, 35)
  for (const { name, pane } of LIVE_PANES) {
    assert.equal(recoveredChat(pane), true, name)
    for (const [what, rows] of Object.entries(TRANSCRIPTS)) assert.equal(recoveredChat(withAbove(pane, rows)), true, `${name}, ${what}`)
  }
})

test('B2: a draft on several rows is a session up in recovery only', () => {
  const pane = withAbove(LIVE353, TRANSCRIPTS['a long history']!).replace(/^❯\s*$/m, '❯ first line of a draft\n  and its second line')
  assert.equal(recoveredChat(pane), true)
  assert.equal(plainComposer(pane), null, 'no key is typed into a box whose draft is not one row')
})

// -- B3: the account menu under a real conversation ---------------------------------------------------------

/** A recorded look with these rows above it (blank rows, then the menu's rule, open each look). */
function lookUnder(look: string, rows: string[]): string {
  return [...rows, '', look].join('\n')
}

test('B3: the recorded account and confirm screens offer a card under any conversation above them', () => {
  const looks = recordedLooks()
  assert.equal(looks.length, 5)
  for (const [n, look] of looks.entries()) {
    assert.equal(canOfferAccountCopy(look, RECORDED_LOGIN), true, `look ${n} alone`)
    for (const [what, rows] of Object.entries(TRANSCRIPTS)) {
      assert.equal(canOfferAccountCopy(lookUnder(look, rows), RECORDED_LOGIN), true, `look ${n}, ${what}`)
      // a whole recorded live session above the conversation, banner and all
      assert.equal(canOfferAccountCopy(lookUnder(look, [...LIVE353.split('\n').slice(0, 4), '', ...rows]), RECORDED_LOGIN), true, `look ${n}, banner and ${what}`)
    }
  }
})

/** A recorded look laid out again at `width`: its rule as wide as the pane, each row rewrapped on its words
 * under its own indent (an option's text under its label), as Ink wraps a narrower terminal. */
function reflow(look: string, width: number): string {
  const out: string[] = []
  for (const row of look.split('\n')) {
    if (/^hoai-pane-width:/.test(row)) out.push(`hoai-pane-width:${width}`)
    else if (row.startsWith('▔')) out.push('▔'.repeat(width))
    else if ([...row].length <= width) out.push(row)
    else {
      const [, lead, text] = /^(  [❯> ] |\s*)(.*)$/.exec(row)!
      const indent = ' '.repeat(lead!.length)
      let line = lead!
      for (const word of text!.split(' ')) {
        if (line.trim() && [...`${line} ${word}`].length > width) {
          out.push(line)
          line = indent + word
        } else line = line.trim() ? `${line} ${word}` : line + word
      }
      out.push(line)
    }
  }
  return out.join('\n')
}

test('B3 at other widths: the recorded account and confirm rows laid out at 60, 80, 100 and 200 columns offer a card, and stay strict', () => {
  for (const [n, look] of recordedLooks().entries()) {
    for (const width of [60, 80, 100, 200]) {
      const at = reflow(look, width)
      if (width < 100) assert.ok(at.split('\n').length > look.split('\n').length, `look ${n} at ${width} rewraps a row`)
      assert.equal(canOfferAccountCopy(at, RECORDED_LOGIN), true, `look ${n} at ${width}`)
      assert.equal(canOfferAccountCopy(lookUnder(at, TRANSCRIPTS['an earlier reply']!), RECORDED_LOGIN), true, `look ${n} at ${width}, under a reply`)
      // the same layout read as another width, a rule one cell short, or a wrapped row cut
      assert.equal(canOfferAccountCopy(at.replace(/hoai-pane-width:\d+$/, `hoai-pane-width:${width + 1}`), RECORDED_LOGIN), false, `look ${n} at ${width}, told ${width + 1}`)
      assert.equal(canOfferAccountCopy(at.replace('▔'.repeat(width), '▔'.repeat(width - 1)), RECORDED_LOGIN), false, `look ${n} at ${width}, short rule`)
      for (const row of FOREIGN) assert.equal(canOfferAccountCopy(lookUnder(at, ['❯ fix the build', '', row]), RECORDED_LOGIN), false, `look ${n} at ${width}, ${JSON.stringify(row)}`)
    }
  }
})

// -- round 4 survivors S3, S4, S6 and S7: the parts of a known screen are each exact ---------------------

/** The look's rows from its heading to its footer, by index: the blank slots, the option rows and the footer. */
function parts(look: string) {
  const rows = look.split('\n')
  const heading = rows.findIndex((row) => /^  (?:This session belongs|Copy this session to )/.test(row))
  const footer = lastRow(rows, (row) => row.startsWith('  enter to confirm'))
  const inside = rows.map((_, i) => i).filter((i) => i > heading && i < footer)
  return {
    rows, footer,
    blanks: inside.filter((i) => rows[i] === ''),
    options: inside.filter((i) => /^  [❯> ] /.test(rows[i]!)),
  }
}
const edit = (rows: string[], at: number, row: string) => rows.map((old, i) => (i === at ? row : old)).join('\n')

test('S3: any row of text in any blank slot of a recorded account or confirm screen offers no card', () => {
  for (const [n, look] of recordedLooks().entries()) {
    const { rows, blanks } = parts(look)
    assert.ok(blanks.length >= 4, `look ${n}`)
    for (const at of blanks) {
      for (const row of ['  unrecognized', 'x', '  ● Copying the session now', '    3. Delete this session', '  ⎿  done']) {
        assert.equal(canOfferAccountCopy(edit(rows, at, row), RECORDED_LOGIN), false, `look ${n}, row ${at}: ${row}`)
      }
    }
  }
})

test('S4: an option row with any other words, or another option, offers no card', () => {
  for (const [n, look] of recordedLooks().entries()) {
    const { rows, options } = parts(look)
    assert.ok(options.length >= 2, `look ${n}`)
    for (const at of options) {
      for (const change of [(row: string) => `${row} and delete this session`, (row: string) => `${row}!`, (row: string) => row.replace(/[A-Za-z]+/, 'Delete')]) {
        assert.equal(canOfferAccountCopy(edit(rows, at, change(rows[at]!)), RECORDED_LOGIN), false, `look ${n}, option ${at}: ${change(rows[at]!)}`)
      }
    }
    const extra = [...rows.slice(0, options.at(-1)! + 1), '    Delete this session', ...rows.slice(options.at(-1)! + 1)].join('\n')
    assert.equal(canOfferAccountCopy(extra, RECORDED_LOGIN), false, `look ${n}, a fifth option`)
  }
})

test('S6: the footer with any other words offers no card', () => {
  for (const [n, look] of recordedLooks().entries()) {
    const { rows, footer } = parts(look)
    for (const row of [`${rows[footer]} · d to delete`, `${rows[footer]}.`, rows[footer]!.replace('enter', 'tab'), rows[footer]!.replace(/esc to \w+/, 'esc to delete'), `  ${rows[footer]}`]) {
      assert.equal(canOfferAccountCopy(edit(rows, footer, row), RECORDED_LOGIN), false, `look ${n}: ${row}`)
    }
  }
})

test('S7: /compact and every other control refuse a real box whose bottom rule is any other row', async () => {
  for (const { name, pane } of EMPTY) {
    const rows = pane.split('\n')
    const bottom = lastRow(rows, (row) => /^(?:─{8,}|\[hoai\] launch: .*─+)\s*$/.test(row))
    const rule = rows[bottom - 2]!.trimEnd()
    assert.match(rule, /^─{8,}$/, name)
    for (const row of ['unrecognized', `${rule.slice(1)}x`, `x${rule.slice(1)}`, '━'.repeat(rule.length), `[hoai] launch: outcome=stuck ${rule.slice(29)}`, `[hoai] launch: outcome=live ${'─'.repeat(rule.length)}`, '']) {
      const bad = edit(rows, bottom, row)
      assert.equal(plainComposer(bad), null, `${name}: ${row.slice(0, 40)}`)
      for (const [control, steps] of Object.entries(controls())) {
        const sent = await drive(steps, bad, control.startsWith('set_'))
        assert.equal(typeof sent, 'string', `${name}, ${control}: ${row.slice(0, 40)}`)
      }
    }
  }
})

test('B3 refusals stay: another screen anywhere above the menu, or a message box left under it, offers no card', () => {
  for (const [n, look] of recordedLooks().entries()) {
    for (const row of FOREIGN) {
      for (const rows of [[row, '', '❯ fix the build'], ['❯ fix the build', '', row], ['❯ fix the build', row]]) {
        assert.equal(canOfferAccountCopy(lookUnder(look, rows), RECORDED_LOGIN), false, `look ${n}, ${JSON.stringify(rows)}`)
      }
    }
    // the menu's rule as wide as no pane: clipped, or one cell more
    const rule = look.split('\n').find((row) => row.startsWith('▔'))!
    assert.match(rule, /^▔{120}$/)
    assert.equal(canOfferAccountCopy(look.replace(rule, rule.slice(1)), RECORDED_LOGIN), false, `look ${n}, clipped rule`)
    assert.equal(canOfferAccountCopy(look.replace(rule, rule + '▔'), RECORDED_LOGIN), false, `look ${n}, long rule`)
    // the same rows read from a pane of another width
    for (const width of [80, 100, 119, 121, 200]) {
      assert.equal(canOfferAccountCopy(look.replace(/hoai-pane-width:120$/, `hoai-pane-width:${width}`), RECORDED_LOGIN), false, `look ${n} at ${width}`)
    }
    assert.equal(canOfferAccountCopy(look.replace(/\nhoai-pane-width:120$/, ''), RECORDED_LOGIN), false, `look ${n} with no width`)
  }
})

// -- round 6 (ACCTSCREEN6): the rvacctscreen5 review's survivors and its ordinary rows ------------------------

/** The keys a control sends to a pane that stays exactly as it is: every key that went out before a refusal. */
async function keysSent(steps: ReturnType<typeof buildInterruptSteps>, pane: string, model: boolean): Promise<string[]> {
  const sent: string[] = []
  try {
    for (const step of steps) {
      await guardedTmux(step.argv, async (argv: string[]) => {
        if (argv.includes('capture-pane')) return pane
        sent.push(keyOf(argv))
        return ''
      }, model ? { approvedPane: pane } : step.expected)
    }
  } catch {
    // a refusal: what went out before it is the answer
  }
  return sent
}

/** No control sends any key to this pane. */
async function noKeys(pane: string, what: string) {
  for (const [control, steps] of Object.entries(controls())) {
    assert.deepEqual(await keysSent(steps, pane, control.startsWith('set_')), [], `${what}, ${control}`)
  }
}

test('round 6: ordinary words in the transcript (a reply, its wrapped rows, a tool\'s result, the owner\'s message) above a real box or menu are transcript: every control types, recovery sees the session, the menu gets its card', async () => {
  // 10 since ACCTSCREEN8: the one word wrapped reply row ("This") is no longer let off, and stands in PARTIAL_ROWS
  assert.equal(Object.keys(ORDINARY_ROWS).length, 10)
  for (const { name, pane } of EMPTY) {
    for (const [what, rows] of Object.entries(ORDINARY_ROWS)) {
      const above = withAbove(pane, rows)
      assert.equal(plainComposer(above), '', `${name}, ${what}`)
      assert.equal(recoveredChat(above), true, `${name}, ${what}`)
      assert.deepEqual(await drive(controls()['/compact'], above, false), ['/compact', 'Enter'], `${name}, ${what}, /compact`)
      assert.deepEqual(await drive(controls()['steer Escape'], above, false), ['Escape'], `${name}, ${what}, steer Escape`)
      for (const [control, steps] of Object.entries(controls())) {
        const sent = await drive(steps, above, control.startsWith('set_'))
        assert.ok(Array.isArray(sent) && sent[0] === steps[0]!.argv.at(-1), `${name}, ${what}, ${control}: ${sent}`)
      }
    }
  }
  // a console that shows no box: the same rows over its live footer, in recovery
  for (const footer of LIVE_FOOTERS) {
    for (const [what, rows] of Object.entries(ORDINARY_ROWS)) assert.equal(recoveredChat([...rows, '', footer].join('\n')), true, `${what}, ${footer}`)
  }
  for (const [n, look] of recordedLooks().entries()) {
    for (const [what, rows] of Object.entries(ORDINARY_ROWS)) {
      assert.equal(canOfferAccountCopy(lookUnder(look, rows), RECORDED_LOGIN), true, `look ${n}, ${what}`)
      // at the widths the rows fit in (the longest is 69 cells; a narrower pane would wrap them)
      for (const width of [80, 200]) assert.equal(canOfferAccountCopy(lookUnder(reflow(look, width), rows), RECORDED_LOGIN), true, `look ${n} at ${width}, ${what}`)
    }
  }
})

test('round 6: a known row partly drawn, dialog words in a reply\'s wrapped row, an address row or a marker row above a real box or menu still stop everything', async () => {
  for (const { name, pane } of [EMPTY[0]!, EMPTY.at(-3)!, EMPTY.at(-1)!]) {
    for (const rows of PARTIAL_ROWS) {
      const bad = withAbove(pane, rows)
      assert.equal(plainComposer(bad), null, `${name}, ${JSON.stringify(rows)}`)
      assert.equal(recoveredChat(bad), false, `${name}, ${JSON.stringify(rows)}`)
      await noKeys(bad, `${name}, ${JSON.stringify(rows)}`)
    }
  }
  for (const [n, look] of recordedLooks().entries()) {
    for (const rows of PARTIAL_ROWS) assert.equal(canOfferAccountCopy(lookUnder(look, rows), RECORDED_LOGIN), false, `look ${n}, ${JSON.stringify(rows)}`)
  }
})

const LIVE_FOOTERS = ['  ⏵⏵ bypass permissions on (shift+tab to cycle)', '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents', '⏵⏵ bypass permissions on']

test('round 6 P3: a pane that ends in the live footer with no message box over it takes no control; only recovery reads it as a session up', async () => {
  for (const footer of LIVE_FOOTERS) {
    for (const [what, rows] of Object.entries(TRANSCRIPTS)) {
      const boxless = [...rows, '', footer].join('\n')
      assert.equal(plainComposer(boxless), null, `${what}, ${footer}`)
      assert.equal(recoveredChat(boxless), true, `${what}, ${footer}`)
      await noKeys(boxless, `${what}, ${footer}`)
    }
  }
})

test('round 6 P2: a live footer under a row of another screen is no session up', () => {
  for (const footer of LIVE_FOOTERS) {
    for (const rows of [['  Do you want to make this edit?', '  ❯ 1. Yes', '    2. No'], ['❯ fix the build', '', '  Trust this folder?'], ...PARTIAL_ROWS]) {
      assert.equal(recoveredChat([...rows, '', footer].join('\n')), false, `${JSON.stringify(rows)}, ${footer}`)
    }
    // the control: the same footer under the conversation alone
    assert.equal(recoveredChat(['❯ fix the build', '', '● Done.', '', footer].join('\n')), true, footer)
  }
})

// -- round 7 (rvacctscreen6 finding 3): a Mac marks a reply ⏺ (U+23FA), not ● ------------------------------
test('round 7: the ordinary rows as a Mac draws them (a reply marked ⏺) are transcript too; the partly drawn rows under ⏺ still stop everything', async () => {
  assert.equal(Object.keys(MAC_ORDINARY_ROWS).length, 10)
  assert.ok(Object.values(MAC_ORDINARY_ROWS).flat().some((row) => row.startsWith('⏺')) && !Object.values(MAC_ORDINARY_ROWS).flat().some((row) => row.includes('●')))
  for (const { name, pane } of EMPTY) {
    for (const [what, rows] of Object.entries(MAC_ORDINARY_ROWS)) {
      const above = withAbove(pane, rows)
      assert.equal(plainComposer(above), '', `${name}, ${what}`)
      assert.equal(recoveredChat(above), true, `${name}, ${what}`)
      assert.deepEqual(await drive(controls()['/compact'], above, false), ['/compact', 'Enter'], `${name}, ${what}, /compact`)
      assert.deepEqual(await drive(controls()['steer Escape'], above, false), ['Escape'], `${name}, ${what}, steer Escape`)
    }
  }
  for (const footer of LIVE_FOOTERS) {
    for (const [what, rows] of Object.entries(MAC_ORDINARY_ROWS)) assert.equal(recoveredChat([...rows, '', footer].join('\n')), true, `${what}, ${footer}`)
  }
  for (const [n, look] of recordedLooks().entries()) {
    for (const [what, rows] of Object.entries(MAC_ORDINARY_ROWS)) assert.equal(canOfferAccountCopy(lookUnder(look, rows), RECORDED_LOGIN), true, `look ${n}, ${what}`)
  }
  // nothing is loosened: every partly drawn row under a reply is refused with the Mac's mark as with ●
  assert.ok(MAC_PARTIAL_ROWS.length >= 16)
  for (const { name, pane } of [EMPTY[0]!, EMPTY.at(-1)!]) {
    for (const rows of MAC_PARTIAL_ROWS) {
      const bad = withAbove(pane, rows)
      assert.equal(plainComposer(bad), null, `${name}, ${JSON.stringify(rows)}`)
      assert.equal(recoveredChat(bad), false, `${name}, ${JSON.stringify(rows)}`)
      await noKeys(bad, `${name}, ${JSON.stringify(rows)}`)
    }
  }
  for (const [n, look] of recordedLooks().entries()) {
    for (const rows of MAC_PARTIAL_ROWS) assert.equal(canOfferAccountCopy(lookUnder(look, rows), RECORDED_LOGIN), false, `look ${n}, ${JSON.stringify(rows)}`)
  }
  for (const footer of LIVE_FOOTERS) {
    for (const rows of MAC_PARTIAL_ROWS) assert.equal(recoveredChat([...rows, '', footer].join('\n')), false, `${JSON.stringify(rows)}, ${footer}`)
  }
})

test('round 6 P4 and P5: hoai\'s launch line over the bottom rule is that rule only when it is exactly as long and ends in the same rule', async () => {
  const { pane } = EMPTY.find(({ name }) => name === '2.1.319 launch line on the rule')!
  const rows = pane.split('\n').map((row) => row.trimEnd())
  const at = lastRow(rows, (row) => /^\[hoai\] launch: outcome=live .*─+$/.test(row))
  const line = rows[at]!
  assert.equal([...line].length, 200)
  assert.equal(plainComposer(rows.join('\n')), '', 'the control: the recorded line')
  for (const [what, row] of [
    ['one cell short', line.slice(0, -1)], ['one cell long', `${line}─`], ['ten cells short', line.slice(0, -10)],
    ['ends in a heavy rule', line.replace(/─+$/, (rule) => '━'.repeat(rule.length))], ['its last cell heavy', `${line.slice(0, -1)}━`],
  ]) {
    const bad = edit(rows, at, row!)
    assert.equal(plainComposer(bad), null, what)
    assert.equal(recoveredChat(bad), false, what)
    await noKeys(bad, what!)
  }
})

test('two footer rows under any recorded box are read as one is', () => {
  for (const { name, pane } of EMPTY) {
    const rows = pane.split('\n').map((row) => row.trimEnd())
    const box = rows.slice(0, lastRow(rows, (row) => /^(?:─{8,}|\[hoai\] launch: .*─+)$/.test(row)) + 1)
    for (const first of ['  paste again to expand', '  ? for shortcuts', '  ⏸ manual mode on', LIVE_FOOTERS[0]!, LIVE_FOOTERS[1]!]) {
      assert.equal(plainComposer([...box, first, LIVE_FOOTERS[0]].join('\n')), '', `${name}, ${first}`)
    }
  }
})

test('round 6 P8: in recovery a draft on several rows is a session up only when its first row holds words', () => {
  for (const { name, pane } of EMPTY) {
    const rows = pane.split('\n')
    const bottom = lastRow(rows, (row) => /^(?:─{8,}|\[hoai\] launch: .*─+)\s*$/.test(row))
    const draft = (first: string, ...more: string[]) => [...rows.slice(0, bottom - 1), first, ...more, ...rows.slice(bottom)].join('\n')
    assert.equal(recoveredChat(draft('❯ first line', '  and its second line')), true, `${name}, the control`)
    for (const first of ['❯ ', '❯', '❯ \u00a0']) {
      assert.equal(recoveredChat(draft(first, '  and its second line')), false, `${name}, ${JSON.stringify(first)}`)
      assert.equal(recoveredChat(draft(first, '  and its second line', '  and a third')), false, `${name}, ${JSON.stringify(first)}, three rows`)
    }
  }
})

test('round 6 M3 and M4: an option wrapped at a narrow width is read only under its own indent, exactly', () => {
  let wraps = 0
  for (const [n, look] of recordedLooks().entries()) {
    for (const width of [60, 80]) {
      const rows = reflow(look, width).split('\n')
      assert.equal(canOfferAccountCopy(rows.join('\n'), RECORDED_LOGIN), true, `look ${n} at ${width}`)
      // a row that carries an option's words on (under the option's words, four cells in): a row the
      // recorded 120 column look does not have
      const recorded = new Set(look.split('\n'))
      for (const [i, row] of rows.entries()) {
        if (!/^ {4}\S/.test(row) || recorded.has(row)) continue
        wraps++
        const indent = /^ */.exec(row)![0].length
        for (const changed of [` ${row}`, `x${row.slice(1)}`, `│${row.slice(1)}`, `${' '.repeat(indent - 1)}x${row.slice(indent)}`]) {
          assert.equal(canOfferAccountCopy(edit(rows, i, changed), RECORDED_LOGIN), false, `look ${n} at ${width}, row ${i}: ${JSON.stringify(changed)}`)
        }
      }
    }
  }
  assert.ok(wraps >= 6, `the narrow widths wrap options (${wraps})`)
})

// -- rvplug533: what Claude Code 2.1.354 really draws -------------------------------------------------------

/** Every recorded live pane of 2.1.352 to 2.1.355 in the windows agents get, 50 to 200 columns. */
const STARTED = ['bypass-2.1.354', 'bypass-2.1.354-80x24', 'bypass-2.1.354-200x50', 'bypass-2.1.355-50x30', 'trust-2.1.352-60x30', 'trust-2.1.355']
  .flatMap((name) => Object.entries(recordedStart(name, 'gate-starts.json')).filter(([, pane]) => /bypass permissions on/.test(pane)).map(([at, pane]) => ({ name: `${name} ${at}`, pane })))
/** Every control's keys on a pane that takes them. */
const KEYS: Record<string, string[]> = {
  'goal clear': ['/goal clear', 'Enter'], '/compact': ['/compact', 'Enter'], 'goal set': ['/goal ship the page', 'Enter'],
  'steer Escape': ['Escape'], set_model: ['/model sonnet', 'Enter'], set_effort: ['/effort high', 'Enter'],
}
const rowsUnder = (pane: string) => {
  const rows = pane.replace(/\s+$/, '').split('\n')
  return { rows, bottom: lastRow(rows, (row) => /^─{8,}$/.test(row)) }
}

test('rvplug533 1: every control goes out, whole, on every recorded 2.1.354 live pane: idle, in a turn, with the effort marker, under a titled box', async () => {
  assert.equal(Object.keys(LIVE_354).length, 8)
  assert.match(LIVE_354['in a turn']!.pane, /bypass permissions on \(shift\+tab to cycle\) · esc to interrupt · ← for agents\n +◐ medium · \/effort/)
  assert.match(LIVE_354['after Copy and Continue, the title in the top line']!.pane, /\n─+ Reply with the word ok\. \(Branch\) ─\n❯/)
  for (const [name, { pane }] of Object.entries(LIVE_354)) {
    assert.equal(plainComposer(pane), '', name)
    assert.equal(recoveredChat(pane), true, name)
    for (const [control, steps] of Object.entries(controls())) assert.deepEqual(await drive(steps, pane, control.startsWith('set_')), KEYS[control], `${name}, ${control}`)
  }
})

test('rvplug533 1: the same in every window recorded, 50 to 200 columns: the effort marker on a row of its own, a footer cut with …', async () => {
  assert.ok(STARTED.length >= 6 && STARTED.some(({ pane }) => /← for a…\n +◐ medium/.test(pane)) && STARTED.some(({ pane }) => /cycle\)\n +◐ medium/.test(pane)))
  for (const { name, pane } of STARTED) {
    assert.equal(plainComposer(pane), '', name)
    for (const [control, steps] of Object.entries(controls())) assert.deepEqual(await drive(steps, pane, control.startsWith('set_')), KEYS[control], `${name}, ${control}`)
  }
})

test('rvplug533 1: a running turn redraws its spinner between the two reads, and the key still goes out; a changed box or a screen over it stops it', async () => {
  const turn = LIVE_354['in a turn']!.pane
  assert.match(turn, /\n· Cooking…\n/)
  const [escape] = buildInterruptSteps(TARGET)
  const press = async (second: string) => {
    const sent: string[] = []
    let reads = 0
    await guardedTmux(escape!.argv, async (argv) => {
      if (argv.includes('capture-pane')) return ++reads === 1 ? turn : second
      sent.push(keyOf(argv))
      return ''
    }, escape!.expected).catch(() => {})
    return { sent, reads }
  }
  assert.deepEqual(await press(turn.replace('· Cooking…', '✢ Cooking… (12s · ↓ 1.2k tokens)')), { sent: ['Escape'], reads: 2 })
  assert.deepEqual(await press(turn.replace('· Cooking…', '● Done.')), { sent: ['Escape'], reads: 2 })
  for (const [what, second] of Object.entries({
    'a draft': withDraft(turn, 'wait'), 'another footer': turn.replace(' · esc to interrupt', ''), 'a question over the box': turn.replace('· Cooking…', '  Do you want to proceed?'),
    'the account question': looks354()[0]!, 'a blank pane': '',
  })) assert.deepEqual((await press(second)).sent, [], what)
})

test('the message box is the proof of a chat: every control goes out whole whatever stands under it that is no question', async () => {
  for (const [what, under] of Object.entries(UNDER_BOX)) {
    for (const above of [[], ...Object.values(TRANSCRIPTS)]) {
      const pane = chatUnder(under, above)
      assert.equal(plainComposer(pane), '', what)
      assert.equal(recoveredChat(pane), true, what)
      assert.equal(accountQuestionOn(pane), false, what)
      assert.equal(accountScreenInfo(pane), null, `${what}: no possible account question`)
    }
    for (const [control, steps] of Object.entries(controls())) assert.deepEqual(await drive(steps, chatUnder(under), control.startsWith('set_')), KEYS[control], `${what}, ${control}`)
    // a draft is still the owner's
    assert.equal(plainComposer(withDraft(chatUnder(under), 'wait')), 'wait', what)
  }
})

test('a row under the box that looks like a question still stops every control, alone and under every row that passes', async () => {
  const mode = '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
  const bad = [...QUESTION_UNDER_BOX, [`${mode} · esc to cancel`], [`${mode} · esc to interrupt · y to approve`], [`${mode} · esc…`, 'more'], [mode, '  ❯ medium · /effort'], [mode, '  1. medium · /effort']]
  // what only has a sign that status lines have too, and says nothing a question says: fine over the row of a mode, and only there
  const signOnly = [['❯ '], ['unrecognized'], ['中'], ['ava@host ~ %'], ['➜  ava'], [`${mode} · esc…`, 'more'], [mode, '  ❯ medium · /effort'], [mode, '  1. medium · /effort']].map(String)
  let passed = 0
  for (const rows of bad) {
    const over = ['  opus-5 | main | 42% context', ...rows, mode]
    const fine = signOnly.includes(String(rows))
    for (const under of [rows, [mode, ...rows], ...(fine ? [[...over, ...rows]] : [over, [...rows, mode, '  ? for shortcuts'], [...rows, mode, mode]])]) {
      const pane = chatUnder(under)
      assert.equal(plainComposer(pane), null, JSON.stringify(under))
      assert.equal(recoveredChat(pane), false, JSON.stringify(under))
      await noKeys(pane, JSON.stringify(under))
    }
    if (!fine) continue
    passed++
    assert.equal(recoveredChat(chatUnder(over)), true, JSON.stringify(over))
  }
  assert.equal(passed, signOnly.length)
})

test('a status line with a question\'s sign needs the row of a mode under it: alone, under that row, or over another footer it proves no chat', () => {
  for (const [what, rows] of Object.entries(SIGNED_STATUS_LINES)) {
    for (const mode of MODE_ROWS) {
      assert.equal(recoveredChat(chatUnder([...rows, mode])), true, `${what}, ${mode}`)
      for (const under of [rows, [mode, ...rows], [...rows, '  ? for shortcuts'], [...rows, mode.replace(' on', ' one')], [...rows, `  see ${mode.trim()}`]]) assert.equal(recoveredChat(chatUnder(under)), false, `${what}, ${JSON.stringify(under)}`)
    }
  }
})

test('every recorded question stays one over the row of a mode too, whole or from any of its rows on', async () => {
  const mode = '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
  for (const look of [...looks354(), ...recordedLooks()]) {
    const rows = look.split('\n').filter((row) => !/^hoai-pane-width:/.test(row))
    const head = rows.map((row) => /^\s*(?:This session belongs to another account|Started as another account|Copy this session to )/.test(row)).lastIndexOf(true)
    assert.ok(head >= 0)
    const last = rows.map((row) => !!row.trim()).lastIndexOf(true)
    for (let from = head; from <= last; from++) {
      const pane = chatUnder([...rows.slice(from, last + 1), mode])
      assert.equal(recoveredChat(pane), false, pane.slice(-300))
      assert.equal(plainComposer(pane), null)
    }
    await noKeys(chatUnder([...rows.slice(head), mode]), 'the question over a mode row')
  }
})

test('printed look alikes of the question in a chat are no card, no key and no possible question, whatever stands under the box', () => {
  const looks = questionLookalikes()
  assert.ok(looks.length * Object.keys(UNDER_BOX).length >= 90)
  for (const rows of looks) {
    for (const [what, under] of Object.entries(UNDER_BOX)) {
      for (const pane of [chatUnder(under, [...rows, '']), `${chatUnder(under, [...rows, ''])}\nhoai-pane-width:120`]) {
        for (const login of ['owner-b@example.com', LOGIN_354]) {
          assert.equal(canOfferAccountCopy(pane, login), false, `${what}: ${rows[0]}`)
          assert.equal(planAccountScreen(pane, { login, ownerApproved: true }).act, 'none', `${what}: ${rows[0]}`)
        }
        assert.equal(accountQuestionOn(pane), false, `${what}: ${rows[0]}`)
        assert.equal(accountScreenInfo(pane), null, `${what}: ${rows[0]}`)
      }
    }
  }
})

test('the real question under an old message box is still the question: it is no chat, whatever row Claude Code left between them', () => {
  for (const look of [...looks354(), ...recordedLooks()]) {
    for (const under of [[], ...Object.values(UNDER_BOX)]) {
      const pane = chatUnder([...under, ...look.split('\n')])
      assert.equal(recoveredChat(pane), false)
      assert.equal(accountQuestionOn(pane), true)
      assert.notEqual(accountScreenInfo(pane), null)
    }
  }
})

test('a status line that is drawn again between the two reads does not stop the key; a changed mode does', async () => {
  const pane = (clock: string, mode = '  ⏵⏵ bypass permissions on (shift+tab to cycle)') => chatUnder([`  opus-5 | main | ${clock}`, mode])
  const press = async (first: string, second: string, model: boolean) => {
    const sent: string[] = []
    let reads = 0
    const [step] = model ? buildSetModelInjectionSteps(TARGET, 'sonnet')! : buildInjectionSteps(TARGET, 'compact')
    await guardedTmux(step!.argv, async (argv) => {
      if (argv.includes('capture-pane')) return ++reads === 1 ? first : second
      sent.push(keyOf(argv))
      return ''
    }, model ? { approvedPane: pane('14:02:09') } : step!.expected).catch(() => {})
    return sent
  }
  for (const model of [false, true]) {
    const typed = model ? ['/model sonnet'] : ['/compact']
    assert.deepEqual(await press(pane('14:02:10'), pane('14:02:11'), model), typed)
    assert.deepEqual(await press(pane('14:02:10'), pane('14:02:11', '  ⏵⏵ accept edits on (shift+tab to cycle)'), model), [])
    assert.deepEqual(await press(pane('14:02:10'), `${pane('14:02:11')}\n  Do you want to proceed?`, model), [])
    assert.deepEqual(await press(pane('14:02:10'), withDraft(pane('14:02:11'), 'wait'), model), [])
  }
})

test('rvplug533 2: the top line of the box may carry the chat\'s title, and nothing else is a top line', async () => {
  const { rows, bottom } = rowsUnder(LIVE_354['after Copy and Continue, the title in the top line']!.pane)
  const top = bottom - 2
  const width = [...rows[bottom]!].length
  const titled = (title: string, cells = [...title].length) => `${'─'.repeat(width - cells - 3)} ${title} ─`
  assert.equal(rows[top], titled('Reply with the word ok. (Branch)'), 'the recorded line')
  for (const line of [titled('Continue'), titled('Do you want to proceed?'), titled('a'), titled('Prüfe die Zahlen…'), titled('報告書 (Branch)', 15), titled('Ship it 🚀', 10)]) {
    assert.equal(recoveredChat(edit(rows, top, line)), true, line)
    assert.equal(plainComposer(edit(rows, top, line)), '', line)
  }
  for (const line of [
    titled('Reply').slice(1), `─${titled('Reply')}`, titled('Reply').replace(/ ─$/, ''), titled('Reply').replace(/ ─$/, '  '), ` ${titled('Reply').slice(1)}`, titled('Reply').replaceAll('─', '━'),
    `${'─'.repeat(width - 6)} Reply`, 'Reply with the word ok.', titled('報告書', 3).slice(0, -8) + '─'.repeat(12),
  ]) {
    const bad = edit(rows, top, line)
    assert.equal(recoveredChat(bad), false, line)
    await noKeys(bad, line)
  }
  // the title is only ever the top line: at the bottom it is no box
  assert.equal(recoveredChat(edit(rows, bottom, rows[top]!)), false)
})

test('rvplug533 3: the recorded 2.1.354 account question and its confirm screen offer a card, look by look, under any conversation', () => {
  const looks = looks354()
  assert.match(looks[0]!, /\n─{120}\n  This session belongs to another account\n\n  Started as    another account\n/)
  const plans = looks.map((look) => planAccountScreen(look, { login: LOGIN_354, ownerApproved: true }) as any)
  assert.deepEqual(plans.map((plan) => [plan.act, plan.gate, plan.key]), [['press', 'account', 'down'], ['press', 'account', 'down'], ['press', 'account', 'enter'], ['press', 'copy', 'up'], ['press', 'copy', 'enter']])
  for (const [n, look] of looks.entries()) {
    assert.equal(canOfferAccountCopy(look, LOGIN_354), true, `look ${n}`)
    assert.equal(canOfferAccountCopy(look, 'first@example.com'), false, `look ${n}, another login`)
    for (const [what, rows] of Object.entries(ORDINARY_ROWS)) assert.equal(canOfferAccountCopy(lookUnder(look, rows), LOGIN_354), true, `look ${n}, ${what}`)
    for (const rows of PARTIAL_ROWS) assert.equal(canOfferAccountCopy(lookUnder(look, rows), LOGIN_354), false, `look ${n}, ${JSON.stringify(rows)}`)
  }
})

test('rvplug533 3: the 2.1.352 question with only its line drawn as ─ offers a card as well', () => {
  for (const [n, look] of recordedLooks().entries()) assert.equal(canOfferAccountCopy(look.replaceAll('▔', '─'), RECORDED_LOGIN), true, `look ${n}`)
})

test('rvplug533 3: a line of ─ is the question\'s own only when it is whole, and no message box stands above it', () => {
  for (const [n, look] of looks354().entries()) {
    const rows = look.split('\n')
    const rule = rows.findIndex((row) => /^─{120}$/.test(row))
    for (const line of ['─'.repeat(119), '─'.repeat(121), '━'.repeat(120), `${'─'.repeat(119)}▔`, '', `${'─'.repeat(110)} Reply ─`]) {
      assert.equal(canOfferAccountCopy(edit(rows, rule, line), LOGIN_354), false, `look ${n}: ${line.slice(0, 5)} ${[...line].length}`)
    }
    // the bottom line of an old message box is no line of the question
    for (const top of ['─'.repeat(120), `${'─'.repeat(112)} Reply ─`]) {
      assert.equal([...top].length, 120)
      const box = [...rows.slice(0, rule), top, '❯ ', ...rows.slice(rule)].join('\n')
      assert.equal(canOfferAccountCopy(box, LOGIN_354), false, `look ${n} under a box`)
    }
  }
})

test('rvplug533 3: the short question (no old login named) has exactly its three options', () => {
  const rows = looks354()[0]!.split('\n')
  const copy = rows.findIndex((row) => row.includes('Copy to '))
  const started = rows.findIndex((row) => row.includes('Started as'))
  const again = `    Continue, and don't ask again for another account → ${LOGIN_354}`
  assert.equal(canOfferAccountCopy([...rows.slice(0, copy + 1), again, ...rows.slice(copy + 1)].join('\n'), LOGIN_354), false, 'a fourth option')
  assert.equal(canOfferAccountCopy(rows.filter((_, i) => i !== copy - 1).join('\n'), LOGIN_354), false, 'an option gone')
  assert.equal(canOfferAccountCopy(edit(rows, started, '  Started as    first@example.com'), LOGIN_354), false, 'a login named, and the fourth option missing')
  assert.equal(canOfferAccountCopy(edit(rows, started, '  Started as    another accounts'), LOGIN_354), false)
})

test('rvplug533 3: a console read (no width) with the line drawn as ─ offers a card; a line shorter than the screen does not', () => {
  const console354 = (look: string) => look.replace(/\n?hoai-pane-width:\d+\s*$/, '').replaceAll('❯', '>')
  for (const [n, look] of looks354().entries()) {
    assert.equal(canOfferAccountCopy(console354(look), LOGIN_354), true, `look ${n}`)
    assert.equal(canOfferAccountCopy(console354(look).replace('─'.repeat(120), '─'.repeat(60)), LOGIN_354), false, `look ${n}`)
    assert.equal(canOfferAccountCopy(console354(look).replace('─'.repeat(120), 'unrecognized'), LOGIN_354), false, `look ${n}`)
  }
})
