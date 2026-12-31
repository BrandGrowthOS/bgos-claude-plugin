#!/usr/bin/env node
/**
 * No tracked file names one of our own machines' home folders (board row a633fb9c).
 *
 * This repository is public. Lane reports, evidence logs and code comments had
 * carried the home folders of the machines the plugin is built on: at 0.87.4
 * this check finds 173 tracked files outside test/ (845 lines), where a plain
 * slash-only search found 160. test/no-home-paths.test.ts runs this check in
 * the suite, so a new one fails CI instead of shipping.
 *
 * What counts: a path segment Users/<name> or home/<name> for each account name
 * on our machines, and the shared Linux home root mnt/data/home,
 * with either slash (a Windows path, and the doubled backslash a JSON string
 * writes), a percent encoded slash (%2F, %5C), the dash a Claude Code
 * project folder name puts for every slash (-Users-<name>-repo), or the quotes
 * and comma of a join('Users', '<name>') call, and in any
 * letter case. The names are kept apart from the slashes in
 * this file so the check never spells a hit itself. Use a placeholder instead:
 * /Users/user, /home/user, C:\Users\user.
 *
 * In test/ and lib/ the owner's account name alone counts too, as a word: a
 * fixture's USER=<name>, a \\nas\<name> share, a <name>-server host. Only in
 * text: the packed bytes of a .gz fixture spell a two letter word by chance.
 *
 * Nothing is exempt. Until 0.92.89 all of test/ was, so 107 test files named a
 * real home folder on 1762 lines and this check stayed green.
 *
 * Run: node scripts/check-home-paths.mjs [repo]  (exit 1 and one line per hit)
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// The account names that are a person's or a team's own. In test/ and lib/ each counts as a bare word too.
export const OWNER_NAMES = ['kc', 'fitecho', 'karim', 'leonidus']
// The account names on our machines. Any of them under either home root is ours. The last three are
// ordinary words too (the product, two first names), so they count only as a home folder.
export const NAMES = [...OWNER_NAMES, 'bgos', 'alex', 'mark']
// A slash, a backslash, or either one percent encoded (a URL query, a file:// link).
const SLASH = String.raw`(?:[\\/]|%2F|%5C)+`
// The quotes and comma between two arguments: join(root, 'home', '<name>').
const QUOTE = `['"\`]`
const COMMA = String.raw`${QUOTE}\s*,\s*${QUOTE}`
// A name ends the segment: /Users/<name>x is someone else's folder.
const END = '(?![A-Za-z0-9_-])'
// Claude Code names a project folder by its cwd with every slash a dash
// (~/.claude/projects/-Users-<name>-repo). The dash after the name is that encoding's
// next slash, so here only a letter, digit or underscore makes it someone else's name.
const DASH_END = '(?![A-Za-z0-9_])'

const HOME_FORMS = [
  `${SLASH}(?:Users|home)${SLASH}(?:${NAMES.join('|')})${END}`,
  `${SLASH}mnt${SLASH}data${SLASH}home${END}`,
  `-(?:Users|home)-(?:${NAMES.join('|')})${DASH_END}`,
  `${['', 'mnt', 'data', 'home'].join('-')}${DASH_END}`,
  `${QUOTE}(?:Users|home)${COMMA}(?:${NAMES.join('|')})${QUOTE}`,
]

export const HOME_PATH = new RegExp(HOME_FORMS.join('|'), 'i')
// A letter or digit on either side makes it another word; a dash, a dot or an underscore does not.
const HOME_PATH_OR_NAME = new RegExp([...HOME_FORMS, `(?<![A-Za-z0-9])(?:${OWNER_NAMES.join('|')})(?![A-Za-z0-9])`].join('|'), 'i')
const NAMES_COUNT_IN = ['test/', 'lib/']

/** The tracked files of the repository at root, or throws: a check that cannot list the files proved nothing. */
export function trackedFiles(root) {
  const listing = spawnSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (listing.error || listing.status !== 0) {
    throw new Error(`git cannot list the tracked files of ${root}: ${listing.error?.message ?? listing.stderr.trim()}`)
  }
  return listing.stdout.split('\0').filter(Boolean)
}

/** Every hit in the working tree bytes of the tracked files: { file, line, text }. */
export function findHomePaths(root) {
  const hits = []
  for (const file of trackedFiles(root)) {
    let bytes
    try {
      bytes = readFileSync(join(root, file))
    } catch (error) {
      // A tracked file deleted in the working tree carries nothing; a folder (a submodule) is not text.
      if (error.code === 'ENOENT' || error.code === 'EISDIR') continue
      throw error
    }
    // A NUL byte in the first 8000 bytes is git's own test for a binary file.
    const isText = !bytes.subarray(0, 8000).includes(0)
    const pattern = isText && NAMES_COUNT_IN.some((prefix) => file.startsWith(prefix)) ? HOME_PATH_OR_NAME : HOME_PATH
    // latin1 maps every byte to one character, so a binary log is read too and nothing throws.
    const lines = bytes.toString('latin1').split('\n')
    lines.forEach((text, index) => {
      const match = pattern.exec(text)
      if (!match) return
      const from = Math.max(0, match.index - 40)
      hits.push({ file, line: index + 1, text: text.slice(from, match.index + match[0].length + 40).trim() })
    })
  }
  return hits
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = resolve(process.argv[2] ?? join(fileURLToPath(new URL('.', import.meta.url)), '..'))
  const hits = findHomePaths(root)
  for (const hit of hits) console.log(`${hit.file}:${hit.line}: ${hit.text}`)
  if (hits.length > 0) {
    console.error(`[check-home-paths] ${hits.length} lines name one of our home folders or accounts; use /Users/user, /home/user or C:\\Users\\user`)
    process.exitCode = 1
  } else console.log('[check-home-paths] no tracked file names one of our home folders')
}
