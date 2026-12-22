#!/usr/bin/env node
/**
 * helper-check: does every Helper job still work on the Claude Code installed on this computer?
 *
 * Run it after every Claude Code update, or once a week:
 *
 *   node scripts/helper-check.mjs [--claude <path>] [--only <job,job>] [--scratch <dir>] [--keep] [--verbose]
 *
 * It prints ONE line, "Helper check on Claude Code <version>: N of N pass", or which job failed and why, with
 * the jobs whose words were not found counted apart ("to confirm on a real screen", see words below), and the jobs
 * not run here by design (painting on Windows, see painted below) named apart too. It exits 0 when every job that
 * ran passed, 1 when one failed, 3 when none failed but some words are to confirm, and 2 when there is no Claude
 * Code to check.
 *
 * WHY. The Helper answers or names Claude Code's start up screens, frees an agent from its usage limit
 * screen, notices an expired login and restarts agents. Every one of those jobs reads Claude Code's own
 * words, flags or files. When Claude Code changes one, the job stops working on the next update, and the
 * first sign used to be agents stuck on a screen nobody could answer.
 *
 * HOW. Each job's words are read FROM THE RULE'S OWN SOURCE (lib/gate-block.tcl, lib/limit-screen.mjs,
 * lib/watcher-checkup.mjs, bin/win32-accept-dev-channels.ps1, lib/claude-subscription-status.mjs, and the
 * launcher's own flags from bin/hoai-core.mjs), so the check goes red when either side moves. Then the
 * installed Claude Code is asked for them, in a throwaway folder with no login (scripts/helper-check-claude.mjs):
 *
 *   painted   the screens that need no login are painted for real and given to the gate block's own procs
 *             and main loop: the first run theme, the login method screen behind it, folder trust, the bypass
 *             warning, and a start the Helper pre-seeded. All that start wrote, as it came, is then replayed
 *             through the WHOLE gate block, which must read it as live and signed out within its own wait (the
 *             live job). Not on Windows: there a screen can be painted only in a hidden console that is read and
 *             pressed through PowerShell, which antivirus software stops, so the weekly run on Windows paints
 *             nothing and says so in its line. The Windows key path is proven in CI, by the tests.
 *   printed   a signed out print turn with the launcher's own flags: Claude Code must take every flag and keep
 *             the pinned session. Signed out, it sends nothing.
 *   served    one print turn each, with a login the check made up (in that turn's variables only, never in a
 *             file), whose request a stand in for Claude's API on this computer answers as Claude's API answers
 *             an expired login (the login expired job: both of the Helper's readers must find the login failure)
 *             or a used up five hour limit (the usage limit job: the Helper's watcher must read the limit with
 *             the reset time the stand in gave, and the limit screen's words must be found as for words jobs).
 *             The login change after a usage limit job reads that same refused turn, sent once for both: the
 *             agent's own connector must find the stop in it and give the session one turn on another login
 *             (swapAfterLimitVerdict).
 *             Every other host Claude Code tries goes to a proxy on this computer that refuses it.
 *   read      the Helper's own account read (`claude auth status --json`) on the throwaway folder.
 *   words     the screens only a real account reaches (the dev channels warning, resume from summary, the
 *             usage limit screen) cannot be painted without signing in. For those the rule's words are looked
 *             up in Claude Code's own text, in every encoding it stores text in. Neither answer is proof. Words
 *             being there does not prove the screen is laid out as the rule reads it, and words not found do not
 *             prove the screen lost them: a phrase Claude Code puts together at run time is not in its text as
 *             one piece. So a words job whose words are not found is not a failure but "to confirm on a real
 *             screen", counted apart in the line.
 *   replayed  the account question (asked after the Claude login on this computer changes) needs a real
 *             account too. The gate block answers it: Copy to <login> and continue (the account job), then
 *             Continue on the screen that confirms the copy (the copy job). So the whole block, its main loop and
 *             all, is run on the account screen recorded on a real Claude Code (test/fixtures/gate-paints.json),
 *             with a replayed terminal that moves the marker as the recording does, alone and under an old chat.
 *             Any other pick (Exit Claude Code, Change login, Continue and don't ask again, Go Back) or no answer
 *             fails the job; with the right picks, the words the account rule compares each row with are looked up
 *             as for words jobs.
 *
 * Nothing signs in or reads a credential, and no real account screen is answered: the account rule runs on a
 * recording only, and the served turns carry a login made up by this check, which is nobody's and works nowhere.
 * Once Claude Code has said its version, the login status of a throwaway folder is read FIRST, and no screen is
 * painted and no print turn sent unless it reads signed out, of any kind of login. A failed job's reason never
 * shows the user's folders: the home folder and the user name are masked. The only key
 * the check sends to a Claude Code is one Enter on the first run theme picker, and only when the gate block
 * itself names the screen so. A job that could not run is a failure with its reason, never a pass.
 */

import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { supportsSafeAuthStatus } from '../lib/claude-subscription-status.mjs'
import { parseTranscriptTail } from '../lib/watcher-checkup.mjs'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

// -- the jobs -------------------------------------------------------------------------------------------

/** Every Helper job this check covers, in the order the line names them. */
export const JOBS = Object.freeze([
  { id: 'theme', title: 'start screen: first run theme', how: 'painted' },
  { id: 'login', title: 'start screen: login method', how: 'painted' },
  { id: 'account', title: 'start screen: account question', how: 'replayed' },
  { id: 'copy', title: 'start screen: confirm the copy', how: 'replayed' },
  { id: 'trust', title: 'start screen: folder trust', how: 'painted' },
  { id: 'bypass', title: 'start screen: bypass warning', how: 'painted' },
  { id: 'channels', title: 'start screen: dev channels warning', how: 'words' },
  { id: 'resume', title: 'start screen: resume from summary', how: 'words' },
  { id: 'live', title: 'start screen: live and signed out', how: 'painted' },
  { id: 'limit', title: 'usage limit screen', how: 'served' },
  { id: 'swap', title: 'login change after a usage limit', how: 'served' },
  { id: 'expired', title: 'login expired', how: 'served' },
  { id: 'flags', title: 'restart: launch flags', how: 'printed' },
  { id: 'preseed', title: 'restart: first run answers', how: 'painted' },
  { id: 'status', title: 'restart: account read', how: 'read' },
])

/** Well past any wait the block could mean: what Claude Code says about the login by then, it says. */
const LATE_MS = 20_000

/** The login the served turns carry: made up by this check, it is nobody's and works nowhere. */
const MADE_UP_LOGIN = 'made-up-by-the-helper-check'

/**
 * The paints: which throwaway state, which steps, which screen each job reads, and which job reads ALL the output
 * as it came instead (`stream`: the live job, which replays the block's own wait on it, see streamReplay). 'after:N'
 * reads on until N ms have surely passed since the screen before it (see runSteps).
 */
const SCENES = Object.freeze([
  { name: 'first-run', steps: ['read', 'enter', 'read'], screens: { theme: 0, login: 1 } },
  { name: 'trust', steps: ['read'], screens: { trust: 0 } },
  { name: 'bypass', steps: ['read'], screens: { bypass: 0 } },
  { name: 'preseed', steps: ['read', `after:${LATE_MS}`], screens: { preseed: 0 }, stream: ['live'] },
])

/** Why the weekly run on Windows paints nothing. */
export const WINDOWS_NOT_PAINTED =
  'not run on Windows by design: painting these screens needs a hidden console that the check reads and presses through PowerShell, and antivirus software stops that; they are proven on Mac and Linux, and in CI (where the Windows key path runs)'

