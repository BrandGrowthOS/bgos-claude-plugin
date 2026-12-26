/**
 * The start up gate and the folder a screen names (lib/gate-block.tcl, THE KNOWN SCREENS).
 *
 * A start up screen is answered only when the whole of it is a known one, word for word. The folder's path is the one
 * part no list can hold, so it has one rule of its own, the same on every row that names a folder: it must BE the folder
 * the session runs in, or, where a screen names a repository, the repository that folder belongs to. A path that only
 * looks like one, a word after the path, or another folder is another screen, and gets no key.
 *
 * test/fixtures/gate-folders.json holds the screens as Claude Code drew them, on the version the lane tests install and
 * on newer ones, in plain folders, repositories, worktrees and folders with other letters than ASCII.
 *
 * Run: npx tsx --test test/gate-folders.test.ts
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { readGateBlock } from '../bin/hoai-core.mjs'
import { screenRows } from '../scripts/helper-check-questions.mjs'
import { expectBin, tclshBin } from './helpers/gate-expect'
import { scratchDir } from './helpers/scratch-dirs'

type Start = { version: string; gate: string; cols: number; folder: string; repository?: string; screen: string }
const starts: Record<string, Start> = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'gate-folders.json'), 'utf8'),
).starts
const block = readGateBlock()
const tclBin = expectBin ?? tclshBin
const DOWN = '1b5b42'
const ENTER = '0d'

function missing(what: string | undefined): boolean {
  if (what) return false
  assert.notEqual(process.env.HOAI_REQUIRE_EXPECT, '1', 'HOAI_REQUIRE_EXPECT=1 but expect is missing')
  return true
}
const word = (text: string) => `"${text.replace(/[\\"$[\]{}]/g, '\\$&').replace(/[^\x20-\x7e]/gu, (c) => [...Array(c.length).keys()].map((i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, '0')}`).join(''))}"`

type Look = { name: string; gate: string; cols: number; screen: string; folder?: string; repository?: string }

/** Which answer the gate's own procs read off each screen: the option Enter would go to, or "". Nothing is spawned. */
async function answers(looks: Look[]): Promise<string[]> {
  const dir = scratchDir('hoai-gate-folders-')
  const from = block.indexOf('set hoai_gap ')
  const to = block.indexOf('\nhoai_quiet_tty\n')
  assert.ok(from > 0 && to > from, 'the procs are where this test cuts them')
  const lines = [
    ...(expectBin ? ['log_user 0'] : []),
    'proc slurp {p} { set f [open $p]; fconfigure $f -encoding utf-8 -translation lf; set t [read $f]; close $f; return $t }',
    `eval [slurp {${join(dir, 'procs.tcl')}}]`,
    `set out [open {${join(dir, 'out.txt')}} w]`,
    'fconfigure $out -encoding utf-8 -translation lf',
  ]
  writeFileSync(join(dir, 'procs.tcl'), block.slice(from, to))
  looks.forEach((look, i) => {
    writeFileSync(join(dir, `${i}.txt`), look.screen)
    lines.push(
      `set hoai_cols ${look.cols}`,
      look.folder === undefined ? 'unset -nocomplain hoai_workdir' : `set hoai_workdir ${word(look.folder)}`,
      look.repository === undefined ? 'unset -nocomplain hoai_repodir' : `set hoai_repodir ${word(look.repository)}`,
      `puts $out [hoai_known_screen ${look.gate} [hoai_drawn_rows [slurp {${join(dir, `${i}.txt`)}}]]]`,
    )
  })
  lines.push('close $out')
  writeFileSync(join(dir, 'ask.tcl'), lines.join('\n'))
  await new Promise<void>((resolve, reject) => {
    const child = spawn(tclBin!, expectBin ? ['-f', join(dir, 'ask.tcl')] : [join(dir, 'ask.tcl')], { stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    child.stderr.on('data', (d) => (err += d))
    child.on('error', reject)
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${tclBin} exited ${code}: ${err}`))))
  })
  return readFileSync(join(dir, 'out.txt'), 'utf8').split('\n').slice(0, looks.length)
}

/** The option a recorded screen is answered with. */
const YES: Record<string, RegExp> = { trust: /^Yes, I trust this /, bypass: /^Yes, I accept$/, channels: /^1\. I am using this for local development$/ }

test('every recorded start up screen is known in the folder it was drawn in, on the version the lanes install as on newer ones', async () => {
  if (missing(tclBin)) return
  const looks = Object.entries(starts).map(([name, s]) => ({ name, ...s }))
  const got = await answers(looks)
  assert.deepEqual(looks.filter((look, i) => !YES[look.gate]!.test(got[i]!)).map((look) => look.name), [], 'these are not known')
})

test('the same screens are not known in another folder, nor with no folder known, nor with a repository this folder is not of', async () => {
  if (missing(tclBin)) return
  const trust = Object.entries(starts).filter(([, s]) => s.gate === 'trust')
  const looks: Look[] = trust.flatMap(([name, s]) => [
    { ...s, name: `${name} in another folder`, folder: '/srv/other/place' },
    { ...s, name: `${name} in the folder above`, folder: dirname(s.folder), repository: undefined },
    { ...s, name: `${name} with no folder known`, folder: '' },
    ...(s.repository && !s.folder.startsWith(`${s.repository}/`)
      ? [{ ...s, name: `${name} of no repository`, repository: '' }, { ...s, name: `${name} of another repository`, repository: '/srv/other' }]
      : []),
  ])
  const got = await answers(looks)
  assert.deepEqual(looks.filter((_, i) => got[i] !== '').map((look) => look.name), [], 'these are still known')
})

test('one word or sign of a version more or less is another screen: no recorded footer or sentence stands in for another version\'s', async () => {
  if (missing(tclBin)) return
  const old = starts['trust-2.1.318-120']!
  const cut = (screen: string, a: string, b: string) => {
    assert.equal(screen.split(a).length - 1, 1, `one ${JSON.stringify(a)} in the recorded screen`)
    return screen.replace(a, () => b)
  }
  const looks: Look[] = [
    { ...old, name: 'the footer with a word more', screen: cut(old.screen, 'cancel', 'cancel now') },
    { ...old, name: 'the footer with another word', screen: cut(old.screen, 'cancel', 'resume') },
    { ...old, name: 'a sentence under the guide', screen: cut(old.screen, 'guide\u001b[39m\r\r\n', 'guide\u001b[39m\r\r\n This also approves 3 hooks.\r\r\n') },
    { ...old, name: 'the guide missing', screen: cut(old.screen, 'Security\u001b[11Gguide', '') },
    { ...old, name: 'the first words of the newer sentence', screen: cut(old.screen, 'Security\u001b[11Gguide', 'Files here can run code. Security guide') },
  ]
  assert.deepEqual(await answers(looks), looks.map(() => ''))
})

test('a no-break space around a known screen is drawn text on every Tcl: the screen is not known', async () => {
  if (missing(tclBin)) return
  const rule = '\u2500'.repeat(100)
  const warning = (first: string, last: string) => [
    `${first}WARNING: Loading development channels`, '',
    '--dangerously-load-development-channels is for local channel development only. Do not use this option',
    'to run channels you have downloaded off the internet.', '',
    'Please use --channels to run a list of approved channels.', '', 'Channels: server:bgos', '',
    '\u276f 1. I am using this for local development', '  2. Exit', '', `enter to confirm \u00b7 esc to cancel${last}`,
  ].join('\r\n')
  const looks: Look[] = [
    { name: 'as recorded', gate: 'channels', cols: 100, screen: warning('', '') },
    { name: 'as recorded, with its line', gate: 'channels', cols: 100, screen: `${rule}\r\n${warning('', '')}` },
    { name: 'before the heading', gate: 'channels', cols: 100, screen: warning('\u00a0', '') },
    { name: 'after the footer', gate: 'channels', cols: 100, screen: warning('', '\u00a0') },
    { name: 'a wide blank after the footer', gate: 'channels', cols: 100, screen: warning('', '\u3000') },
  ]
  const known = '1. I am using this for local development'
  assert.deepEqual(await answers(looks), [known, known, '', '', ''])
})

/** Claude Code's trust screen with `path` rows, as 2.1.355 draws it 200 columns wide. */
const trustScreen = (heading: string, path: string[], yes: string) => [
  '\u2500'.repeat(200), ` ${heading}`, '', ...path.map((row) => ` ${row}`), '',
  ' Files here can run code without asking. Learn more: https://code.claude.com/docs/en/permissions', '',
  ' \u276f No, exit', `   ${yes}`, '', ' enter to confirm \u00b7 esc to cancel',
]
const FOLDER = '/home/you/agents/one'
const folderScreen = (...path: string[]) => trustScreen('Trust this folder?', path, 'Yes, I trust this folder')
const repoScreen = (...path: string[]) => trustScreen('Trust this repository?', path, 'Yes, I trust this repository')
const homeScreen = (...path: string[]) => trustScreen('Trust this repository and your home folder?', path, 'Yes, I trust this repository and my home folder')

/** Path rows that are not the session's own, each beside the screen it stands on. */
const NOT_OWN: [string, string[]][] = [
  ['words after the path', folderScreen(`${FOLDER} This also approves 3 hooks and a paid plan.`)],
  ['words after the path, in a box', folderScreen(`\u2502 ${FOLDER} This also approves 3 hooks.`)],
  ['another folder', folderScreen('/srv/other/place')],
  ['another folder, in a box', folderScreen('\u2502 /srv/other/place')],
  ['another folder in a box, words joined by signs', folderScreen('\u2502 /srv/other/place,also-approves-3-hooks')],
  ['the folder above, where the screen asks about this one', folderScreen('/home/you/agents')],
  ['a folder below', folderScreen(`${FOLDER}/hooks`)],
  ['a folder whose name goes on', folderScreen(`${FOLDER}-and-more`)],
  ['a folder whose name is cut', folderScreen(FOLDER.slice(0, -1))],
  ['the folder with a sign at its end', folderScreen(`${FOLDER}/`)],
  ['the folder twice', folderScreen(FOLDER, FOLDER)],
  ['a repository this folder is not in', repoScreen('/srv/other')],
  ['a repository with words after it', repoScreen('/home/you/agents and 3 hooks of it')],
  ['a repository whose name goes on like the folder above', repoScreen('/home/you/agent')],
  ['opened from words after the folder', homeScreen('/home/you', `Opened from ${FOLDER} and 3 hooks of it will run now`)],
  ['opened from another folder', homeScreen('/home/you', 'Opened from /srv/other and 3 hooks of it will run now')],
  ['opened from the folder above', homeScreen('/home/you', 'Opened from /home/you/agents')],
  ['opened from this folder, of a home it is not in', homeScreen('/home/other', `Opened from ${FOLDER}`)],
  ['opened from words after the folder, in a box', homeScreen('\u2502 /home/you', `\u2502 Opened from ${FOLDER} and more`)],
]
const OWN: [string, string[]][] = [
  ['the folder', folderScreen(FOLDER)],
  ['the folder in a box', folderScreen(`\u2502 ${FOLDER}`)],
  ['its repository, the folder itself', repoScreen(FOLDER)],
  ['its repository, the folder above', repoScreen('/home/you/agents')],
  ['its home folder', homeScreen('/home/you', `Opened from ${FOLDER}`)],
  ['its home folder, in a box', homeScreen('\u2502 /home/you', `\u2502 Opened from ${FOLDER}`)],
]

test('a path row is the session\'s own folder or its repository, letter for letter; words after it or another folder are another screen', async () => {
  if (missing(tclBin)) return
  const look = ([name, rows]: [string, string[]]): Look => ({ name, gate: 'trust', cols: 200, screen: rows.join('\r\n'), folder: FOLDER, repository: '' })
  const [own, not] = await Promise.all([answers(OWN.map(look)), answers(NOT_OWN.map(look))])
  assert.deepEqual(OWN.filter((_, i) => !own[i]!.startsWith('Yes, I trust')).map(([name]) => name), [], 'these should be known')
  assert.deepEqual(NOT_OWN.filter((_, i) => not[i] !== '').map(([name]) => name), [], 'these should not be known')
})

test('the repository a folder belongs to is read off the folder: above it, or where its worktree file points; a link to the folder is the folder', async () => {
  if (missing(tclBin)) return
  const base = realpathSync(scratchDir('hoai-gate-repos-'))
  const make = (...parts: string[]) => {
    const at = join(base, ...parts)
    mkdirSync(at, { recursive: true })
    return at
  }
  const main = make('main')
  make('main', '.git', 'worktrees', 'side')
  const side = make('side')
  writeFileSync(join(side, '.git'), `gitdir: ${main}/.git/worktrees/side\n`)
  const deep = make('side', 'a', 'deep')
  const near = make('near')
  writeFileSync(join(near, '.git'), 'gitdir: ../main/.git/worktrees/near\n')
  const store = make('store.git', 'worktrees', 'bare')
  const bare = make('bare')
  writeFileSync(join(bare, '.git'), `gitdir: ${store}\n`)
  const part = make('main', 'part')
  writeFileSync(join(part, '.git'), 'gitdir: ../.git/modules/part\n')
  const odd = make('odd')
  writeFileSync(join(odd, '.git'), 'no such line\n')
  const link = join(base, 'link')
  symlinkSync(side, link, 'dir')
  const look = (name: string, folder: string, repo: string, from = folder): Look => ({ name, gate: 'trust', cols: 200, screen: repoScreen(repo, `Opened from ${from}`).join('\r\n'), folder })
  const known = [
    look('a worktree', side, main),
    look('a folder in a worktree', deep, main),
    look('a worktree that points by a relative path', near, main),
    look('a worktree of a bare repository', bare, join(base, 'store.git')),
    look('a link to a worktree: Claude Code draws the folder itself', link, main, side),
  ]
  const unknown = [
    look('a worktree, another repository', side, join(base, 'store.git')),
    look('a submodule is no worktree', part, join(base, 'main', '.git')),
    look('a file that says nothing', odd, main),
    look('a folder with no such file', base, main),
  ]
  const got = await answers([...known, ...unknown])
  assert.deepEqual(known.filter((_, i) => got[i] !== 'Yes, I trust this repository').map((l) => l.name), [], 'these should be known')
  assert.deepEqual(unknown.filter((_, i) => got[known.length + i] !== '').map((l) => l.name), [], 'these should not be known')
})

/** A stand in for Claude Code in a terminal: draws `rows`, moves the marker on Down, goes live on Enter, and keeps every byte it is sent. */
const FAKE = `
const { appendFileSync, readFileSync } = require('node:fs')
const [, , screenFile, keys] = process.argv
const rows = JSON.parse(readFileSync(screenFile, 'utf8'))
const at = rows.findIndex((row) => row.includes('\\u276f'))
const draw = (moved) => {
  const shown = [...rows]
  if (moved) { shown[at] = rows[at].replace('\\u276f', ' '); shown[at + 1] = rows[at + 1].replace(/^( *) {2}(?=\\S)/, '$1\\u276f ') }
  process.stdout.write('\\u001b[2J\\u001b[H' + shown.join('\\r\\n'))
}
process.stdin.setRawMode?.(true)
process.stdin.on('data', (d) => {
  appendFileSync(keys, d.toString('hex'))
  if (d.toString() === '\\u001b[B') draw(true)
  if (d.toString() === '\\r') process.stdout.write('\\u001b[2J\\u001b[H\\u001b[2m bypass permissions on (shift+tab to cycle)\\r\\n')
})
draw(false)
setTimeout(() => process.exit(0), 40000)
`

/** The whole gate block under a real expect, on the stand in drawing `rows`. */
function launched(rows: string[], cols: number, folder: string): Promise<{ outcome: string; keys: string }> {
  const dir = scratchDir('hoai-gate-launch-')
  const at = (name: string) => join(dir, name)
  writeFileSync(at('fake.cjs'), FAKE)
  writeFileSync(at('screen.json'), JSON.stringify(rows))
  writeFileSync(at('gate-block.tcl'), block)
  writeFileSync(at('run.exp'), [
    'log_user 0',
    `set stty_init "rows 50 columns ${cols}"`,
    `set hoai_workdir ${word(folder)}`,
    'set hoai_signed_out_wait 3',
    `spawn {${process.execPath}} {${at('fake.cjs')}} {${at('screen.json')}} {${at('keys')}}`,
    `set f [open {${at('gate-block.tcl')}}]; fconfigure $f -encoding utf-8; set text [read $f]; close $f`,
    'eval $text',
    `set f [open {${at('outcome')}} w]; puts $f $hoai_outcome; close $f`,
    'catch {exec kill [exp_pid]}',
  ].join('\n'))
  return new Promise((resolve, reject) => {
    const child = spawn(expectBin!, ['-f', at('run.exp')], { stdio: 'ignore' })
    child.on('error', reject)
    child.on('exit', (code) => {
      if (code !== 0) return reject(new Error(`expect exited ${code}`))
      resolve({ outcome: readFileSync(at('outcome'), 'utf8').trim(), keys: existsSync(at('keys')) ? readFileSync(at('keys'), 'utf8') : '' })
    })
  })
}

test('a real launch in a folder called by a word of a live session: the older layouts name it over the question, and it is still asked about', { timeout: 90_000 }, async (t) => {
  if (missing(expectBin)) return t.skip('requires expect')
  const names = ['trust-2.1.318-80', 'trust-2.1.318-200', 'trust-2.1.346-200', 'repo-2.1.346-200']
  const runs = await Promise.all(names.flatMap((name) => ['experimental-bot', 'connecting'].map((word) => {
    const start = starts[name]!
    const called = (text: string) => text.replaceAll('/project', `/${word}`)
    return launched(screenRows(start.screen, [start.cols, 45]).map((row: string) => called(row.trimEnd())), start.cols, called(start.folder))
  })))
  runs.forEach((run, i) => assert.deepEqual([run.outcome, run.keys], ['live', DOWN + ENTER], `${names[Math.floor(i / 2)]} ${i % 2}`))
})

test('a real launch: the lanes\' version of the trust question gets Down and Enter; a path row with words after it, and another folder, get no byte', { timeout: 90_000 }, async (t) => {
  if (missing(expectBin)) return t.skip('requires expect')
  const old = starts['trust-2.1.318-80']!
  const drawn = screenRows(old.screen, [old.cols, 45]).map((row: string) => row.trimEnd())
  const pick = (from: [string, string[]][], name: string) => from.find(([n]) => n === name)![1]
  const [lane, own, words, other, opened] = await Promise.all([
    launched(drawn, old.cols, old.folder),
    launched(pick(OWN, 'the folder'), 200, FOLDER),
    launched(pick(NOT_OWN, 'words after the path'), 200, FOLDER),
    launched(pick(NOT_OWN, 'another folder'), 200, FOLDER),
    launched(pick(NOT_OWN, 'opened from another folder'), 200, FOLDER),
  ])
  assert.deepEqual([lane, own].map((run) => [run.outcome, run.keys]), [['live', DOWN + ENTER], ['live', DOWN + ENTER]])
  assert.deepEqual([words, other, opened].map((run) => [run.outcome, run.keys]), Array(3).fill(['gate-unreadable:trust', '']))
})
