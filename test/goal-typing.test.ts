/**
 * What the goal lane finds in the composer before it types there
 * (lib/goal-typing.ts). The screens are the shapes Claude Code 2.1.358 draws,
 * with words of our own; how the lane acts on them is in
 * test/goal-lane-server.test.ts.
 *
 * Run with: node --import tsx --test test/goal-typing.test.ts
 */
import { strict as assert } from 'node:assert'
import { test } from 'node:test'

import * as goalTyping from '../lib/goal-typing.ts'

const { goalComposerHolds, openGoalTerminal } = goalTyping

const RULE = '\u2500'.repeat(40)
const DIM = (text: string) => `\u001b[2m${text}\u001b[0m`
const screen = (...composer: string[]) => ['\u25cf Working on it.', RULE, ...composer, RULE, '  ? for shortcuts'].join('\n')
const at = (x: number, y = 2) => ({ x, y, visible: true })
/** A permission question, as it is drawn while the composer is empty, and above it while text stands there. */
const question = (...composer: string[]) => [
  '\u25cf Working on it.', RULE, ' Bash command', '', '   rm -r old', '', ' Do you want to proceed?',
  ` ${composer.length === 0 ? '\u276f' : ' '} 1. Yes`, '   2. No', '',
  ...(composer.length === 0 ? [' Esc to cancel \u00b7 Tab to amend'] : [' Send or clear your message to answer \u00b7 ctrl+s to stash', '', RULE, ...composer, RULE, '  manual mode on']),
].join('\n')

test('a line somebody has begun is a draft, wherever its cursor is, and an empty composer is free', () => {
  assert.equal(goalComposerHolds(screen('\u276f\u00a0please do not'), at(15), null), 'draft')
  assert.equal(goalComposerHolds(screen('\u276f\u00a0please do not'), at(6), null), 'draft')
  assert.equal(goalComposerHolds(screen('\u276f\u00a0please do not send', '  this yet'), at(10, 3), null), 'draft')
  assert.equal(goalComposerHolds(screen('\u276f\u00a0'), at(2), null), 'free')
  assert.equal(goalComposerHolds(screen(`\u276f\u00a0${DIM('Press up to edit queued messages')}`), at(2), null), 'free', 'a hint of the CLI own')
})

test('an empty composer is free in a window nobody looks at: no cursor is drawn there, and its place says it', () => {
  // tmux with focus-events on tells Claude Code that its window is not the one in front.
  const away = (x: number, y = 2) => ({ x, y, visible: false })
  assert.equal(goalComposerHolds(screen('\u276f\u00a0'), away(2), null), 'free')
  assert.equal(goalComposerHolds(screen(`\u276f\u00a0${DIM('Press up to edit queued messages')}`), away(2), null), 'free')
  assert.equal(goalComposerHolds(screen('\u276f\u00a0'), away(3), null), 'unread', 'somebody typed a space')
  assert.equal(goalComposerHolds(screen('\u276f\u00a0'), away(2, 4), null), 'unread', 'the keys go somewhere else')
  assert.equal(goalComposerHolds(screen('\u276f\u00a0please do not'), away(15), null), 'draft')
  assert.equal(goalComposerHolds(screen('\u276f\u00a0/goal clear'), away(13), '/goal clear'), 'ours')
  assert.equal(goalComposerHolds(question('\u276f\u00a0').replace('Send or clear your message to answer', 'You can answer in a moment'), away(2, 13), null), 'question')
})

/** A session with a name (--name, /rename) has it in the top line of its composer, in a colour of its own after /color. */
const named = (name: string, ...composer: string[]) =>
  screen(...composer).replace(RULE, `\u001b[38;5;203m${'\u2500'.repeat(15)}\u001b[38;5;16m\u001b[48;5;203m ${name} \u001b[38;5;203m\u001b[49m\u2500\u001b[39m`)

test('a session with a name is read like any other', () => {
  for (const name of ['price-agent', 'the shop of the price list', 'a']) {
    assert.equal(goalComposerHolds(named(name, '\u276f\u00a0'), at(2), null), 'free', name)
    assert.equal(goalComposerHolds(named(name, '\u276f\u00a0please do not'), at(15), null), 'draft', name)
    assert.equal(goalComposerHolds(named(name, '\u276f\u00a0/goal clear'), at(13), '/goal clear'), 'ours', name)
    assert.equal(goalComposerHolds(named(name, '!\u00a0echo half'), at(11), null), 'draft', name)
  }
})