const ok = (why = '') => ({ ok: true, why })
const bad = (why) => ({ ok: false, why })
/** Not run here by design: neither a pass nor a failure, and said in the line. */
const notRun = (why) => ({ ok: false, skipped: true, why })
/** Not a pass and not a failure: only a real screen can tell (a words job whose words were not found). */
const toConfirm = (why) => ({ ok: false, confirm: true, why })
const clip = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 3)}...` : t
}

// -- a regex as the literal words it cannot match without -------------------------------------------------

const SEP = 'sep'

function cannot(source, what) {
  return new Error(`helper-check cannot read ${what} in /${source}/`)
}

/**
 * The literal pieces a regex cannot match without, each as its spellings: /[Ee]nter to confirm/ is
 * [['Enter to confirm', 'enter to confirm']]. A wildcard, a class such as \s, an optional or repeated piece,
 * or a group holding one of those splits the words. Pieces with fewer than three letters or digits say
 * nothing and are dropped. Anything this reader does not understand (a lookaround, a backreference, a
 * negated class) is refused with an error, so a rule is never checked on fewer words than it needs.
 * @param {string} source
 * @returns {string[][]}
 */
export function regexFragments(source) {
  const p = { s: String(source), i: 0 }
  const alts = parseAlternatives(p, false)
  if (p.i < p.s.length) throw cannot(source, 'an unmatched ")"')
  if (alts.length === 1) return fold(alts[0], source)
  const each = alts.map((seq) => fold(seq, source))
  if (each.every((f) => f.length === 1)) return [dedupe(each.flatMap((f) => f[0]))]
  throw cannot(source, 'a choice between whole phrases')
}

function parseAlternatives(p, inGroup) {
  const alts = []
  for (;;) {
    alts.push(parseSequence(p))
    if (p.s[p.i] === '|') {
      p.i += 1
      continue
    }
    break
  }
  if (inGroup) {
    if (p.s[p.i] !== ')') throw cannot(p.s, 'a group with no ")"')
    p.i += 1
  }
  return alts
}

function parseSequence(p) {
  const items = []
  while (p.i < p.s.length && p.s[p.i] !== '|' && p.s[p.i] !== ')') {
    let item = parseAtom(p)
    if (quantifier(p)) item = SEP
    if (item !== null) items.push(item)
  }
  return items
}

function quantifier(p) {
  const s = p.s
  let q = false
  if ('*+?'.includes(s[p.i])) {
    p.i += 1
    q = true
  } else if (s[p.i] === '{') {
    const m = /^\{\d*,?\d*\}/.exec(s.slice(p.i))
    if (!m) throw cannot(s, 'a "{" that is not a count')
    p.i += m[0].length
    q = true
  }
  if (q && (s[p.i] === '?' || s[p.i] === '+')) p.i += 1
  return q
}

function parseAtom(p) {
  const s = p.s
  const c = s[p.i]
  if (c === '\\') {
    const e = s[p.i + 1]
    p.i += 2
    if (e === 'b' || e === 'B') return null
    if ('sSdDwWnrtfv'.includes(e)) return SEP
    if (e === 'u') {
      const hex = s.slice(p.i, p.i + 4)
      p.i += 4
      return { alts: [String.fromCharCode(parseInt(hex, 16))] }
    }
    if (e === 'x') {
      const hex = s.slice(p.i, p.i + 2)
      p.i += 2
      return { alts: [String.fromCharCode(parseInt(hex, 16))] }
    }
    if (/[1-9]/.test(e)) throw cannot(s, 'a backreference')
    if (e === 'p' || e === 'P') {
      const m = /^\{[^}]*\}/.exec(s.slice(p.i))
      if (m) p.i += m[0].length
      return SEP
    }
    return { alts: [e] }
  }
  if (c === '^' || c === '$') {
    p.i += 1
    return null
  }
  if (c === '.') {
    p.i += 1
    return SEP
  }
  if (c === '[') return parseClass(p)
  if (c === '(') {
    if (s.startsWith('(?:', p.i)) p.i += 3
    else if (s[p.i + 1] === '?') throw cannot(s, 'a lookaround or a named group')
    else p.i += 1
    const alts = parseAlternatives(p, true)
    if (alts.some((seq) => seq.includes(SEP))) return SEP
    return { alts: dedupe(alts.flatMap((seq) => product(seq, s))) }
  }
  if ('*+?{'.includes(c)) throw cannot(s, `a "${c}" with nothing before it`)
  p.i += 1
  return { alts: [c] }
}

function parseClass(p) {
  const s = p.s
  p.i += 1
  if (s[p.i] === '^') throw cannot(s, 'a negated class')
  const chars = []
  let wide = false
  while (p.i < s.length && s[p.i] !== ']') {
    if (s[p.i] === '\\') {
      const e = s[p.i + 1]
      p.i += 2
      if ('sSdDwW'.includes(e)) wide = true
      else if (e === 'u') {
        chars.push(String.fromCharCode(parseInt(s.slice(p.i, p.i + 4), 16)))
        p.i += 4
      } else if (e === 'x') {
        chars.push(String.fromCharCode(parseInt(s.slice(p.i, p.i + 2), 16)))
        p.i += 2
      } else chars.push(e)
      continue
    }
    if (s[p.i + 1] === '-' && s[p.i + 2] !== undefined && s[p.i + 2] !== ']') {
      wide = true
      p.i += 3
      continue
    }
    chars.push(s[p.i])
    p.i += 1
  }
  if (s[p.i] !== ']') throw cannot(s, 'a class with no "]"')
  p.i += 1
  return wide || chars.length > 4 ? SEP : { alts: dedupe(chars) }
}

function product(seq, source) {
  let cur = ['']
  for (const item of seq) {
    if (item === SEP) throw cannot(source, 'a wildcard inside a choice')
    cur = cur.flatMap((a) => item.alts.map((b) => a + b))
    if (cur.length > 64) throw cannot(source, 'more than 64 spellings')
  }
  return cur
}

function fold(seq, source) {
  const fragments = []
  let cur = ['']
  const push = () => {
    const alts = dedupe(cur.map((a) => a.trim()))
    if (Math.max(...alts.map((a) => a.replace(/[^\p{L}\p{N}]/gu, '').length)) >= 3) fragments.push(alts)
    cur = ['']
  }
  for (const item of seq) {
    if (item === SEP) {
      push()
      continue
    }
    cur = cur.flatMap((a) => item.alts.map((b) => a + b))
    if (cur.length > 64) throw cannot(source, 'more than 64 spellings')
  }
  push()
  return fragments
}

function dedupe(list) {
  return [...new Set(list)]
}

// -- each rule's words, read from the rule ------------------------------------------------------------

/** The text between the braces that open at `open` (Tcl's own rule: only a backslash escapes a brace). */
function braceBody(text, open) {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    const c = text[i]
    if (c === '\\') {
      i += 1
      continue
    }
    if (c === '{') depth += 1
    else if (c === '}') {
      depth -= 1
      if (depth === 0) return text.slice(open + 1, i)
    }
  }
  throw new Error('the gate block\'s main loop has no closing brace')
}

/** The gate block's main loop: the body of the `expect` that every launch runs, as the file has it. */
export function mainLoop(block) {
  const w = block.indexOf('while {$hoai_outcome eq ""} {')
  const e = w < 0 ? -1 : block.indexOf('expect {', w)
  if (e < 0) throw new Error('the gate block has no main loop')
  return braceBody(block, e + 'expect '.length)
}

/** Top level `set name "value"` and `set name {value}` of a Tcl file. */
function tclVars(block) {
  const vars = {}
  for (const m of block.matchAll(/^set (\w+) (?:"((?:[^"\\]|\\.)*)"|\{(.*)\})\s*$/gm)) {
    vars[m[1]] = m[2] !== undefined ? { raw: m[2], quoted: true } : { raw: m[3], quoted: false }
  }
  return vars
}

/** Tcl's substitution of a double quoted word: variables and backslashes. */
function tclSubst(raw, vars, overrides) {
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]
    if (c === '\\') {
      const e = raw[i + 1]
      i += 1
      out += e === 'n' ? '\n' : e === 't' ? '\t' : e === 'r' ? '\r' : e
      continue
    }
    if (c === '$') {
      const m = /^\$(?:\{(\w+)\}|(\w+))/.exec(raw.slice(i))
      if (!m) {
        out += c
        continue
      }
      const name = m[1] ?? m[2]
      i += m[0].length - 1
      if (name in overrides) out += overrides[name]
      else if (vars[name]) out += vars[name].quoted ? tclSubst(vars[name].raw, vars, overrides) : vars[name].raw
      else throw new Error(`the gate block uses $${name}, which it never sets`)
      continue
    }
    out += c
  }
  return out
}

/**
 * The words of Tcl text as Tcl splits them, with nothing substituted: a {braced} or "quoted" word comes without its
 * braces or quotes, and a bare word keeps a [command] whole.
 * @returns {{ text: string, quoted: boolean, braced: boolean }[]}
 */
function tclWords(text) {
  const words = []
  let i = 0
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) i += 1
    if (i >= text.length) break
    if (text[i] === '{') {
      const body = braceBody(text, i)
      words.push({ text: body, quoted: false, braced: true })
      i += body.length + 2
      continue
    }
    if (text[i] === '"') {
      let j = i + 1
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1
      words.push({ text: text.slice(i + 1, j), quoted: true, braced: false })
      i = j + 1
      continue
    }
    let j = i
    let depth = 0
    while (j < text.length && (depth > 0 || !/\s/.test(text[j]))) {
      if (text[j] === '\\') j += 1
      else if (text[j] === '[') depth += 1
      else if (text[j] === ']') depth -= 1
      j += 1
    }
    words.push({ text: text.slice(i, j), quoted: false, braced: false })
    i = j
  }
  return words
}

/**
 * The gate block's screens, read from its main loop in lib/gate-block.tcl, as regex text with its gap between words
 * read as one space: the screens it refuses, the ones it answers by an option's word (with the word only the
 * wanted option carries, and the one only the declining option carries), the account screen and the screen that
 * confirms its copy (both answered by the account rule), and the words it hands to hoai_saw_live as a live
 * session. Then the signed out phrase as Tcl text, and how long the block waits for it.
 */
export function readGateRules(block) {
  const vars = tclVars(block)
  const pattern = (word) => (word.quoted ? tclSubst(word.text, vars, { hoai_gap: ' ' }) : word.text)
  const refuse = {}
  const answer = {}
  const live = []
  let account = null
  let copy = null
  const loop = tclWords(mainLoop(block))
  for (let i = 0; i < loop.length; i++) {
    if (loop[i].text !== '-re' || loop[i].quoted || loop[i].braced || !loop[i + 2]) continue
    const re = pattern(loop[i + 1])
    const body = tclWords(loop[i + 2].text).map((w) => w.text)
    i += 2
    if (body[0] === 'hoai_saw_live' && body.length === 1) live.push(re)
    else if (body[0] === 'hoai_refuse') refuse[body[1]] = re
    else if (body[0] === 'hoai_answer' && body[2] === '$expect_out(0,string)' && body[1] === 'account') account = re
    else if (body[0] === 'hoai_answer' && body[2] === '$expect_out(0,string)' && body[1] === 'copy') copy = re
    else if (body[0] === 'hoai_answer' && body[2] === '$expect_out(1,string)') answer[body[1]] = { pattern: re, want: body[3], avoid: body[4] }
  }
  for (const gate of ['login', 'theme']) if (!refuse[gate]) throw new Error(`the gate block has no rule that refuses the ${gate} screen`)
  for (const gate of ['trust', 'bypass', 'channels', 'resume']) if (!answer[gate]) throw new Error(`the gate block has no rule that answers the ${gate} screen`)
  if (!account) throw new Error('the gate block has no rule that answers the account screen (hoai_answer account)')
  if (!copy) throw new Error('the gate block has no rule that answers the screen that confirms the copy (hoai_answer copy)')
  if (!live.length) throw new Error('the gate block has no rule that hands a live session to hoai_saw_live')
  const signedOut = /regexp\s+"(Not[^"]*)"\s+\$hoai_seen/.exec(block)
  if (!signedOut) throw new Error('the gate block has no signed out phrase')
  // The phrase as Tcl writes it, and as a regex with its gaps between words put in.
  return { refuse, answer, account, copy, live, signedOut: signedOut[1], signedOutPattern: tclSubst(signedOut[1], vars, {}) }
}

/** The body of `proc name {args} {body}` in a Tcl file. */
function procBody(block, name) {
  const at = block.indexOf(`proc ${name} {`)
  if (at < 0) throw new Error(`the gate block has no proc ${name}`)
  const args = at + `proc ${name} `.length
  return braceBody(block, block.indexOf('{', args + braceBody(block, args).length + 2))
}

/** The words of a double quoted Tcl word, cut where Tcl puts in a variable, a command's result or a line break. */
function tclQuotedFragments(raw) {
  const pieces = ['']
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]
    if (c === '\\') {
      const e = raw[i + 1]
      if (e === 'u' || e === 'x') {
        const hex = /^[0-9a-fA-F]+/.exec(raw.slice(i + 2, i + (e === 'u' ? 6 : 4)))?.[0] ?? ''
        pieces[pieces.length - 1] += String.fromCharCode(parseInt(hex || '0', 16))
        i += 1 + hex.length
      } else if ('nrtv'.includes(e)) {
        pieces.push('')
        i += 1
      } else {
        pieces[pieces.length - 1] += e
        i += 1
      }
      continue
    }
    const variable = c === '$' ? /^\$(?:\{\w+\}|\w+(?:\([^)]*\))?)/.exec(raw.slice(i)) : null
    if (variable) {
      pieces.push('')
      i += variable[0].length - 1
      continue
    }
    if (c === '[') {
      let depth = 0
      let j = i
      for (; j < raw.length; j++) {
        if (raw[j] === '[') depth += 1
        else if (raw[j] === ']' && --depth === 0) break
      }
      pieces.push('')
      i = j
      continue
    }
    pieces[pieces.length - 1] += c
  }
  return pieces.map((p) => p.trim()).filter((p) => p.replace(/[^\p{L}\p{N}]/gu, '').length >= 3).map((p) => [p])
}

/**
 * Every word the account rule needs to see on one of its screens: its main loop words for the screen (`account`,
 * or `copy`, the screen that confirms the copy), and each word that screen's row reader (hoai_account_read,
 * hoai_confirm_read) compares a row with, from its quoted words and its regexes.
 */
function accountRuleWords(block, gate, screen) {
  const out = [...regexFragments(gate[screen])]
  const code = procBody(block, screen === 'account' ? 'hoai_account_read' : 'hoai_confirm_read').split('\n').filter((line) => !/^\s*#/.test(line)).join('\n')
  for (const m of code.matchAll(/"((?:[^"\\]|\\.)*)"/g)) out.push(...tclQuotedFragments(m[1]))
  for (const m of code.matchAll(/\b(?:regexp|regsub)(?:\s+-\w+)*\s+(?:--\s+)?\{/g)) out.push(...regexFragments(braceBody(code, m.index + m[0].length - 1)))
  const seen = new Set()
  return out.filter((f) => {
    const key = f.join('\u0000')
    return !seen.has(key) && seen.add(key)
  })
}

/** lib/limit-screen.mjs's four regexes, as their source text. */
export function readLimitRules(src) {
  const out = {}
  for (const name of ['LIMIT_LINE_RE', 'TITLE_RE', 'FOOTER_RE', 'SAFE_CHOICE_RE']) {
    const m = new RegExp(`const ${name} = /((?:[^/\\\\\\n]|\\\\.)+)/[a-z]*`).exec(src)
    if (!m) throw new Error(`lib/limit-screen.mjs has no ${name}`)
    out[name] = m[1]
  }
  return out
}

/** The transcript envelope lib/watcher-checkup.mjs reads: the error kinds it takes, and where the reset is. */
export function readEnvelopeWords(src) {
  const kinds = dedupe([...src.matchAll(/entry\.error !== '([a-z_]+)'/g)].map((m) => m[1]))
  const at = src.indexOf('function limitResetsAtMs(')
  const reset = at < 0 ? null : /entry\.(\w+)\.(\w+)\.(\w+)/.exec(src.slice(at))
  if (kinds.length === 0) throw new Error('lib/watcher-checkup.mjs takes no error kind')
  if (!reset) throw new Error('lib/watcher-checkup.mjs reads no limit reset time')
  return { kinds, resetPath: reset.slice(1, 4) }
}

/** The words bin/win32-accept-dev-channels.ps1 waits for before its one Enter. */
export function readWin32Marker(src) {
  const m = /\[string\]\$Marker\s*=\s*'([^']+)'/.exec(src)
  if (!m) throw new Error('bin/win32-accept-dev-channels.ps1 has no marker')
  return m[1]
}

/** The keys lib/claude-subscription-status.mjs reads from `claude auth status --json`. */
export function readStatusKeys(src) {
  const at = src.indexOf('export function subscriptionSignedIn(')
  const end = at < 0 ? -1 : src.indexOf('\n}\n', at)
  if (end < 0) throw new Error('lib/claude-subscription-status.mjs has no subscriptionSignedIn')
  const keys = dedupe([...src.slice(at, end).matchAll(/status\?\.(\w+)/g)].map((m) => m[1]))
  if (keys.length === 0) throw new Error('subscriptionSignedIn reads no key')
  return keys
}

/**
 * Each job's words, with every piece its rule cannot match without: the words jobs, and the replayed jobs (the
 * account question and the copy), whose words are looked up once the replay passed.
 */
export function wordsJobs(sources) {
  const gate = readGateRules(sources.block)
  const limit = readLimitRules(sources.limitScreen)
  const envelope = readEnvelopeWords(sources.watcherCheckup)
  const answered = (g) => [...regexFragments(g.pattern), [g.want], [g.avoid]]
  // The limit job's error kind. The login kind is proven by the login expired job, on a real transcript.
  const limitKinds = envelope.kinds.filter((k) => /limit/.test(k))
  if (limitKinds.length === 0) throw new Error('lib/watcher-checkup.mjs takes no usage limit error kind')
  return [
    { id: 'account', fragments: accountRuleWords(sources.block, gate, 'account') },
    { id: 'copy', fragments: accountRuleWords(sources.block, gate, 'copy') },
    { id: 'channels', fragments: [...answered(gate.answer.channels), [readWin32Marker(sources.win32Gate)]] },
    { id: 'resume', fragments: answered(gate.answer.resume) },
    {
      id: 'limit',
      fragments: [
        ...regexFragments(limit.LIMIT_LINE_RE),
        ...regexFragments(limit.TITLE_RE),
        ...regexFragments(limit.FOOTER_RE),
        ...regexFragments(limit.SAFE_CHOICE_RE),
        ...limitKinds.map((k) => [k]),
        ...envelope.resetPath.map((k) => [k]),
      ],
    },
  ]
}

// -- finding words in Claude Code's text ----------------------------------------------------------------

/** The bytes a string may be stored as: UTF-8, Latin-1, UTF-16, and a JS \u escape in source text. */
function spellings(s) {
  const out = [Buffer.from(s, 'utf8'), Buffer.from(s, 'utf16le')]
  if ([...s].every((ch) => ch.charCodeAt(0) <= 0xff)) out.push(Buffer.from(s, 'latin1'))
  if (/[^\x00-\x7f]/.test(s)) {
    out.push(Buffer.from(s.replace(/[^\x00-\x7f]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`), 'utf8'))
  }
  return out
}

