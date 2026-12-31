/**
 * No tracked file names one of our own machines' home folders (board row a633fb9c).
 *
 * The plugin repository is public. At 0.87.4, 173 tracked files outside test/
 * (845 lines; a plain slash-only search found 160 of them) named the home
 * folders of the machines it is built on: lane reports at the root, evidence
 * logs, code comments, two pinned fixture copies, and one proof script that
 * used one as a real default. The tests were exempt then, and by 0.92.89 107 of
 * them named one too, on 1762 lines. scripts/check-home-paths.mjs is the check;
 * this file runs it in the suite, so tests.yml fails the PR that brings one back.
 *
 *  - the real check, on this checkout's tracked files.
 *  - a positive control: a throwaway repository with one planted path in each
 *    form the check covers, which it must find, next to near misses, which it
 *    must not. A check that finds nothing is only worth something if it can
 *    find something.
 *
 * If git cannot see a repository (an unpacked archive), the first case skips
 * with a reason, except under CI, where a missing .git would make it prove
 * nothing.
 *
 * Run: npm test, or npx tsx --test test/no-home-paths.test.ts
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findHomePaths, trackedFiles, NAMES, OWNER_NAMES } from '../scripts/check-home-paths.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

// The names come from the check and the paths are spelled in parts: the check reads this file too.
const mac = (name: string) => ['', 'Users', name].join('/')
const win = (name: string) => ['C:', 'Users', name].join('\\')
const linux = (name: string) => ['', 'home', name].join('/')
const OWNER: string = OWNER_NAMES[0]!
const OTHER: string = OWNER_NAMES[1]!
const CAPITAL = OWNER[0]!.toUpperCase() + OWNER.slice(1)

type Hit = { file: string; line: number; text: string }

test('no tracked file names one of our home folders', (t) => {
  let files: string[]
  try {
    files = trackedFiles(ROOT)
  } catch (error) {
    if (process.env.CI) throw error
    return t.skip(String((error as Error).message))
  }
  assert.ok(files.length > 300, `the listing must cover the repo, got ${files.length} files`)
  const hits: Hit[] = findHomePaths(ROOT)
  assert.deepEqual(
    hits.map((hit) => `${hit.file}:${hit.line}: ${hit.text}`),
    [],
    'a public repository must not name our machines\' home folders: use /Users/user, /home/user or C:\\Users\\user',
  )
})

test('the check finds a planted home folder in every form it covers, and nothing else', () => {
  const repo = mkdtempSync(join(tmpdir(), 'hoai-home-paths-'))
  try {
    const plant = (path: string, text: string) => {
      mkdirSync(dirname(join(repo, path)), { recursive: true })
      writeFileSync(join(repo, path), text)
    }
    // Each form, one per file, on line 2 so the line number is checked too.
    const planted: Record<string, string> = {
      // Every name the check knows, under both home roots.
      ...Object.fromEntries(NAMES.flatMap((name: string, i: number) => [
        [`docs/mac-${i}.md`, `cd ${mac(name)}/lane`],
        [`docs/linux-${i}.md`, `HOME=${linux(name)}.`],
      ])),
      'docs/case.md': `${['', 'USERS', CAPITAL].join('/')}/x`,
      'bin/windows.mjs': `// ${win(OWNER)}\\AppData`,
      'bin/windows-json.json': `{"cwd":"${win(OWNER).replace(/\\/g, '\\\\')}"}`,
      'scripts/linux.py': `seccomp='${linux(OWNER)}/profile.json'`,
      'scripts/linux-root.sh': `cd ${['', 'mnt', 'data', 'home'].join('/')}/agent`,
      'REPORT.md': `ran in ${mac(OWNER)}`,
      // Encoded forms. Claude Code names a project folder by its cwd with every slash a dash.
      'docs/projects-dir.md': `~/.claude/projects/${['', 'Users', OTHER, 'BGOS'].join('-')}/`,
      'docs/projects-dir-linux.md': `~/.claude/projects/${['', 'home', OWNER, 'lane'].join('-')}/x.jsonl`,
      'docs/projects-dir-home.md': `cd ~/.claude/projects/${['', 'Users', OWNER].join('-')}`,
      // A URL query or a file:// link percent encodes the slashes, in either case.
      'docs/url.md': `?cwd=${['', 'Users', OWNER, 'x'].join('%2F')}&y=1`,
      'docs/url-lower.md': `?path=${['', 'home', OWNER].join('%2f')}`,
      // A path built from its segments.
      'scripts/segments.mjs': `const home = join(root, ${['home', OWNER].map((part) => `'${part}'`).join(', ')})`,
      'scripts/segments-double.mjs': `const home = join(root, ${['Users', OTHER].map((part) => `"${part}"`).join(',')})`,
      // The hard floor fixture copies in lib/, the tests and their fixtures count like any other file.
      'lib/hard-floor-fixture.ts': `input: { kind: "path", path: "${mac(OWNER)}/.zshrc" },`,
      'test/fixture.test.ts': `const HOME = '${mac(OWNER)}'`,
      'test/fixtures/cases.json': `{"cwd":"${linux(OWNER)}/agents"}`,
      // In test/ and lib/ the account name alone counts, as a word.
      ...Object.fromEntries(OWNER_NAMES.map((name: string, i: number) => [`test/name-${i}.test.ts`, `Environment=USER=${name}`])),
      'test/name-server.test.ts': `// seen on ${OWNER}-server`,
      'test/name-share.test.ts': `'\\\\nas\\${OWNER}\\x.pdf'`,
      'lib/name-comment.ts': ` * WHY (${OWNER.toUpperCase()}'s rule)`,
    }
    for (const [path, text] of Object.entries(planted)) plant(path, `first line\n${text}\nlast line\n`)
    // Near misses and placeholders: none of these is one of our folders.
    const near = [
      mac('you'), mac('user'), mac(`${OWNER}x`), mac(`${OTHER}a`), win('you'), linux('you'), ['', 'mnt', 'data', 'homes'].join('/'),
      ['', 'Users', 'you', 'BGOS'].join('-'), ['', 'Users', `${OWNER}x`, 'BGOS'].join('-'), `a self-home-${OWNER}al word`,
      ['', 'Users', 'you'].join('%2F'), ['', 'home', `${OTHER}a`].join('%2F'), `'home', 'user'`,
    ].join('\n')
    plant('docs/near.md', `${near}\nUsers ${OWNER}`)
    plant('test/near.test.ts', `${near}\nbac${OWNER}up ${OWNER}1`)
    // A binary file is read too, for a home folder only: its packed bytes spell a short name by chance.
    plant('docs/evidence/run.log', `\u0000\u001b[31m${mac(OWNER)}\u001b[0m`)
    plant('test/fixtures/packed.bin', `\u0000\u001b[31m${mac(OWNER)}\u001b[0m`)
    plant('test/fixtures/chance.bin', `\u0000\u001b/${OWNER}!`)
    const init = spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' })
    assert.equal(init.status, 0, init.stderr)
    const add = spawnSync('git', ['-C', repo, 'add', '-A'], { encoding: 'utf8' })
    assert.equal(add.status, 0, add.stderr)
    // Not tracked, so not this check's to judge: a lane's own BRIEF in its folder.
    plant('BRIEF.md', mac(OWNER))

    const hits: Hit[] = findHomePaths(repo)
    const found = hits.map((hit) => `${hit.file}:${hit.line}`).sort()
    const want = [...Object.keys(planted).map((path) => `${path}:2`), 'docs/evidence/run.log:1', 'test/fixtures/packed.bin:1'].sort()
    assert.deepEqual(found, want)
    for (const hit of hits) assert.ok(hit.text.length > 0, `${hit.file} reports the text it found`)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})