test('a line behind any other prompt than the arrow is a draft, an empty one too', () => {
  for (const prompt of ['!', '#', '&', '$', '/', '\u03bb', '\u25b8']) {
    for (const text of ['echo half', '']) {
      assert.equal(goalComposerHolds(screen(`${prompt}\u00a0${text}`), at(2 + text.length), null), 'draft', prompt + text)
      assert.equal(goalComposerHolds(screen(`${prompt} ${text}`), at(2 + text.length), 'echo half'), 'draft', 'never ours')
    }
  }
})

test('a question, a menu or a screen that cannot be read never counts as free, and the three are told apart', () => {
  assert.equal(goalComposerHolds(question(), at(1, 7), null), 'question')
  assert.equal(goalComposerHolds(question(), at(1, 7), '/goal clear'), 'question')
  const menu = [RULE, '  Select model', '', '    1. Default', '  \u276f 2. Other \u2714', '', '  Enter to confirm \u00b7 Esc to exit'].join('\n')
  assert.equal(goalComposerHolds(menu, at(2, 4), null), 'question')
  assert.equal(goalComposerHolds('', undefined, null), 'unread')
  assert.equal(goalComposerHolds('user@host:~$ ', at(13, 0), null), 'unread', 'Claude Code is not even there')
  assert.equal(goalComposerHolds('\u25cf The price list is ready.\n$\u00a0', at(2, 1), null), 'unread', 'the screen reader mode draws no box')
  assert.equal(goalComposerHolds(screen('\u276f\u00a0'), at(4, 4), null), 'unread', 'the keys go somewhere else')
  const cut = ['  row 2', '  row 3', RULE, '  ? for shortcuts'].join('\n')
  assert.equal(goalComposerHolds(cut, at(7, 1), null), 'unread', 'nothing says what these rows are')
})

test('text under an open question: our own line is told apart from a person line', () => {
  assert.equal(goalComposerHolds(question('\u276f\u00a0/goal clear'), at(13, 13), '/goal clear'), 'ours asked')
  assert.equal(goalComposerHolds(question('\u276f\u00a0/goal clear'), at(13, 13), null), 'question')
  assert.equal(goalComposerHolds(question('\u276f\u00a0please do not'), at(15, 13), '/goal clear'), 'question')
})

test('an empty composer under a question is not free: the question has the keys back in a moment', () => {
  const emptied = question('\u276f\u00a0').replace('Send or clear your message to answer \u00b7 ctrl+s to stash', 'You can answer in a moment')
  assert.equal(goalComposerHolds(emptied, at(2, 13), null), 'question')
  assert.equal(goalComposerHolds(question('\u276f\u00a0'), at(2, 13), '/goal clear'), 'question')
  // A notice of Claude Code's own stands at the right, between the two.
  const noticed = (drawn: string) => drawn.replace(/(answer.*)\n\n/, `$1\n${' '.repeat(30)}\u25d0 medium \u00b7 /effort\n`)
  assert.equal(goalComposerHolds(noticed(emptied), at(2, 13), null), 'question')
  assert.equal(goalComposerHolds(noticed(question('\u276f\u00a0/goal clear')), at(13, 13), '/goal clear'), 'ours asked')
  const talk = (...composer: string[]) => ['\u25cf It says:', '  You can answer in a moment', '\u25cf And then', '  it goes on.', screen(...composer)].join('\n')
  assert.equal(goalComposerHolds(talk('\u276f\u00a0'), at(2, 6), null), 'free', 'the same words in the conversation')
  assert.equal(goalComposerHolds(talk('\u276f\u00a0/goal clear'), at(13, 6), '/goal clear'), 'ours')
})