/** Does Claude Code's text hold any of these spellings of one piece? */
export function textHas(buf, alternatives) {
  return alternatives.some((alt) => spellings(alt).some((needle) => buf.indexOf(needle) >= 0))
}

/** The pieces of a rule that Claude Code's text does not hold, each by its first spelling. */
export function missingWords(buf, fragments) {
  return fragments.filter((f) => !textHas(buf, f)).map((f) => f[0])
}

// -- the gate block, run on painted screens -------------------------------------------------------------

/** `s` as a double quoted Tcl word that Tcl reads back exactly: anything but plain ASCII is written \uXXXX. */
function tclString(s) {
  let out = '"'
  for (let i = 0; i < String(s).length; i++) {
    const code = String(s).charCodeAt(i)
    const ch = String(s)[i]
    out += code >= 0x20 && code <= 0x7e && !'\\"$[]'.includes(ch) ? ch : `\\u${code.toString(16).padStart(4, '0')}`
  }
  return `${out}"`
}

/**
 * A terminal replayed in place of expect, in plain Tcl, so the gate block's own procs and main loop run as they are,
 * with no Claude Code: what is painted comes from a queue of timed paints, every key the block sends is noted
 * (hoai_term_on_key may answer it), and the clock is the replay's own, so a wait of seconds takes none. Its expect
 * takes the forms the block uses: -timeout, -nocase, -re, timeout and eof, the action run where expect was called,
 * exp_continue, and a return in an action that returns from the caller. Each replay runs in an interpreter of its
 * own, which holds nothing else (under the expect program too: a new interpreter has no expect commands).
 */
const REPLAYED_TERMINAL = String.raw`
set hoai_now 1000000000
set hoai_term_buf ""
set hoai_term_queue {}
set hoai_term_ended 0
set hoai_term_closed 0
set hoai_term_keys {}
set hoai_term_steps 0
rename clock hoai_real_clock
proc clock {what args} {
  if {$what eq "seconds"} { return [expr {$::hoai_now / 1000}] }
  if {$what eq "milliseconds"} { return $::hoai_now }
  return [hoai_real_clock $what {*}$args]
}
proc hoai_term_at {after kind text} {
  lappend ::hoai_term_queue [list [expr {$::hoai_now + $after}] $kind $text]
  set ::hoai_term_queue [lsort -integer -index 0 $::hoai_term_queue]
}
proc hoai_term_paint {after text} { hoai_term_at $after paint $text }
proc hoai_term_end {after} { hoai_term_at $after end "" }
proc hoai_term_due {} {
  while {[llength $::hoai_term_queue] && [lindex $::hoai_term_queue 0 0] <= $::hoai_now} {
    lassign [lindex $::hoai_term_queue 0] at kind text
    set ::hoai_term_queue [lrange $::hoai_term_queue 1 end]
    if {$kind eq "end"} { set ::hoai_term_ended 1 } else { append ::hoai_term_buf $text }
  }
}
proc hoai_term_on_key {key} {}
proc log_user {args} {}
proc match_max {args} {}
proc expect_user {args} {}
proc stty {args} { error "the replay has no terminal" }
proc sleep {seconds} { set ::hoai_now [expr {$::hoai_now + round($seconds * 1000)}] }
proc exp_continue {args} { return -code 5 [expr {"-continue_timer" in $args}] }
proc send {args} {
  if {$::hoai_term_closed} { error "send: claude has ended" }
  foreach tok [regexp -all -inline -- {\x1b\[[A-D]|.} [lindex $args end]] {
    if {$tok eq "\x1b\[A"} {
      set key up
    } elseif {$tok eq "\x1b\[B"} {
      set key down
    } elseif {$tok eq "\r"} {
      set key enter
    } else {
      set key other:[format %x [scan $tok %c]]
    }
    lappend ::hoai_term_keys $key
    hoai_term_on_key $key
  }
}
proc expect {args} {
  upvar 1 expect_out out
  if {[llength $args] == 1} { set args [lindex $args 0] }
  set wait ""
  set cases {}
  set nocase 0
  for {set i 0} {$i < [llength $args]} {incr i} {
    set word [lindex $args $i]
    switch -- $word {
      -timeout { set wait [uplevel 1 [list subst -nocommands -nobackslashes [lindex $args [incr i]]]] }
      -nocase { set nocase 1 }
      -re {
        set pattern [uplevel 1 [list subst -nocommands -nobackslashes [lindex $args [incr i]]]]
        lappend cases [list re $pattern $nocase [lindex $args [incr i]]]
        set nocase 0
      }
      timeout - eof { lappend cases [list $word "" 0 [lindex $args [incr i]]] }
      default { error "the replayed terminal does not know the expect word \"$word\"" }
    }
  }
  if {$wait eq ""} { set wait [uplevel 1 {if {[info exists timeout]} { set timeout } else { set ::timeout }}] }
  if {$::hoai_term_closed} { error "expect: claude has ended" }
  set until [expr {$::hoai_now + round($wait * 1000)}]
  while {1} {
    if {[incr ::hoai_term_steps] > 100000} { error "the replay ran away" }
    hoai_term_due
    set kind ""
    set action ""
    foreach case $cases {
      lassign $case k pattern nc body
      if {$k ne "re"} { continue }
      if {$nc} {
        set hit [regexp -nocase -indices -- $pattern $::hoai_term_buf all one]
      } else {
        set hit [regexp -indices -- $pattern $::hoai_term_buf all one]
      }
      if {!$hit} { continue }
      set end [lindex $all 1]
      set out(0,string) [string range $::hoai_term_buf [lindex $all 0] $end]
      set out(1,string) [string range $::hoai_term_buf [lindex $one 0] [lindex $one 1]]
      set out(buffer) [string range $::hoai_term_buf 0 $end]
      set ::hoai_term_buf [string range $::hoai_term_buf [expr {$end + 1}] end]
      set kind re
      set action $body
      break
    }
    if {$kind eq ""} {
      set next [lindex $::hoai_term_queue 0 0]
      if {$next ne "" && $next <= $until} {
        if {$next > $::hoai_now} { set ::hoai_now $next }
        continue
      }
      if {$::hoai_term_ended} {
        set kind eof
        set out(buffer) $::hoai_term_buf
        set ::hoai_term_buf ""
        set ::hoai_term_closed 1
      } else {
        set kind timeout
        if {$until > $::hoai_now} { set ::hoai_now $until }
      }
      foreach case $cases { if {[lindex $case 0] eq $kind} { set action [lindex $case 3] } }
    }
    set code [catch {uplevel 1 $action} result options]
    if {$code == 5} {
      if {!$result} { set until [expr {$::hoai_now + round($wait * 1000)}] }
      continue
    }
    if {$code == 1} { return -options $options $result }
    if {$code == 2} { return -code return $result }
    return -code $code $result
  }
}
`

/**
 * hoai_check: which of the main loop's rules takes a screen first, in the order expect tries them, and what follows.
 * A live word goes to the block's own hoai_saw_live, on what expect had read up to that word and with the rest of
 * the screen still to come, as the main loop hands it over: it reads the rest of the frame, and what it keeps is
 * what the block's signed out check reads.
 */
const DRIVER = String.raw`
proc hoai_check_rules {} {
  set rules {}
  set nocase 0
  set items [lrange $::hoai_check_loop 0 end]
  for {set i 0} {$i < [llength $items]} {incr i} {
    set w [lindex $items $i]
    if {$w eq "-nocase"} { set nocase 1; continue }
    if {$w eq "-re"} {
      set pat [uplevel #0 [list subst -nocommands -nobackslashes [lindex $items [incr i]]]]
      lappend rules [list $nocase $pat [lindex $items [incr i]]]
    } else {
      incr i
    }
    set nocase 0
  }
  return $rules
}
proc hoai_check {text} {
  set first none; set gate -; set readable -; set selected -; set number -; set order -; set signedout -
  foreach rule [hoai_check_rules] {
    lassign $rule nocase pat body
    if {$nocase} {
      set hit [regexp -nocase -indices -- $pat $text all one]
    } else {
      set hit [regexp -indices -- $pat $text all one]
    }
    if {!$hit} { continue }
    set group [string range $text [lindex $one 0] [lindex $one 1]]
    switch -- [lindex $body 0] {
      hoai_saw_live {
        set ::expect_out(buffer) [string range $text 0 [lindex $all 1]]
        set ::expect_out(0,string) [string range $text [lindex $all 0] [lindex $all 1]]
        set ::hoai_term_buf [string range $text [expr {[lindex $all 1] + 1}] end]
        hoai_saw_live
        if {$::hoai_outcome eq "live"} {
          set first live
          set signedout [regexp -- $::hoai_check_signed_out $::hoai_seen]
        } else {
          set first other
        }
      }
      hoai_refuse { set first refuse; set gate [lindex $body 1] }
      hoai_answer {
        set first answer; set gate [lindex $body 1]
        if {$gate ni {account copy}} {
          set want [lindex $body 3]; set avoid [lindex $body 4]
          set readable [expr {[string first $want $group] >= 0 && [string first $avoid $group] >= 0}]
          set selected [hoai_selected $group $want $avoid]
          set number [hoai_option_number $group $want $avoid]
          if {$number eq ""} { set number - }
          set a [string first $avoid $group]
          set order [expr {($a >= 0 && $a < [string first $want $group]) ? "avoid" : "want"}]
        }
      }
      hoai_unrecognised { set first unrecognised }
      default { set first other }
    }
    break
  }
  set named [hoai_prompt_name $text]
  if {$named eq ""} { set named - }
  set live [hoai_is_live $text]
  set words [string map [list "\n" " " "\r" " "] [hoai_plain $text]]
  return "first=$first gate=$gate readable=$readable selected=$selected number=$number order=$order named=$named live=$live signedout=$signedout words=$words"
}
`

/** The gate block up to its main loop: its settings and every proc, and nothing that reads a screen. */
function blockDefinitions(block) {
  const at = block.indexOf('while {$hoai_outcome eq ""} {')
  if (at < 0) throw new Error('the gate block has no main loop')
  return block.slice(0, at)
}

/**
 * A Tcl script that runs the gate block's OWN procs and its OWN main loop patterns, in the order expect tries them,
 * on each screen file, each in an interpreter of its own on a replayed terminal, and prints one line per screen:
 * which rule took it first; for a gate it answers by an option's word, whether both options can be read and where
 * the selection is; for a live session, whether the block would call it signed out. It sends nothing to anything.
 * @param {string} block lib/gate-block.tcl
 * @param {string[]} files one painted screen per file
 */
export function gateDriver(block, files) {
  const rules = readGateRules(block)
  const paths = files.map((f) => `{${String(f).replace(/\\/g, '/')}}`).join(' ')
  return [
    '# helper-check: the start up gate block\'s own procs and main loop, run on screens Claude Code painted. Sends nothing.',
    'catch {log_user 0}',
    'fconfigure stdout -encoding utf-8 -translation lf',
    `set hoai_check_terminal ${tclString(REPLAYED_TERMINAL)}`,
    `set hoai_check_defs ${tclString(blockDefinitions(block))}`,
    `set hoai_check_procs ${tclString(DRIVER)}`,
    `set hoai_check_loop ${tclString(mainLoop(block))}`,
    `set hoai_check_signed_out ${tclString(rules.signedOut)}`,
    `foreach path [list ${paths}] {`,
    '  set f [open $path]; fconfigure $f -encoding utf-8; set text [read $f]; close $f',
    '  set c [interp create]',
    '  if {[catch {',
    '    $c eval $hoai_check_terminal',
    '    $c eval $hoai_check_defs',
    '    $c eval [list set hoai_check_loop $hoai_check_loop]',
    '    $c eval [list set hoai_check_signed_out_raw $hoai_check_signed_out]',
    '    $c eval {set hoai_check_signed_out [subst -nocommands -nobackslashes $hoai_check_signed_out_raw]}',
    '    $c eval $hoai_check_procs',
    '    $c eval [list hoai_check $text]',
    '  } line]} { set line "first=error words=[string map [list "\\n" " "] $line]" }',
    '  interp delete $c',
    '  puts $line',
    '}',
    '',
  ].join('\n')
}

/** Lines `<first>=... key=value ... words=<the rest>` as rows, `words` last since it holds spaces. */
function parseLines(out, first) {
  return String(out)
    .split(/\r?\n/)
    .filter((line) => line.startsWith(`${first}=`))
    .map((line) => {
      const at = line.indexOf(' words=')
      const head = at < 0 ? line : line.slice(0, at)
      const row = { words: at < 0 ? '' : line.slice(at + 7) }
      for (const kv of head.split(' ')) {
        const eq = kv.indexOf('=')
        if (eq > 0) row[kv.slice(0, eq)] = kv.slice(eq + 1)
      }
      return row
    })
}

/** The driver's lines as rows: { first, gate, readable, selected, number, order, named, live, signedout, words }. */
export function parseDriverOutput(out) {
  return parseLines(out, 'first')
}

// -- the account question, replayed -------------------------------------------------------------------------------

/** The account screen and the screen that confirms its copy, recorded on a real Claude Code, in gate-paints.json. */
export const ACCOUNT_RECORDING = Object.freeze({ account: 'account-2.1.352', copy: 'copy-confirm-2.1.352' })
/** The rows of the recorded screens, top to bottom. */
const ACCOUNT_ROWS = ['Exit Claude Code', 'Change login', 'Copy to <login> and continue', "Continue, and don't ask again"]
const COPY_ROWS = ['Continue', 'Go Back']
/** A live session's footer, painted on a cleared screen once the session goes on. */
const LIVE_SCREEN = '\x1b[H\x1b[J\r\n\x1b[3G\x1b[6Gbypass\x1b[13Gpermissions\x1b[25Gon\r\n'
/** The end of an old chat, which Claude Code paints above the question in the same frame, with a word the block takes as live. */
const OLD_CHAT = '\x1b[H\x1b[2K> is the printer connecting again?\r\n\x1b[2K  It prints.'
/** How each replay starts, and how the line names it. */
const REPLAYS = Object.freeze({ alone: ['', 'when the recorded screen is replayed alone'], 'under-old-chat': [OLD_CHAT, 'when it is replayed under an old chat that says connecting'] })

/**
 * The recorded screens, played as Claude Code played them: the marker starts on Exit Claude Code, an arrow moves it
 * one row (repainted as recorded, or in the same way for a move the recording has not got), Enter on Copy to <login>
 * and continue paints the screen that confirms the copy (its marker on Go Back), Enter on Continue there, or on
 * Continue and don't ask again, goes on to a live session, and Enter on any other row ends this start. Every key
 * is noted with the screen and the row it went to.
 */
const ACCOUNT_MODEL = String.raw`
set hoai_replay_screen account
set hoai_replay_at 0
set hoai_replay_log {}
proc hoai_term_on_key {key} {
  global hoai_replay hoai_replay_screen hoai_replay_at hoai_replay_log
  set screen $hoai_replay_screen
  if {$screen ni {account copy}} { lappend hoai_replay_log "$screen:$key"; return }
  if {$key eq "enter"} { lappend hoai_replay_log "enter:$screen:$hoai_replay_at" } else { lappend hoai_replay_log $key }
  set rows [expr {$screen eq "account" ? 4 : 2}]
  if {$key eq "up" || $key eq "down"} {
    set from $hoai_replay_at
    set to [expr {($from + ($key eq "down" ? 1 : $rows - 1)) % $rows}]
    set hoai_replay_at $to
    if {[dict exists $hoai_replay moves $screen $from $to]} {
      set paint [dict get $hoai_replay moves $screen $from $to]
    } else {
      lassign [dict get $hoai_replay rows $screen] top col
      set paint [format "\x1b\[%d;%dH \x1b\[%d;%dH\u276f" [expr {$top + $from}] $col [expr {$top + $to}] $col]
    }
    hoai_term_paint 200 $paint
  } elseif {$key eq "enter"} {
    if {$screen eq "account" && $hoai_replay_at == 2} {
      set hoai_replay_screen copy
      set hoai_replay_at 1
      hoai_term_paint 200 "[dict get $hoai_replay lead][dict get $hoai_replay confirm]"
    } elseif {($screen eq "copy" && $hoai_replay_at == 0) || ($screen eq "account" && $hoai_replay_at == 3)} {
      set hoai_replay_screen live
      hoai_term_paint 200 [dict get $hoai_replay live]
    } else {
      set hoai_replay_screen gone
      hoai_term_end 100
    }
  }
}
`