test('a question that Claude Code hides while text stands in the composer is known by what it says instead', () => {
  // A plan to approve, for one. While text stands there the whole card is away, and it takes a moment to come back.
  const hidden = (says: string, ...composer: string[]) => ['\u276f show me the plan', says, '', screen(...composer).split('\n').slice(1).join('\n')].join('\n')
  for (const thing of ['question', 'suggestion']) {
    const says = `Claude has a ${thing} for you. It shows once you send or clear what you're typing.`
    assert.equal(goalComposerHolds(hidden(says, '\u276f\u00a0/goal clear'), at(13, 4), '/goal clear'), 'ours asked')
    assert.equal(goalComposerHolds(hidden(says, '\u276f\u00a0please do not'), at(15, 4), '/goal clear'), 'question')
    assert.equal(goalComposerHolds(hidden(says, '\u276f\u00a0'), at(2, 4), null), 'question')
  }
  for (const says of ['  Waiting for permission\u2026', '\u273b Waiting for your answer\u2026 (12s)']) {
    assert.equal(goalComposerHolds(hidden(says, '\u276f\u00a0'), at(2, 4), null), 'question', says)
  }
  assert.equal(goalComposerHolds(hidden('\u273b Working\u2026 (12s)', '\u276f\u00a0'), at(2, 4), null), 'free')
})

test('the box of the list of sessions is not the composer: Enter starts another session there', () => {
  // Left in an empty composer opens that list. Its box looks the same, and only the line below says what Enter does.
  const list = (below: string, ...composer: string[]) => screen(...composer).replace('  ? for shortcuts', `  ${below}`)
  const empty = `\u276f\u00a0\u001b[7md\u001b[27m${DIM('escribe a task for a new session')}`
  assert.equal(goalComposerHolds(screen(empty), at(2), null), 'free', 'a hint of the CLI own')
  assert.equal(goalComposerHolds(list('enter to return \u00b7 space to reply \u00b7 ? for shortcuts', empty), at(2), null), 'question')
  assert.equal(goalComposerHolds(list('enter to create \u00b7 esc twice to clear', '\u276f\u00a0/goal clear'), at(13), '/goal clear'), 'ours asked')
  assert.equal(goalComposerHolds(list('enter to create \u00b7 esc twice to clear', '\u276f\u00a0please do not'), at(15), '/goal clear'), 'question')
})

test('what an agent says about waiting is no question', () => {
  const said = (...above: string[]) => screen('\u276f\u00a0').replace('\u25cf Working on it.', above.join('\n'))
  assert.equal(goalComposerHolds(said('\u25cf Working on it.', '', '  Waiting for permission\u2026'), at(2, 4), null), 'question')
  for (const [i, above] of [
    ['\u25cf Waiting for your answer\u2026'],
    ['\u23fa Waiting for permission\u2026'],
    ['\u25cf The list is ready.', '  Waiting for your answer\u2026', '\u273b Worked for 3s'],
  ].entries()) assert.equal(goalComposerHolds(said(...above), at(2, above.length + 1), null), 'free', String(i))
})

test('a hint about the Enter of the composer itself does not hold a line', () => {
  const under = (hint: string, composer: string) => screen(composer).replace('  ? for shortcuts', `  ${hint}`)
  for (const hint of ['enter to interrupt and send \u00b7 ctrl+x then enter to queue', 'backslash (\\) then enter to add a newline']) {
    assert.equal(goalComposerHolds(under(hint, '\u276f\u00a0'), at(2), null), 'free', hint)
    assert.equal(goalComposerHolds(under(hint, '\u276f\u00a0/goal clear'), at(13), '/goal clear'), 'ours', hint)
    assert.equal(goalComposerHolds(under(hint, '\u276f\u00a0please do not'), at(15), '/goal clear'), 'draft', hint)
  }
})

// The box is 40 cells wide here: two go to the prompt and two stay free, so a row holds 36.
test('a sign made of several takes two cells, as Claude Code counts it', () => {
  for (const [line, x] of [
    ['/goal prices \u2714\ufe0f done', 22], ['/goal \u{1f469}\u200d\u{1f4bb} is live', 18], ['/goal \u2705 is live', 18], ['/goal x\u0302 is live', 17],
    ['/goal \u{1f44d}\u{1f3fd} and \u{1f1e9}\u{1f1ea} ok', 20],
  ] as const) {
    const reads = (at_: number) => goalComposerHolds(screen(`\u276f\u00a0${line}`), at(at_), line)
    assert.deepEqual([reads(x - 1), reads(x), reads(x + 1)], ['draft', 'ours', 'draft'], line)
  }
})

const LONG = '/goal Every page of the shop shows the new prices in all three languages'
const LONG_ROWS = ['\u276f\u00a0/goal Every page of the shop shows', '  the new prices in all three', '  languages']

test('only the very words this daemon typed are its own, also when they wrap', () => {
  assert.equal(goalComposerHolds(screen(...LONG_ROWS), at(11, 4), LONG), 'ours')
  assert.equal(goalComposerHolds(screen(...LONG_ROWS), at(11, 4), null), 'draft')
  assert.equal(goalComposerHolds(screen(...LONG_ROWS.slice(0, 2)), at(29, 3), LONG), 'draft', 'its end is missing')
  assert.equal(goalComposerHolds(screen('\u276f\u00a0please do not/goal clear'), at(25), '/goal clear'), 'draft')
  assert.equal(goalComposerHolds(screen('\u276f\u00a0/goal clear please'), at(20), '/goal clear'), 'draft')
  assert.equal(goalComposerHolds(screen('\u276f\u00a0'), at(2), '/goal clear'), 'free')
})

test('one space or one sign more or less, and the words are no longer ours', () => {
  for (const other of ['/goal c lear', '/goal  clear', '/goalclear', 'goal clear', '/goal clear.', '/goal clear\u2026', '/goal\u00a0clear', '/goal Clear', 'r']) {
    assert.equal(goalComposerHolds(screen(`\u276f\u00a0${other}`), at(2 + other.length), '/goal clear'), 'draft', other)
  }
  assert.equal(goalComposerHolds(screen('\u276f\u00a0/goal clear'), at(14), '/goal clear'), 'draft', 'a space behind them')
  assert.equal(goalComposerHolds(screen('\u276f\u00a0/goal it is in C:\\shop\\'), at(26), '/goal it is in C:\\shop\\ '), 'ours', 'and the one of ours')
  assert.equal(goalComposerHolds(screen('\u276f\u00a0/goal it is in C:\\shop\\'), at(25), '/goal it is in C:\\shop\\ '), 'draft', 'which is not there yet')
})

test('our words are ours only with the cursor behind the last of them', () => {
  for (const [x, y] of [[2, 2], [7, 2], [12, 2], [13, 1], [13, 3], [2, 4]] as const) {
    assert.equal(goalComposerHolds(screen('\u276f\u00a0/goal clear'), at(x, y), '/goal clear'), 'draft', `${x} ${y}`)
  }
  assert.equal(goalComposerHolds(screen('\u276f\u00a0/goal clear'), undefined, '/goal clear'), 'draft', 'nobody knows where it is')
  assert.equal(goalComposerHolds(screen('\u276f\u00a0/goal clear\u001b[7m \u001b[27m'), at(0, 9), '/goal clear'), 'ours', 'drawn by an older Claude Code itself')
  assert.equal(goalComposerHolds(screen('\u276f\u00a0/goal \u001b[7mc\u001b[27mlear'), at(8), '/goal clear'), 'draft')
  assert.equal(goalComposerHolds(screen(...LONG_ROWS), at(29, 3), LONG), 'draft')
})

test('a row that ends where its next word had room was ended by somebody', () => {
  assert.equal(goalComposerHolds(screen('\u276f\u00a0/goal', '  clear'), at(7, 3), '/goal clear'), 'draft')
  assert.equal(goalComposerHolds(screen('\u276f\u00a0/goal Every page of the shop', '  shows the new prices in all three', '  languages'), at(11, 4), LONG), 'draft')
  assert.equal(goalComposerHolds(screen(LONG_ROWS[0]!, '', ...LONG_ROWS.slice(1)), at(11, 5), LONG), 'draft', 'an empty row')
  assert.equal(goalComposerHolds(screen(LONG_ROWS[0]!, LONG_ROWS[1]!.slice(1), LONG_ROWS[2]!), at(11, 4), LONG), 'draft')
})

test('the space behind a full row counts in the next one, though nobody sees it', () => {
  const full = '\u276f\u00a0/goal every page of the shop is open'
  const line = (last: string) => `/goal every page of the shop is open and the new price list is live ${last}`
  const reads = (last: string) => goalComposerHolds(screen(full, '  and the new price list is live', `  ${last}`), at(2 + last.length, 4), line(last))
  assert.deepEqual([reads('today'), reads('now')], ['ours', 'draft'])
})