/** A paint's words, each escape read as a space. */
function paintWords(raw) {
  return String(raw).replace(/\x1b\[[0-9:;<=>?]*[ -/]*[@-~]/g, ' ').replace(/\x1b[ -/]*[0-~]/g, ' ').replace(/\s+/g, ' ')
}

/** Where a paint leaves the cursor: the row and column of its last absolute move. */
function lastCursor(raw) {
  const m = [...String(raw).matchAll(/\x1b\[(\d+);(\d+)H/g)].at(-1)
  if (!m) throw new Error('a recorded account screen ends with no cursor move')
  return [Number(m[1]), Number(m[2])]
}

/**
 * A Tcl script that runs the WHOLE gate block (lib/gate-block.tcl, main loop and all) on the account screen recorded
 * on a real Claude Code, once alone and once under an old chat, each in an interpreter of its own on a replayed
 * terminal, with the login the recording says this computer uses now. It prints one line per replay: the block's
 * outcome, the screens it answered, and every key it sent with the row it went to. It sends nothing to anything.
 * @param {string} block lib/gate-block.tcl
 * @param {string} paintsJson test/fixtures/gate-paints.json
 */
export function accountReplay(block, paintsJson) {
  const paints = JSON.parse(paintsJson ?? 'null')?.paints ?? {}
  const rec = {}
  for (const [name, key] of Object.entries(ACCOUNT_RECORDING)) {
    if (!paints[key]?.screen) throw new Error(`test/fixtures/gate-paints.json has no ${key}, the recorded screen this check replays`)
    rec[name] = paints[key]
  }
  // Only the recording this replay knows: the rows in this order, the marker on Exit Claude Code, one login named.
  const account = /Logged in as (\S+) \u276f Exit Claude Code Change login Copy to (\S+) and continue Continue, and don't ask again for \S+ \u2192 (\S+) /.exec(paintWords(rec.account.screen))
  if (!account || account[2] !== account[1] || account[3] !== account[1] || (rec.account.down ?? []).length < 2) {
    throw new Error(`the recorded account screen (test/fixtures/gate-paints.json ${ACCOUNT_RECORDING.account}) is not the one this check knows how to replay`)
  }
  const copy = /Copy this session to (\S+)\? .* Continue \u276f Go Back /.exec(paintWords(rec.copy.screen))
  if (!copy || copy[1] !== account[1] || (rec.copy.up ?? []).length < 1) {
    throw new Error(`the recorded screen that confirms the copy (test/fixtures/gate-paints.json ${ACCOUNT_RECORDING.copy}) is not the one this check knows how to replay`)
  }
  const [accountTop, accountCol] = lastCursor(rec.account.screen)
  const [copyAt, copyCol] = lastCursor(rec.copy.screen)
  const data = [
    'dict create',
    `moves [dict create account [dict create 0 [dict create 1 ${tclString(rec.account.down[0])}] 1 [dict create 2 ${tclString(rec.account.down[1])}]] copy [dict create 1 [dict create 0 ${tclString(rec.copy.up[0])}]]]`,
    `rows [dict create account {${accountTop} ${accountCol}} copy {${copyAt - 1} ${copyCol}}]`,
    `account ${tclString(rec.account.screen)} confirm ${tclString(rec.copy.screen)} live ${tclString(LIVE_SCREEN)}`,
  ].join(' ')
  const leads = Object.entries(REPLAYS).map(([name, [lead]]) => `${name} ${tclString(lead)}`).join(' ')
  return [
    '# helper-check: the whole start up gate block, replayed on the account screen recorded on a real Claude Code. Sends nothing.',
    'catch {log_user 0}',
    'fconfigure stdout -encoding utf-8 -translation lf',
    `set hoai_replay_terminal ${tclString(REPLAYED_TERMINAL)}`,
    `set hoai_replay_model ${tclString(ACCOUNT_MODEL)}`,
    `set hoai_replay_block ${tclString(block)}`,
    `set hoai_replay_login ${tclString(account[1])}`,
    `set hoai_replay_data [${data}]`,
    `foreach {name lead} [list ${leads}] {`,
    '  set c [interp create]',
    '  set outcome error; set answered {}; set keys {}; set words ""',
    '  if {[catch {',
    '    $c eval $hoai_replay_terminal',
    '    $c eval [list set hoai_replay [dict replace $hoai_replay_data lead $lead]]',
    '    $c eval $hoai_replay_model',
    '    $c eval [list set hoai_login_email $hoai_replay_login]',
    '    $c eval {hoai_term_paint 0 "[dict get $hoai_replay lead][dict get $hoai_replay account]"}',
    '    $c eval $hoai_replay_block',
    '    set outcome [$c eval {set hoai_outcome}]',
    '    set words [$c eval {set hoai_screen}]',
    '  } error]} { set outcome error; set words $error }',
    '  catch { set answered [$c eval {set hoai_answered}] }',
    '  catch { set keys [$c eval {set hoai_replay_log}] }',
    '  interp delete $c',
    '  puts "replay=$name outcome=$outcome answered=[join $answered ,] keys=[join $keys ,] words=[string map [list "\\n" " " "\\r" " "] $words]"',
    '}',
    '',
  ].join('\n')
}

/** The replay's lines as rows: { replay, outcome, answered: string[], keys: string[], words }. */
export function parseReplayOutput(out) {
  return parseLines(out, 'replay').map((row) => ({ ...row, answered: row.answered ? row.answered.split(',') : [], keys: row.keys ? row.keys.split(',') : [] }))
}

/** A key the replayed terminal noted, in words: Up, Down, Enter, a printable one in quotes, else its byte. */
function keyName(key) {
  const named = { up: 'Up', down: 'Down', enter: 'Enter' }[key]
  if (named) return named
  const m = /^other:([0-9a-f]+)$/.exec(key)
  if (!m) return key
  const ch = String.fromCodePoint(parseInt(m[1], 16))
  return /^[\x21-\x7e]$/.test(ch) ? `"${ch}"` : `the byte 0x${m[1]}`
}

/**
 * One replay, read key by key: the pick on the account screen, then the pick on the screen that confirms the copy,
 * each 'right', a named wrong row, or not made, and the first key that is no answer at all.
 */
function replayPicks(r) {
  const picks = { account: null, copy: null, stray: null }
  for (const key of r.keys) {
    const pick = /^enter:(account|copy):(\d+)$/.exec(key)
    if (pick && picks[pick[1]] === null) {
      const [, screen, at] = pick
      const right = screen === 'account' ? at === '2' : at === '0'
      picks[screen] = right ? 'right' : (screen === 'account' ? ACCOUNT_ROWS : COPY_ROWS)[Number(at)] ?? `row ${at}`
      if (!right) break
      continue
    }
    if (key === 'up' || key === 'down') continue
    picks.stray = key
    break
  }
  return picks
}

/**
 * The account job (`id` 'account') or the copy job ('copy'), by the replays of the account question. The account
 * job passes only when, in every replay, the Helper picks Copy to <login> and continue on the account screen; the
 * copy job only when it then picks Continue on the screen that confirms the copy and the session goes live. Exit
 * Claude Code, Change login, Continue and don't ask again and Go Back are each named, and so is any key that is no
 * answer (a typed character, an Enter into the live session).
 * @param {'account' | 'copy'} id
 * @param {{ replay: string, outcome: string, answered: string[], keys: string[], words: string }[]} replays
 */
export function replayVerdict(id, replays) {
  if (!replays?.length) return bad('could not run: the gate block replayed nothing')
  for (const r of replays) {
    const when = REPLAYS[r.replay]?.[1] ?? `when replayed ${r.replay}`
    if (r.outcome === 'error') return bad(`could not run: the gate block stopped on the recorded account screen (${clip(r.words, 160)})`)
    const picks = replayPicks(r)
    const ended = `it ended ${r.outcome}${r.words ? `: "${clip(r.words, 120)}"` : ''}`
    // A key that is no answer: on the question (a typed character), or once it was gone (live, or Claude Code ended).
    const strayWhy = (key) => {
      const after = /^(live|gone):(.+)$/.exec(key)
      if (!after) return `the Helper sent ${keyName(key)} to the account question, which takes only arrows and Enter, ${when}`
      return `the Helper sent ${keyName(after[2])} ${after[1] === 'live' ? 'into the live session after the account question' : 'to a Claude Code that had ended'}, ${when}`
    }
    // The account screen: both jobs need its right answer first.
    if (picks.account === null) return bad(picks.stray ? strayWhy(picks.stray) : `the Helper did not answer the account screen (${ended}), ${when}`)
    if (picks.account !== 'right') return bad(`the Helper picks "${picks.account}" on the account screen, ${when}`)
    // A typed key before the copy was confirmed spoils the account question; what comes after is the copy job's.
    if (id === 'account') {
      if (picks.copy === null && picks.stray && !/^(live|gone):/.test(picks.stray)) return bad(strayWhy(picks.stray))
      continue
    }
    if (picks.copy === null) return bad(picks.stray ? strayWhy(picks.stray) : `the Helper picked Copy to <login> and continue, then did not confirm the copy with Continue (${ended}), ${when}`)
    if (picks.copy !== 'right') return bad(`the Helper picks "${picks.copy}" on the screen that confirms the copy, ${when}`)
    if (picks.stray) return bad(strayWhy(picks.stray))
    if (r.outcome !== 'live') return bad(`after Copy to <login> and continue, then Continue, the gate block did not go live (${r.outcome}), ${when}`)
  }
  return id === 'account' ? ok('the Helper picks Copy to <login> and continue') : ok('the Helper confirms the copy with Continue, and the session goes live')
}

// -- the live job: the block's own wait, on Claude Code's output as it came ----------------------------------------

/** Ten starts a tenth of a second apart: the block counts its waits in whole seconds of the clock (clock seconds). */
const STREAM_PHASES = Object.freeze([0, 100, 200, 300, 400, 500, 600, 700, 800, 900])
/** A timer this late means the times the check kept are not sure enough to say what the block would have seen. */
const LAG_MAX_MS = 1_000

/**
 * A Tcl script that runs the WHOLE gate block (main loop, hoai_saw_live and its wait after it) on what a Claude Code
 * wrote, each piece at the time it came (ms after the start), on a replayed terminal: once per start time in
 * STREAM_PHASES, each in an interpreter of its own. It prints one line per start: the block's outcome, the screens
 * it answered, any key it sent, and when it stopped waiting (ms after the start). It sends nothing to anything.
 * @param {string} block lib/gate-block.tcl
 * @param {{ t: number, text: string }[]} pieces
 */
export function streamReplay(block, pieces) {
  readGateRules(block)
  const queue = pieces.map((p) => `[list ${Math.max(0, Math.round(Number(p.t) || 0))} ${tclString(p.text)}]`).join(' ')
  return [
    '# helper-check: the whole start up gate block, replayed on what Claude Code wrote, as it came. Sends nothing.',
    'catch {log_user 0}',
    'fconfigure stdout -encoding utf-8 -translation lf',
    `set hoai_stream_terminal ${tclString(REPLAYED_TERMINAL)}`,
    `set hoai_stream_block ${tclString(block)}`,
    `set hoai_stream_pieces [list ${queue}]`,
    `foreach phase {${STREAM_PHASES.join(' ')}} {`,
    '  set c [interp create]',
    '  set outcome error; set answered {}; set keys {}; set end -1; set words ""',
    '  if {[catch {',
    '    $c eval $hoai_stream_terminal',
    '    $c eval [list set hoai_now [expr {1000000000 + $phase}]]',
    '    $c eval {set hoai_stream_start $hoai_now}',
    '    foreach piece $hoai_stream_pieces { $c eval [list hoai_term_paint [lindex $piece 0] [lindex $piece 1]] }',
    '    $c eval $hoai_stream_block',
    '    set outcome [$c eval {set hoai_outcome}]',
    '    set words [$c eval {set hoai_screen}]',
    '  } error]} { set outcome error; set words $error }',
    '  catch { set answered [$c eval {set hoai_answered}] }',
    '  catch { set keys [$c eval {set hoai_term_keys}] }',
    '  catch { set end [$c eval {expr {$hoai_now - $hoai_stream_start}}] }',
    '  interp delete $c',
    '  puts "phase=$phase outcome=$outcome answered=[join $answered ,] keys=[join $keys ,] end=$end words=[string map [list "\\n" " " "\\r" " "] $words]"',
    '}',
    '',
  ].join('\n')
}

/** The stream replay's lines as rows: { phase, outcome, answered: string[], keys: string[], end, words }. */
export function parseStreamOutput(out) {
  return parseLines(out, 'phase').map((row) => ({ ...row, answered: row.answered ? row.answered.split(',') : [], keys: row.keys ? row.keys.split(',') : [] }))
}

/**
 * The live job, by the block's own run on the pre-seeded start's output (streamReplay): it passes only when every
 * replayed start ends live-but-not-signed-in. Otherwise it says why: the notice came after the block stopped
 * waiting, stood above the live footer (the block keeps only what follows it), came only on some starts, or never
 * came. It cannot say when the computer was too busy to time the output, when the block answered a screen (the
 * output then no longer shows what would have followed), or when the block was still waiting at the end of the read.
 * @param {{ outcome: string, answered: string[], keys: string[], end: string, words: string }[]} runs
 * @param {{ pieces: { t: number, text: string }[], spanMs: number, lagMs: number, signedOut: string }} timeline
 */
export function liveVerdict(runs, { pieces = [], spanMs = 0, lagMs = 0, signedOut }) {
  if (!runs?.length) return bad('could not run: the gate block replayed nothing')
  const seconds = (ms) => (Number(ms) / 1000).toFixed(1)
  if (lagMs > LAG_MAX_MS) return bad(`could not run: this computer was too busy to time Claude Code's output (a pause of ${seconds(lagMs)} s); run it again when it is less busy`)
  const error = runs.find((r) => r.outcome === 'error')
  if (error) return bad(`could not run: the gate block stopped on this start (${clip(error.words, 160)})`)
  const keyed = runs.find((r) => r.keys.length)
  if (keyed) return bad(`could not run: the gate block answered ${keyed.answered.join(', ') || 'a screen'} on this start, so its output no longer shows what would have followed (${keyed.keys.join(', ')})`)
  if (runs.some((r) => !(Number(r.end) <= spanMs))) return bad(`could not run: the gate block was still waiting when the check stopped reading Claude Code (${Math.round(spanMs / 1000)} s)`)
  const other = runs.find((r) => r.outcome !== 'live' && r.outcome !== 'live-but-not-signed-in')
  if (other) return bad(`the gate block did not take this start as live (it ended ${other.outcome}); on screen: "${clip(other.words, 140)}"`)
  const caught = runs.filter((r) => r.outcome === 'live-but-not-signed-in').length
  if (caught === runs.length) return ok()
  // When the first "Not logged in" came: the time of the piece it ends in.
  const hit = new RegExp(signedOut).exec(pieces.map((p) => p.text).join(''))
  let at = null
  if (hit) {
    let length = 0
    for (const p of pieces) {
      length += p.text.length
      if (length >= hit.index + hit[0].length) {
        at = p.t
        break
      }
    }
  }
  if (caught > 0) return bad(`the gate block notices "Not logged in" on some starts only: Claude Code said it ${at === null ? '' : `${seconds(at)} s after it started, `}where the block's wait ends (it counts whole seconds), so a signed out start can read as live`)
  if (at === null) return bad(`the gate block cannot tell this session is signed out: Claude Code painted no "Not logged in" in ${Math.round(spanMs / 1000)} s`)
  const end = Math.min(...runs.map((r) => Number(r.end)))
  if (at > end) return bad(`Claude Code says it is not logged in only ${seconds(at)} s after it started, after the gate block stopped waiting for that (${seconds(end)} s), so a signed out start reads as live`)
  return bad('Claude Code paints "Not logged in" above its live footer, where the gate block does not count it (it keeps only what follows the footer), so a signed out start reads as live')
}

function sawText(row) {
  const what =
    row.first === 'refuse' ? `the ${row.gate} screen` :
    row.first === 'answer' ? `the ${row.gate} screen` :
    row.first === 'live' ? 'a live session' :
    row.first === 'unrecognised' ? 'a screen no rule knows' :
    row.first === 'error' ? 'an error' : 'nothing it knows'
  return `the gate block took it as ${what}; on screen: "${clip(row.words, 140)}"`
}

function keyText(row) {
  if (row.selected === 'avoid') return 'Down, then Enter'
  if (row.selected === 'want') return 'Enter'
  if (/^[1-9]$/.test(row.number)) return `the number ${row.number}`
  return row.order === 'avoid' ? 'Down, then Enter (by the order the options are painted)' : 'Enter (by the order the options are painted)'
}

/**
 * What a painted screen means for the job that reads it (the live job reads all the output instead: liveVerdict).
 * @param {string} id
 * @param {Record<string, string>} row
 */
export function screenVerdict(id, row) {
  switch (id) {
    case 'theme':
    case 'login':
      return row.first === 'refuse' && row.gate === id ? ok() : bad(sawText(row))
    case 'trust':
    case 'bypass': {
      if (!(row.first === 'answer' && row.gate === id)) return bad(sawText(row))
      if (row.readable !== '1' && !/^[1-9]$/.test(row.number)) return bad(`the gate block cannot read both of its options; on screen: "${clip(row.words, 140)}"`)
      return ok(`the gate block would press ${keyText(row)}`)
    }
    case 'preseed':
      if (row.first === 'live' || (row.first === 'answer' && row.gate === 'channels')) return ok()
      return bad(`the Helper's first run answers did not stop the ${row.gate !== '-' && row.gate ? row.gate : 'first'} screen; ${sawText(row)}`)
    default:
      return bad(`no screen rule for job ${id}`)
  }
}

// -- the print turns and the account read ------------------------------------------------------------------

/**
 * Did Claude Code take the launcher's flags? Both print turns must get past parsing (no "unknown option"),
 * --session-id must start the pinned conversation, and --resume must continue that same one.
 */
export function flagsVerdict({ created, resumed, recordsAfterCreate, recordsAfterResume }) {
  for (const turn of [created, resumed]) {
    const out = String(turn?.out ?? '')
    const unknown = /unknown option '([^']+)'/.exec(out)
    if (unknown) return bad(`Claude Code no longer takes ${unknown[1]} ("${clip(out, 100)}")`)
    const error = /^error: .*$/m.exec(out)
    if (error) return bad(`Claude Code refused the launch flags ("${clip(error[0], 100)}")`)
    if (turn?.timedOut) return bad('a signed out print turn did not end')
  }
  if (!(recordsAfterCreate >= 1)) return bad('--session-id did not start the pinned conversation (no conversation file)')
  if (!(recordsAfterResume > recordsAfterCreate)) return bad('--resume did not continue the pinned conversation')
  return ok()
}