test('a wide letter goes to the next row when only one cell is left', () => {
  const line = `/goal x${'\u4fa1\u683c'.repeat(10)}`
  const reads = (first: number) => {
    const [row, rest] = [line.slice(0, 7 + first), line.slice(7 + first)]
    return goalComposerHolds(screen(`\u276f\u00a0${row}`, `  ${rest}`), at(2 + 2 * rest.length, 3), line)
  }
  assert.deepEqual([reads(14), reads(13)], ['ours', 'draft'])
})

/** A text that is taller than its composer: Claude Code draws its last rows, and how many are out of sight. */
const tall = (...rows: string[]) => screen(...rows).replace(RULE, `\u2500\u2500\u2500 \u2191 3 more ${'\u2500'.repeat(30)}`)

test('a line that is not whole on the screen is never ours: some of its rows, or the sign for a paste', () => {
  const long = `/goal ${'Every page of the shop shows the new prices. '.repeat(20)}`.trim()
  const rows = ['  page of the shop shows the new', '  prices.']
  assert.equal(goalComposerHolds(tall(...rows), at(9, 3), long), 'unread', 'the window is too small to know it')
  assert.equal(goalComposerHolds(tall(...rows), at(9, 3), null), 'draft', 'a long text of a person')
  for (const text of ['[Pasted text #1]', '[Pasted text #1 +39 lines]', '[Pasted text #1] please', '[Image #1]']) {
    for (const ours of [long, '/goal clear', null]) {
      assert.equal(goalComposerHolds(screen(`\u276f\u00a0${text}`), at(2 + text.length), ours), 'draft', text)
      assert.notEqual(goalComposerHolds(question(`\u276f\u00a0${text}`), at(2 + text.length, 13), ours), 'ours asked', text)
    }
  }
})

test('our words further up are not ours when another box, or a menu, is the last thing on the screen', () => {
  const ours = screen('\u276f\u00a0/goal clear')
  assert.equal(goalComposerHolds([ours, RULE, '\u276f\u00a0please do not', RULE].join('\n'), at(15, 6), '/goal clear'), 'draft')
  assert.equal(goalComposerHolds([ours, RULE, ' Which one?', ' \u276f 1. The old one', '   2. The new one', ''].join('\n'), at(1, 7), '/goal clear'), 'question')
  assert.equal(goalComposerHolds([ours, ' Do you want to proceed?', ' \u276f 1. Yes', '   2. No', ' Esc to cancel'].join('\n'), at(13), '/goal clear'), 'question')
})

test('our own words are known with their accents and wide letters, and no other', () => {
  const line = '/goal Cafe\u0301 shows \u201call\u201d \u4fa1\u683c'
  const drawn = (text: string, x: number) => goalComposerHolds(screen(`\u276f\u00a0${text}`), at(x), line)
  assert.equal(drawn('/goal Caf\u00e9 shows \u201call\u201d \u4fa1\u683c', 29), 'ours', 'an accent drawn as one letter')
  assert.equal(drawn('/goal Caf\u00e9 shows \u201call\u201d \u4fa1\u683c', 27), 'draft', 'a wide letter takes two cells')
  for (const other of ['/goal Caf\u00e9 shows \u201call\u201d \u4fa1', '/goal Cafe shows \u201call\u201d \u4fa1\u683c', '/goal Caf\u00e9 shows "all" \u4fa1\u683c']) {
    for (const x of [27, 28, 29]) assert.equal(drawn(other, x), 'draft', other)
  }
})

// ── The pane ─────────────────────────────────────────────────────────────────