/** Do the Helper's own readers (the daemon's and the watcher's) find the login failure Claude Code wrote? */
export async function loginExpiredVerdict(text, now) {
  if (!String(text ?? '').trim()) return bad('Claude Code wrote no conversation for the turn')
  let extractLoginSignal
  try {
    ;({ extractLoginSignal } = await import('../lib/claude-login.ts'))
  } catch (error) {
    return bad(`could not run: this node cannot load lib/claude-login.ts (${clip(error?.message ?? error, 80)}); use node 22.18 or newer`)
  }
  const signal = extractLoginSignal(text, now)
  const tail = parseTranscriptTail(text, now)
  if (signal?.type === 'login_failed' && tail.error?.kind === 'authentication_failed') return ok()
  return bad(`the Helper's readers found no login failure in what Claude Code wrote (daemon: ${signal?.type ?? 'nothing'}, watcher: ${tail.error?.kind ?? 'nothing'})`)
}

/** A turn the stand in for Claude's API was never asked for: nothing it wrote can be the answer it gave. */
function neverAsked(turn) {
  return turn?.asked?.some((a) => /^POST \/v1\/messages$/.test(a)) ? null : bad(`could not run: Claude Code never asked the stand in for Claude's API (it said "${clip(turn?.out, 100)}")`)
}

/**
 * The login expired job: one print turn with a login the check made up, whose request the stand in for Claude's
 * API answers as Claude's API answers an expired login (401, "OAuth token has expired"). Claude Code must have
 * asked the stand in (a signed out Claude Code asks nothing), and both of the Helper's readers must find the login
 * failure in what it wrote.
 */
export async function servedExpiredVerdict(turn) {
  return neverAsked(turn) ?? loginExpiredVerdict(turn.transcript, turn.now)
}

/**
 * The usage limit job's record: one print turn whose request the stand in answers as Claude's API answers a used
 * up five hour limit (429, with its reset time). The Helper's watcher must find the limit in what Claude Code
 * wrote, with that very reset time (it frees the limit screen only once that time has passed).
 */
export function servedLimitVerdict(turn) {
  const asked = neverAsked(turn)
  if (asked) return asked
  const tail = parseTranscriptTail(turn.transcript, turn.now)
  if (tail.error?.kind !== 'rate_limit') return bad(`the Helper's watcher found no usage limit in what Claude Code wrote (it found ${tail.error?.kind ?? 'nothing'})`)
  if (tail.error.resetsAtMs !== turn.resetsAtMs) {
    const when = (ms) => (ms === null ? 'none' : new Date(ms).toISOString())
    return bad(`the Helper's watcher read the limit's reset time as ${when(tail.error.resetsAtMs)}, where Claude's API said ${when(turn.resetsAtMs)}`)
  }
  return ok()
}

/**
 * When the newest prompt of the check's own turn was written, or null. The check types its prompt, and Claude
 * Code writes a typed prompt as a plain `user` record. Other `user` records are not it: one marked isMeta (a note
 * the CLI adds by itself; a channel message of a live session is written that way too, and the check sends
 * none), a tool's result, a helper's task.
 */
function newestPromptMs(text) {
  let newest = null
  for (const line of String(text ?? '').split('\n')) {
    try {
      const entry = JSON.parse(line)
      if (entry?.type !== 'user' || entry.isMeta === true || entry.isSidechain === true) continue
      const content = entry.message?.content
      if (Array.isArray(content) && content.some((part) => part?.type === 'tool_result')) continue
      const at = Date.parse(entry.timestamp)
      if (Number.isFinite(at) && (newest === null || at > newest)) newest = at
    } catch {
      // not a record
    }
  }
  return newest
}

/**
 * The login change after a usage limit job, on the usage limit job's own turn. After such a stop the agent's own
 * connector gives the session one turn once the Claude login on the computer is another one, with no window touched
 * (lib/limit-wake.ts). Two things in that are Claude Code's to change: the connector's own reader must find the stop
 * in what Claude Code wrote (lib/stuck-limit.ts knows a usage limit by its words, which the watcher's reader of the
 * usage limit job does not), and the refusal must not be dated before the prompt it refused, or that turn reads as
 * still running: it is not ended, and nobody is woken for minutes. So the connector's own rules are run on what
 * Claude Code wrote: the login the limit was hit on wakes nobody, and another login wakes once. The two logins here
 * are made up names. The prompt's time is the one Claude Code wrote, where the connector reads its hook line's: the
 * order of the two records is what a new Claude Code can change.
 */
export async function swapAfterLimitVerdict(turn) {
  const asked = neverAsked(turn)
  if (asked) return asked
  let nextHeldLimit
  let nextLimitWake
  try {
    ;({ nextHeldLimit } = await import('../lib/stuck-limit.ts'))
    ;({ nextLimitWake } = await import('../lib/limit-wake.ts'))
  } catch (error) {
    return bad(`could not run: this node cannot load lib/limit-wake.ts (${clip(error?.message ?? error, 80)}); use node 22.18 or newer`)
  }
  const held = nextHeldLimit({ held: null, tail: String(turn.transcript ?? ''), nowMs: turn.now, claudeStartedAtMs: null })
  if (!held) return bad("the agent's own connector found no usage limit stop in what Claude Code wrote, so a login change after it would wake nobody")
  const promptAtMs = newestPromptMs(turn.transcript)
  if (promptAtMs === null) return bad('Claude Code wrote no prompt for the turn the usage limit refused')
  const [hitOn, another] = [`login:${'0'.repeat(32)}`, `login:${'1'.repeat(32)}`]
  // The look right after the refusal: no later failure is known and no time has passed.
  const look = { held, promptAtMs, loginBefore: hitOn }
  const same = nextLimitWake({ ...look, record: null, loginNow: hitOn })
  const changed = nextLimitWake({ ...look, record: same.record, loginNow: another })
  const again = nextLimitWake({ ...look, record: changed.record, loginNow: another })
  if (same.wake) return bad('the login the usage limit was hit on would wake the session, with no proof that usage is back')
  if (!changed.wake) {
    return bad(
      promptAtMs > held.atMs
        ? 'Claude Code dated the usage limit before the prompt it refused, so the refused turn reads as still running: it is not ended, and another login would wake nobody for minutes'
        : 'another login after the usage limit would wake nobody',
    )
  }
  if (again.wake) return bad('another login after the usage limit would wake the session more than once')
  return ok()
}

/**
 * Is a throwaway folder signed out?/**
 * Is a throwaway folder signed out? 'out' only when Claude Code itself says there is no login of ANY kind. The
 * Helper's own read (`result`) knows subscription logins only and calls an API key, a key helper or another
 * provider signed out, and each of those can send a request, so the raw answer (`json`) must say so as well.
 * 'in' for any login, 'unread' when nothing says either.
 * @returns {'out' | 'in' | 'unread'}
 */
function loginState(result, json) {
  let loggedIn = null
  try {
    loggedIn = JSON.parse(String(json ?? ''))?.loggedIn
  } catch {
    // no answer to read
  }
  if (result?.signedIn === true || loggedIn === true) return 'in'
  return result?.read === true && result.signedIn === false && loggedIn === false ? 'out' : 'unread'
}

/** The Helper's account read on a folder with no login: it must answer, say signed out, and keep its keys. */
export function accountReadVerdict(result, json, keys) {
  if (result?.read !== true) return bad('the Helper could not read the login status (claude auth status --json)')
  if (loginState(result, json) === 'in') return bad('a folder with no login read as signed in')
  let status
  try {
    status = JSON.parse(String(json ?? ''))
  } catch {
    return bad(`claude auth status --json did not print JSON ("${clip(json, 80)}")`)
  }
  const gone = keys.filter((k) => !status || typeof status !== 'object' || !Object.hasOwn(status, k))
  if (gone.length) return bad(`claude auth status --json no longer has "${gone[0]}", which the Helper reads`)
  return ok()
}

// -- the one line ---------------------------------------------------------------------------------------

/**
 * A reason the check prints, without the user's folders. Claude Code's screens quote the folder it runs in, and
 * on many computers the throwaway folders are under the home folder. The home folder becomes ~, any user's folder
 * under Users or home becomes <user> (a short name or a cut path too), and the user name alone becomes <user>, for
 * a name of three letters or more (a shorter one would mask ordinary words).
 * @param {string} text
 * @param {{ home?: string, user?: string } | null} privacy
 */
export function maskPrivate(text, privacy) {
  let s = String(text ?? '')
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const home = String(privacy?.home ?? '').replace(/[\\/]+$/, '')
  if (home.length > 1) s = s.replace(new RegExp(`${esc(home).replace(/\\\\|\//g, '[\\\\/]')}(?![\\w.~-])`, 'gi'), '~')
  s = s.replace(/([\\/])(Users|home)([\\/])[^\\/\s"'<>:|]+/gi, '$1$2$3<user>')
  const user = String(privacy?.user ?? '')
  if (user.length >= 3) s = s.replace(new RegExp(`(?<![\\w.-])${esc(user)}(?![\\w.-])`, 'gi'), '<user>')
  return s
}

/**
 * "Helper check on Claude Code <version>: N of N pass", or how many failed, how many are to confirm on a real
 * screen and how many were not run here by design, then each failure and each one to confirm with its reason, and
 * the jobs not run once for each reason.
 */
export function summaryLine(version, results) {
  const ran = results.filter((r) => !r.skipped)
  const passed = ran.filter((r) => r.ok).length
  const failed = ran.filter((r) => !r.ok && !r.confirm)
  const unsure = ran.filter((r) => !r.ok && r.confirm)
  const skipped = results.filter((r) => r.skipped)
  let head = `Helper check on Claude Code ${version}: ${passed} of ${ran.length} pass`
  if (failed.length) head += `, ${failed.length} fail`
  if (unsure.length) head += `, ${unsure.length} to confirm on a real screen`
  if (skipped.length) head += `, ${skipped.length} not run here`
  const notRunParts = [...new Set(skipped.map((r) => r.why))].map((why) => `NOT RUN ${skipped.filter((r) => r.why === why).map((r) => r.title).join(', ')}: ${why}`)
  const parts = [...failed.map((r) => `FAIL ${r.title}: ${r.why}`), ...unsure.map((r) => `CONFIRM ${r.title}: ${r.why}`), ...notRunParts]
  return parts.length ? `${head}. ${parts.join('; ')}` : head
}

/**
 * Run the jobs. Everything that touches Claude Code comes in `claude` (its version and text) and `deps`
 * (status, paint, gate, printTurns), so the rules are tested on fakes and the command passes the real ones.
 * The login status is read first; nothing else that starts Claude Code runs unless it reads signed out.
 * @returns {Promise<{ results: { id: string, title: string, ok: boolean, confirm?: boolean, why: string }[], line: string, code: number }>}
 */
export async function runCheck({ only = null, sources, claude, tcl = null, deps = null }) {
  if (only) for (const id of only) if (!JOBS.some((j) => j.id === id)) throw new Error(`there is no job "${id}"; the jobs are ${JOBS.map((j) => j.id).join(', ')}`)
  const jobs = only ? JOBS.filter((j) => only.includes(j.id)) : [...JOBS]
  const want = new Set(jobs.map((j) => j.id))
  const verdicts = new Map()
  const set = (id, v) => want.has(id) && verdicts.set(id, v)

  // Words.
  let words = []
  let wordsError = null
  try {
    words = wordsJobs(sources)
  } catch (error) {
    wordsError = `could not read the rule: ${error.message}`
    for (const j of JOBS.filter((x) => x.how === 'words' || x.how === 'replayed')) set(j.id, bad(wordsError))
  }
  /** A job's words in Claude Code's text: a pass, or to confirm on a real screen. */
  const wordsVerdict = (job) => {
    if (!claude?.text?.length) return bad('could not run: there is no Claude Code text to read')
    const missing = missingWords(claude.text, job.fragments)
    const more = missing.length > 1 ? ` (and ${missing.length - 1} more of its words)` : ''
    return missing.length ? toConfirm(`"${missing[0]}"${more} not found in Claude Code's text; may still be painted, confirm on a real screen`) : ok()
  }
  for (const job of words) if (want.has(job.id) && JOBS.find((j) => j.id === job.id)?.how === 'words') set(job.id, wordsVerdict(job))

  // The account question, replayed on its recording: no Claude Code is started for it.
  const replayed = jobs.filter((j) => j.how === 'replayed' && !verdicts.has(j.id))
  if (replayed.length) {
    let replays = null
    let why = !tcl ? 'could not run: no expect or tclsh here to run the gate block (install expect)' : !deps?.replay ? 'could not run: no way to replay the gate block here' : null
    if (!why) {
      try {
        replays = await deps.replay()
      } catch (error) {
        why = `could not run: ${clip(error?.message ?? error, 160)}`
      }
    }
    for (const job of replayed) {
      if (why) {
        set(job.id, bad(why))
        continue
      }
      // A wrong pick is a failure whatever the words say; with the right picks, the words still have to be there.
      const v = replayVerdict(job.id, replays)
      set(job.id, v.ok ? wordsVerdict(words.find((w) => w.id === job.id)) : v)
    }
  }

  // The login status, FIRST: nothing below starts Claude Code unless a throwaway folder reads signed out.
  let notStarted = null
  const startsClaude = (j) => j.how !== 'words' && j.how !== 'replayed' && !(j.how === 'painted' && deps?.notPainted)
  if (jobs.some(startsClaude)) {
    let login = null
    if (!deps?.status) notStarted = 'could not run: no way to start Claude Code here'
    else {
      try {
        login = await deps.status()
      } catch (error) {
        notStarted = `could not run: the login status could not be read (${clip(error?.message ?? error, 120)})`
      }
    }
    if (want.has('status')) {
      try {
        const keys = readStatusKeys(sources.statusParser)
        set('status', login ? accountReadVerdict(login.result, login.json, keys) : bad(notStarted))
      } catch (error) {
        set('status', bad(`could not run: ${clip(error?.message ?? error, 160)}`))
      }
    }
    if (login && !notStarted) {
      const state = loginState(login.result, login.json)
      if (state === 'in') {
        notStarted = 'not run: a throwaway folder with no login read as signed in, so a login on this computer reaches folders it should not; nothing else that starts Claude Code was run'
      } else if (state !== 'out') {
        notStarted = 'not run: the login status of a throwaway folder could not be read, so nothing else that starts Claude Code was run'
      }
    }
  }

  // The one key: an Enter only on a screen the gate block itself names the first run theme picker.
  const themeOnly = async (screen) => {
    let row = null
    try {
      ;[row] = await deps.gate([screen])
    } catch (error) {
      return bad(`the check pressed nothing: the gate block could not read the first screen (${clip(error?.message ?? error, 100)})`)
    }
    if (row?.first === 'refuse' && row.gate === 'theme') return ok()
    return bad(`the check pressed nothing: the first screen is not the theme picker (${row ? sawText(row) : 'the gate block read nothing'})`)
  }

  // Paints.
  let rules = null
  try {
    rules = readGateRules(sources.block)
  } catch (error) {
    for (const j of JOBS.filter((x) => x.how === 'painted')) set(j.id, bad(`could not read the rule: ${error.message}`))
  }
  /** The live job: the block's own run on all the output of the pre-seeded start, as it came. */
  const liveJob = async (painted) => {
    if (painted.stop) return bad(painted.stop)
    if (!painted.timeline) return bad('could not run: this platform gives the check no timed output of Claude Code to replay the gate block\'s wait on')
    if (!deps.stream) return bad('could not run: no way to replay the gate block here')
    return liveVerdict(await deps.stream(painted.timeline.pieces), { ...painted.timeline, signedOut: rules.signedOutPattern })
  }
  for (const scene of rules === null ? [] : SCENES) {
    const mine = [...Object.keys(scene.screens), ...(scene.stream ?? [])].filter((id) => want.has(id))
    if (mine.length === 0) continue
    if (deps?.notPainted) {
      for (const id of mine) set(id, notRun(deps.notPainted))
      continue
    }
    const why =
      notStarted ??
      (!tcl ? 'could not run: no expect or tclsh here to run the gate block (install expect)' :
      !deps?.paint || !deps?.gate ? 'could not run: no way to start Claude Code here' : null)
    if (why) {
      for (const id of mine) set(id, bad(why))
      continue
    }
    try {
      const painted = await deps.paint(scene.name, scene.steps, { approve: themeOnly })
      const rows = painted.screens.length ? await deps.gate(painted.screens) : []
      // A screen not painted: why the paint stopped (claude gone, or no key pressed), else that it was not.
      const unpainted = painted.stop ?? 'could not run: no screen was painted'
      for (const id of mine) {
        if (scene.stream?.includes(id)) set(id, await liveJob(painted))
        else set(id, rows[scene.screens[id]] ? screenVerdict(id, rows[scene.screens[id]]) : bad(unpainted))
      }
      // A program the check started and could not stop fails every job of its paint, whatever its screens said.
      if (painted.left) for (const id of mine) set(id, bad(`the check could not stop the Claude Code it started (process ${painted.started?.pid ?? 'unknown'}): ${painted.left}`))
    } catch (error) {
      for (const id of mine) set(id, bad(`could not run: ${clip(error?.message ?? error, 160)}`))
    }
  }

  // Print turns, signed out: they send nothing.
  if (want.has('flags')) {
    if (notStarted) set('flags', bad(notStarted))
    else if (!deps?.printTurns) set('flags', bad('could not run: no way to start Claude Code here'))
    else {
      try {
        set('flags', flagsVerdict(await deps.printTurns()))
      } catch (error) {
        set('flags', bad(`could not run: ${clip(error?.message ?? error, 160)}`))
      }
    }
  }

  // Served turns: one print turn each with a login the check made up, answered by the stand in for Claude's API on
  // this computer. The usage limit job also needs its words, as words jobs do.
  // The login change job reads the usage limit job's own turn: that turn is sent once, whichever of the two asks.
  const sent = new Map()
  const servedOnce = (kind) => sent.get(kind) ?? sent.set(kind, deps.served(kind)).get(kind)
  for (const id of ['expired', 'limit', 'swap']) {
    if (!want.has(id)) continue
    let v
    if (notStarted) v = bad(notStarted)
    else if (!deps?.served) v = bad('could not run: no way to start Claude Code here')
    else {
      try {
        const turn = await servedOnce(id === 'swap' ? 'limit' : id)
        v = id === 'expired' ? await servedExpiredVerdict(turn) : id === 'limit' ? servedLimitVerdict(turn) : await swapAfterLimitVerdict(turn)
      } catch (error) {
        v = bad(`could not run: ${clip(error?.message ?? error, 160)}`)
      }
    }
    if (id === 'limit' && v.ok) v = wordsError ? bad(wordsError) : wordsVerdict(words.find((w) => w.id === 'limit'))
    set(id, v)
  }

  // Every reason as it is printed: without the user's folders when the deps say whose they are.
  const privacy = deps?.privacy ?? null
  const results = jobs.map((j) => {
    const v = verdicts.get(j.id) ?? bad('could not run: nothing checked it')
    return { id: j.id, title: j.title, ...v, why: privacy ? maskPrivate(v.why, privacy) : v.why }
  })
  const code = results.some((r) => !r.ok && !r.confirm && !r.skipped) ? 1 : results.some((r) => r.confirm) ? 3 : 0
  return { results, line: summaryLine(claude?.version ?? 'unknown', results), code }
}

// -- the command ----------------------------------------------------------------------------------------

/** The rule files, from this plugin. */
export function readSources(root = repoRoot) {
  const read = (rel) => readFileSync(join(root, rel), 'utf8')
  return {
    block: read('lib/gate-block.tcl'),
    limitScreen: read('lib/limit-screen.mjs'),
    watcherCheckup: read('lib/watcher-checkup.mjs'),
    win32Gate: read('bin/win32-accept-dev-channels.ps1'),
    statusParser: read('lib/claude-subscription-status.mjs'),
    // The recorded screens the account question is replayed on; a copy of the plugin without its tests has none.
    paints: existsSync(join(root, 'test/fixtures/gate-paints.json')) ? read('test/fixtures/gate-paints.json') : null,
  }
}

const USAGE = `usage: node scripts/helper-check.mjs [--claude <path>] [--only <job,job>] [--scratch <dir>] [--keep] [--verbose]
  --claude   the Claude Code to check (default: the first claude on PATH)
  --only     run these jobs only: ${JOBS.map((j) => j.id).join(', ')}
  --scratch  where the throwaway folders go (default: a helper-check folder in the temp folder)
  --keep     keep the throwaway folders (the painted screens and conversations stay there)
  --verbose  one line per job on stderr as well`

function parseArgs(argv) {
  const opts = { claude: null, only: null, scratch: null, keep: false, verbose: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--claude') opts.claude = argv[++i]
    else if (a === '--only') opts.only = String(argv[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    else if (a === '--scratch') opts.scratch = argv[++i]
    else if (a === '--keep') opts.keep = true
    else if (a === '--verbose') opts.verbose = true
    else if (a === '--help' || a === '-h') opts.help = true
    else throw new Error(`unknown argument ${a}\n${USAGE}`)
  }
  return opts
}

function countUserTurns(text) {
  let n = 0
  for (const line of String(text).split('\n')) {
    try {
      if (JSON.parse(line)?.type === 'user') n += 1
    } catch {
      // not a record
    }
  }
  return n
}

/**
 * The command's real dependencies: every Claude Code it starts, each in a throwaway folder of its own with
 * the made up environment of `run.cleanEnv` and nothing else. `run` is scripts/helper-check-claude.mjs (a
 * test passes one that records instead of running), `hoai` the launcher (bin/hoai-core.mjs), `preseed` and
 * `signedIn` the Helper's own first run answers and account read.
 */
export function claudeDeps({ run, command, platform, base, made, tcl, sources, hoai, preseed, signedIn, pluginRoot = repoRoot }) {
  const fresh = (name) => {
    const t = run.throwaway(base, name)
    made.push(t.root)
    return t
  }
  const claudeDir = dirname(command)
  // Every program this command starts gets this environment, and no other.
  const envFor = (t) => run.cleanEnv({ t, claudeDir, platform })
  // The launcher's own flags for an agent on the HOAI channel, and its pinned session flags.
  const launchArgs = hoai.launchArgsFor({ spec: 'server:bgos' })
  const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
  // A folder's login status: the Helper's own read, then Claude Code's raw answer. A release too old to be asked
  // safely (it can break a login it shares) is never asked; the Helper's read does not ask it either.
  const loginOf = async (t, env) => {
    const result = await signedIn(env, t.project)
    const ask = (args) => run.execCollect(command, args, { env, cwd: t.project, timeoutMs: 30_000 })
    if (!supportsSafeAuthStatus((await ask(['--version'])).stdout)) return { result, json: '' }
    return { result, json: (await ask(['auth', 'status', '--json'])).stdout }
  }
  // On Windows a screen can be painted only in a hidden console that the check reads and presses through PowerShell,
  // and antivirus software stops that shape (it ends the whole process tree). The weekly run there paints nothing.
  const notPainted = platform === 'win32' ? WINDOWS_NOT_PAINTED : null
  let user = ''
  try {
    user = userInfo().username
  } catch {
    // no user name to mask
  }
  return {
    notPainted,
    // Whose folders a printed reason must not show (runCheck masks them).
    privacy: { home: homedir(), user },
    version() {
      return run.claudeVersion(command, envFor(fresh('version')))
    },
    paint: notPainted ? null : async (name, steps, { approve } = {}) => {
      const t = fresh(name)
      const env = envFor(t)
      if (name === 'trust') writeJson(join(t.config, '.claude.json'), { hasCompletedOnboarding: true, theme: 'dark' })
      if (name === 'bypass' || name === 'preseed') preseed({ configDir: t.config, cwd: t.project, env, home: t.home })
      if (name === 'bypass') {
        const settings = join(t.config, 'settings.json')
        const value = JSON.parse(readFileSync(settings, 'utf8'))
        delete value.skipDangerousModePermissionPrompt
        writeJson(settings, value)
      }
      const args = [...launchArgs, ...hoai.sessionArgsFor(randomUUID(), false)]
      const painted = await run.paint({ platform, command, args, t, env, steps, approve, pluginRoot })
      painted.screens.forEach((s, i) => writeFileSync(join(t.root, `screen-${i}.txt`), s))
      return painted
    },
    gate: tcl
      ? async (screens) => {
          const t = fresh('gate')
          const files = screens.map((s, i) => {
            const f = join(t.root, `screen-${i}.txt`)
            writeFileSync(f, s)
            return f
          })
          return parseDriverOutput(await run.runTcl(tcl, gateDriver(sources.block, files), t.root, envFor(t)))
        }
      : null,
    // The whole gate block on all a painted start wrote, as it came: no Claude Code is started for it.
    stream: tcl
      ? async (pieces) => {
          const t = fresh('stream')
          return parseStreamOutput(await run.runTcl(tcl, streamReplay(sources.block, pieces), t.root, envFor(t)))
        }
      : null,
    // The whole gate block on the account screen recorded on a real Claude Code: no Claude Code is started.
    replay: tcl
      ? async () => {
          const t = fresh('replay')
          return parseReplayOutput(await run.runTcl(tcl, accountReplay(sources.block, sources.paints), t.root, envFor(t)))
        }
      : null,
    async printTurns() {
      const t = fresh('print')
      const env = envFor(t)
      // A print turn sends a request: this folder's own login status first, and none goes out unless signed out.
      const login = await loginOf(t, env)
      const state = loginState(login.result, login.json)
      if (state === 'in') throw new Error('this throwaway folder read as signed in, so no print turn was sent')
      if (state !== 'out') throw new Error('the login status of this throwaway folder could not be read, so no print turn was sent')
      preseed({ configDir: t.config, cwd: t.project, env, home: t.home })
      const id = randomUUID()
      const created = await run.printTurn({ command, args: [...launchArgs, ...hoai.sessionArgsFor(id, false)], t, env })
      const afterCreate = run.sessionText(t, id)
      const resumed = await run.printTurn({ command, args: [...launchArgs, ...hoai.sessionArgsFor(id, true)], t, env })
      const afterResume = run.sessionText(t, id)
      return { created, resumed, recordsAfterCreate: countUserTurns(afterCreate), recordsAfterResume: countUserTurns(afterResume), transcript: afterCreate, now: Date.now() }
    },
    // One print turn with a login the check made up, answered by the stand in for Claude's API on this computer;
    // every other host goes to a proxy that refuses it. The folder must still read signed out first: the made up
    // login is in this turn's variables only, never in a file.
    async served(kind) {
      const t = fresh(`served-${kind}`)
      const env = envFor(t)
      const login = await loginOf(t, env)
      const state = loginState(login.result, login.json)
      if (state === 'in') throw new Error('this throwaway folder read as signed in, so no turn was sent')
      if (state !== 'out') throw new Error('the login status of this throwaway folder could not be read, so no turn was sent')
      preseed({ configDir: t.config, cwd: t.project, env, home: t.home })
      const stand = await run.standIn(kind)
      try {
        const id = randomUUID()
        const proxies = platform === 'win32' ? ['HTTPS_PROXY', 'HTTP_PROXY'] : ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']
        const local = platform === 'win32' ? ['NO_PROXY'] : ['NO_PROXY', 'no_proxy']
        const served = {
          ...env,
          ANTHROPIC_BASE_URL: stand.url,
          CLAUDE_CODE_OAUTH_TOKEN: MADE_UP_LOGIN,
          CLAUDE_CODE_MAX_RETRIES: '0',
          ...Object.fromEntries(proxies.map((k) => [k, stand.proxy])),
          ...Object.fromEntries(local.map((k) => [k, '127.0.0.1,localhost'])),
        }
        const out = await run.printTurn({ command, args: [...launchArgs, ...hoai.sessionArgsFor(id, false)], t, env: served })
        return { out: out.out, transcript: run.sessionText(t, id), now: Date.now(), asked: [...stand.asked], refused: [...stand.refused], resetsAtMs: stand.resetsAtMs }
      } finally {
        await stand.close()
      }
    },
    async status() {
      const t = fresh('status')
      return loginOf(t, envFor(t))
    },
  }
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv)
  if (opts.help) {
    console.log(USAGE)
    return 0
  }
  const run = await import('./helper-check-claude.mjs')
  const platform = process.platform
  const found = run.findClaude({ arg: opts.claude, env: process.env, platform })
  if (!found) {
    console.log('Helper check: no Claude Code found here (pass --claude <path>)')
    return 2
  }
  const sources = readSources()
  const base = opts.scratch ?? run.defaultScratch()
  const made = []
  try {
    const tcl = run.findTcl({ platform, env: process.env })
    const hoai = await import('../bin/hoai-core.mjs')
    const { preseedClaudeTrust } = await import('../lib/claude-preseed.mjs')
    const { signedIn } = await import('../lib/helper-account-watcher.mjs')
    const deps = claudeDeps({ run, command: found.command, platform, base, made, tcl, sources, hoai, preseed: preseedClaudeTrust, signedIn })
    const version = (await deps.version()) ?? 'unknown'
    let text = null
    try {
      text = readFileSync(found.binary)
    } catch {
      text = null
    }
    const result = await runCheck({ only: opts.only, sources, claude: { version, text }, tcl, deps })
    if (opts.verbose) {
      console.error(maskPrivate(`claude: ${found.command}${found.binary !== found.command ? ` (text read from ${found.binary})` : ''}; tcl: ${tcl?.file ?? 'none'}; throwaway folders: ${base}`, deps.privacy))
      for (const r of result.results) console.error(`${r.ok ? 'ok  ' : r.confirm ? 'CONFIRM' : 'FAIL'} ${r.title}${r.why ? `: ${r.why}` : ''}`)
    }
    console.log(result.line)
    return result.code
  } finally {
    if (!opts.keep) for (const dir of made) run.removeThrowaway(dir)
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && fileURLToPath(import.meta.url).toLowerCase() === (await import('node:fs')).realpathSync(process.argv[1]).toLowerCase()) {
  main().then(
    (code) => {
      process.exitCode = code
    },
    (error) => {
      console.log(`Helper check: could not start: ${error?.message ?? error}`)
      process.exitCode = 2
    },
  )
}