const TARGET = { target: 'hoai-7', socketArgs: ['-L', 'own'], source: 'env-session' as const }
/** The plugin (99) runs under Claude Code (50), which has the terminal of the pane whose first process is 42. */
const FAMILY = [
  { pid: 99, tty: 'pts/1', pgid: 50, tpgid: 50 },
  { pid: 50, tty: 'pts/1', pgid: 50, tpgid: 50 },
  { pid: 42, tty: 'pts/1', pgid: 42, tpgid: 50 },
]
/** A tmux with one pane in front; the answers for a pane named by its id come from `panes`. */
function terminal({ family = FAMILY, drawn = screen('\u276f\u00a0') } = {}) {
  const world = { front: '%1', panes: { '%1': '/dev/pts/1:0:0:42:2:2:1', '%2': '/dev/pts/2:0:0:43:2:2:1' } as Record<string, string>, drawn, family, asked: [] as string[][], gone: false }
  const at = openGoalTerminal(TARGET, async (argv) => {
    world.asked.push(argv)
    if (world.gone) throw new Error('no such pane')
    const named = argv[argv.indexOf('-t') + 1]!
    const id = named.startsWith('%') ? named : world.front
    return argv.includes('capture-pane') ? world.drawn : `${id}:${world.panes[id]}\n`
  }, async () => world.family)
  return { world, at, targets: () => world.asked.map((argv) => argv[argv.indexOf('-t') + 1]) }
}

test('the pane of the agent is found once, and from then on every look is at that very pane', async () => {
  const { world, at, targets } = terminal()
  assert.equal(at.pane, null, 'no key goes anywhere before it is proven')
  assert.equal(await at.look(null), 'free')
  assert.deepEqual(at.pane, { ...TARGET, target: '%1' })
  world.front = '%2' // somebody opens another window in the same session
  world.asked.length = 0
  assert.equal(await at.look(null), 'free')
  assert.ok(world.asked.length > 0)
  assert.deepEqual([...new Set(targets())], ['%1'])
  assert.deepEqual(at.pane, { ...TARGET, target: '%1' })
})

test('a pane that is not the agent own is never typed into', async () => {
  const { world, at } = terminal()
  world.front = '%2'
  assert.equal(await at.look(null), 'unread')
  assert.equal(at.pane, null)
  world.front = '%1'
  assert.equal(await at.look(null), 'free', 'and its own is found when it is in front again')
  for (const family of [[], FAMILY.slice(0, 2), FAMILY.map((one) => ({ ...one, tty: 'pts/9' })), FAMILY.map((one) => ({ ...one, tpgid: 42 }))]) {
    const other = terminal({ family })
    assert.equal(await other.at.look(null), 'unread')
    assert.equal(other.at.pane, null)
  }
})

test('a pane that died, or that belongs to another program by now, holds the line', async () => {
  for (const state of ['/dev/pts/1:1:0:42:2:2:1', '/dev/pts/1:0:0:77:2:2:1', '/dev/pts/8:0:0:42:2:2:1', 'nothing one can read']) {
    for (const ours of [null, '/goal clear']) {
      const { world, at } = terminal({ drawn: screen(ours === null ? '\u276f\u00a0' : '\u276f\u00a0/goal clear') })
      world.panes['%1'] = `/dev/pts/1:0:0:42:${ours === null ? 2 : 13}:2:1`
      assert.equal(await at.look(ours), ours === null ? 'free' : 'ours')
      world.panes['%1'] = state.replace(':2:2:1', `:${ours === null ? 2 : 13}:2:1`)
      assert.equal(await at.look(ours), 'unread', state)
    }
  }
})

test('a terminal that does not answer is told apart from an empty composer, and one that is scrolled back has the keys itself', async () => {
  const { world, at } = terminal()
  world.gone = true
  assert.equal(await at.look(null), 'unseen')
  assert.deepEqual(world.asked[0]!.slice(0, 6), ['tmux', '-L', 'own', 'display-message', '-p', '-t'])
  world.gone = false
  world.drawn = screen('\u276f\u00a0please do not')
  world.panes['%1'] = '/dev/pts/1:0:0:42:15:2:1'
  assert.equal(await at.look(null), 'draft')
  world.drawn = screen('\u276f\u00a0')
  world.panes['%1'] = '/dev/pts/1:0:1:42:2:2:1'
  assert.equal(await at.look(null), 'unread')
  world.drawn = question()
  assert.equal(await at.look(null), 'unread', 'a question among the older rows may be answered by now')
  world.panes['%1'] = '/dev/pts/1:0:0:42:2:2:1'
  world.gone = true
  assert.equal(await at.look(null), 'unseen', 'also once its pane is known')
})
