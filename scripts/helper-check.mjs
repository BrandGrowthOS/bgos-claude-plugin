#!/usr/bin/env node
/**
 * helper-check: does every Helper job still work on the Claude Code installed on this computer?
 *
 * Run it after every Claude Code update, or once a week:
 *
 *   node scripts/helper-check.mjs [--claude <path>] [--only <job,job>] [--scratch <dir>] [--keep] [--verbose]
 *
 * It prints ONE line, "Helper check on Claude Code <version>: N of N pass", or which job failed and why, with
 * the words jobs whose words were not found counted apart ("to confirm on a real screen", see words below). It
 * exits 0 when every job passed, 1 when one failed, 3 when none failed but some words are to confirm, and 2 when
 * there is no Claude Code to check.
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
 *             and main loop: the first run theme, the login method screen behind it, folder trust, the
 *             bypass warning, the live screen signed out, and a start the Helper pre-seeded.
 *   printed   a signed out print turn with the launcher's own flags: Claude Code must take every flag, keep
 *             the pinned session, and write the login failure the Helper's readers look for.
 *   read      the Helper's own account read (`claude auth status --json`) on the throwaway folder.
 *   words     the screens only a real account reaches (the account question, the dev channels warning,
 *             resume from summary, the usage limit screen) cannot be painted without signing in. For those
 *             the rule's words are looked up in Claude Code's own text, in every encoding it stores text in.
 *             Neither answer is proof. Words being there does not prove the screen is laid out as the rule
 *             reads it, and words not found do not prove the screen lost them: a phrase Claude Code puts
 *             together at run time is not in its text as one piece. So a words job whose words are not found
 *             is not a failure but "to confirm on a real screen", counted apart in the line.
 *
 * Nothing signs in, answers an account screen or reads a credential. Once Claude Code has said its version, the
 * login status of a throwaway folder is read FIRST, and no screen is painted and no print turn sent unless it
 * reads signed out, of any kind of login. The only key the check sends is one Enter on the first run theme
 * picker, and only when the gate block itself names the screen so. A job that could not run is a failure with
 * its reason, never a pass.
 */

import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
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
  { id: 'account', title: 'start screen: account question', how: 'words' },
  { id: 'trust', title: 'start screen: folder trust', how: 'painted' },
  { id: 'bypass', title: 'start screen: bypass warning', how: 'painted' },
  { id: 'channels', title: 'start screen: dev channels warning', how: 'words' },
  { id: 'resume', title: 'start screen: resume from summary', how: 'words' },
  { id: 'live', title: 'start screen: live and signed out', how: 'painted' },
  { id: 'limit', title: 'usage limit screen', how: 'words' },
  { id: 'expired', title: 'login expired', how: 'printed' },
  { id: 'flags', title: 'restart: launch flags', how: 'printed' },
  { id: 'preseed', title: 'restart: first run answers', how: 'painted' },
  { id: 'status', title: 'restart: account read', how: 'read' },
])

/** Well past any wait the block could mean: what Claude Code says about the login by then, it says. */
const LATE_MS = 20_000

/**
 * The paints: which throwaway state, which steps, and which screen each job reads ([screen] or, for the live
 * job, [screen surely there within the block's own wait, screen once that wait is surely over, screen well
 * after it]). Reading a console takes time, so 'by:N' is what had surely shown N ms after the first words, and
 * 'after:N' what showed once N ms had surely passed since the read before it (see runSteps).
 */
function scenes(waitS) {
  return [
    { name: 'first-run', steps: ['read', 'enter', 'read'], screens: { theme: [0], login: [1] } },
    { name: 'trust', steps: ['read'], screens: { trust: [0] } },
    { name: 'bypass', steps: ['read'], screens: { bypass: [0] } },
    { name: 'preseed', steps: ['read', `by:${waitS * 1000}`, `after:${waitS * 1000}`, `after:${LATE_MS}`], screens: { preseed: [0], live: [1, 2, 3] } },
  ]
}

const ok = (why = '') => ({ ok: true, why })
const bad = (why) => ({ ok: false, why })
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
 * The gate block's screens, read from lib/gate-block.tcl: the screens it refuses and the ones it answers
 * (with the word only the wanted option carries, and the one only the declining option carries), as regex
 * text with its gap between words read as one space, and the signed out phrase as Tcl text.
 */
export function readGateRules(block) {
  const vars = tclVars(block)
  const loop = mainLoop(block)
  const subst = (raw) => tclSubst(raw, vars, { hoai_gap: ' ' })
  const refuse = {}
  const answer = {}
  for (const m of loop.matchAll(/-re\s+"((?:[^"\\]|\\.)*)"\s+\{\s*hoai_refuse\s+(\w+)\b/g)) refuse[m[2]] = subst(m[1])
  for (const m of loop.matchAll(/-re\s+"((?:[^"\\]|\\.)*)"\s+\{\s*hoai_answer\s+(\w+)\s+\$expect_out\(1,string\)\s+"([^"]*)"\s+"([^"]*)"\s*\}/g)) {
    answer[m[2]] = { pattern: subst(m[1]), want: m[3], avoid: m[4] }
  }
  for (const gate of ['account', 'login', 'theme']) if (!refuse[gate]) throw new Error(`the gate block has no rule that refuses the ${gate} screen`)
  for (const gate of ['trust', 'bypass', 'channels', 'resume']) if (!answer[gate]) throw new Error(`the gate block has no rule that answers the ${gate} screen`)
  const signedOut = /regexp\s+"(Not[^"]*)"\s+\$hoai_seen/.exec(block)
  if (!signedOut) throw new Error('the gate block has no signed out phrase')
  // How long the block waits, once live, for Claude Code to say it is not signed in.
  const wait = /if \{\$hoai_outcome eq "live"\} \{\s*\n\s*set timeout (\d+)/.exec(block)
  if (!wait) throw new Error('the gate block has no wait for the signed out phrase')
  return { refuse, answer, signedOut: signedOut[1], signedOutWaitS: Number(wait[1]) }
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

/** The jobs checked by their words, each with every piece its rule cannot match without. */
export function wordsJobs(sources) {
  const gate = readGateRules(sources.block)
  const limit = readLimitRules(sources.limitScreen)
  const envelope = readEnvelopeWords(sources.watcherCheckup)
  const answered = (g) => [...regexFragments(g.pattern), [g.want], [g.avoid]]
  // The limit job's error kind. The login kind is proven by the login expired job, on a real transcript.
  const limitKinds = envelope.kinds.filter((k) => /limit/.test(k))
  if (limitKinds.length === 0) throw new Error('lib/watcher-checkup.mjs takes no usage limit error kind')
  return [
    { id: 'account', fragments: regexFragments(gate.refuse.account) },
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

const DRIVER = String.raw`
set hoai_check_rules {}
set hoai_check_nocase 0
set hoai_check_items [lrange $hoai_check_loop 0 end]
for {set i 0} {$i < [llength $hoai_check_items]} {incr i} {
  set w [lindex $hoai_check_items $i]
  if {$w eq "-nocase"} { set hoai_check_nocase 1; continue }
  if {$w eq "-re"} {
    set pat [subst -nocommands -nobackslashes [lindex $hoai_check_items [incr i]]]
    set body [lindex $hoai_check_items [incr i]]
    lappend hoai_check_rules [list $hoai_check_nocase $pat $body]
  } else {
    incr i
  }
  set hoai_check_nocase 0
}
proc hoai_check {text} {
  global hoai_check_rules hoai_check_signed_out
  set first none; set gate -; set readable -; set selected -; set number -; set order -
  foreach rule $hoai_check_rules {
    lassign $rule nocase pat body
    set group ""
    if {$nocase} { set hit [regexp -nocase -- $pat $text all group] } else { set hit [regexp -- $pat $text all group] }
    if {!$hit} { continue }
    switch -- [lindex $body 0] {
      set { set first live }
      hoai_refuse { set first refuse; set gate [lindex $body 1] }
      hoai_answer {
        set first answer; set gate [lindex $body 1]
        set want [lindex $body 3]; set avoid [lindex $body 4]
        set readable [expr {[string first $want $group] >= 0 && [string first $avoid $group] >= 0}]
        set selected [hoai_selected $group $want $avoid]
        set number [hoai_option_number $group $want $avoid]
        if {$number eq ""} { set number - }
        set a [string first $avoid $group]
        set order [expr {($a >= 0 && $a < [string first $want $group]) ? "avoid" : "want"}]
      }
      hoai_unrecognised { set first unrecognised }
      default { set first other }
    }
    break
  }
  set named [hoai_prompt_name $text]
  if {$named eq ""} { set named - }
  set live [hoai_is_live $text]
  set signedout [regexp -- $hoai_check_signed_out $text]
  set words [string map [list "\n" " " "\r" " "] [hoai_plain $text]]
  return "first=$first gate=$gate readable=$readable selected=$selected number=$number order=$order named=$named live=$live signedout=$signedout words=$words"
}
`

/**
 * A Tcl script that runs the gate block's OWN procs (cut from the file, as test/gate-block.test.ts cuts
 * them) and its OWN main loop patterns, in the order expect tries them, on each screen file, and prints
 * one line per screen: which rule took it first, and for a gate it answers, whether both options can be
 * read and where the selection is. It sends nothing to anything.
 * @param {string} block lib/gate-block.tcl
 * @param {string[]} files one painted screen per file
 */
export function gateDriver(block, files) {
  const from = block.indexOf('set hoai_gap ')
  const promptAt = block.indexOf('proc hoai_prompt_name {')
  if (from < 0 || promptAt < from) throw new Error('the gate block\'s word helpers are not where this check cuts them')
  const cut = (name) => {
    const at = block.indexOf(`proc ${name} {`)
    if (at < 0) throw new Error(`the gate block has no proc ${name}`)
    return block.slice(at, block.indexOf('\n}\n', at) + 3)
  }
  const paths = files.map((f) => `{${String(f).replace(/\\/g, '/')}}`).join(' ')
  return [
    '# helper-check: the start up gate block\'s own procs and main loop, run on screens Claude Code painted. Sends nothing.',
    'catch {log_user 0}',
    'fconfigure stdout -encoding utf-8 -translation lf',
    block.slice(from, block.indexOf('\n}\n', promptAt) + 3),
    cut('hoai_is_live'),
    cut('hoai_options'),
    cut('hoai_option_number'),
    cut('hoai_selected'),
    `set hoai_check_loop {${mainLoop(block)}}`,
    `set hoai_check_signed_out "${readGateRules(block).signedOut}"`,
    DRIVER,
    `foreach path [list ${paths}] {`,
    '  set f [open $path]; fconfigure $f -encoding utf-8; set text [read $f]; close $f',
    '  if {[catch {hoai_check $text} line]} { set line "first=error words=[string map [list "\\n" " "] $line]" }',
    '  puts $line',
    '}',
    '',
  ].join('\n')
}

/** The driver's lines as rows: { first, gate, readable, selected, number, order, named, live, signedout, words }. */
export function parseDriverOutput(out) {
  return String(out)
    .split(/\r?\n/)
    .filter((line) => line.startsWith('first='))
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
 * What a painted screen means for the job that reads it. For the live job, `row` is what had surely shown
 * within the block's wait for the signed out phrase, `more.past` the same start once that wait was surely
 * over, and `more.late` well after it. The job passes only on `row`: a notice first seen later may have come
 * too late for the block, however slow this computer was to read it.
 * @param {string} id
 * @param {Record<string, string>} row
 * @param {{ past?: Record<string, string>, late?: Record<string, string>, waitS?: number }} [more]
 */
export function screenVerdict(id, row, more = {}) {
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
    case 'live': {
      const past = more.past ?? row
      if (past.first !== 'live' || past.live !== '1') return bad(`no live footer the gate block knows; ${sawText(past)}`)
      if (row.signedout === '1') return ok()
      if (past.signedout === '1') {
        return bad(`could not run: the screen was read too slowly to say whether Claude Code says it is not logged in within the ${more.waitS} s the gate block waits for that; run it again when this computer is less busy`)
      }
      if (more.late?.signedout === '1') {
        return bad(`Claude Code says it is not logged in only after the ${more.waitS} s the gate block waits for that (lib/gate-block.tcl), so a signed out start reads as live`)
      }
      return bad(`the gate block cannot tell this session is signed out; on screen: "${clip(past.words, 140)}"`)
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
  if (!String(text ?? '').trim()) return bad('Claude Code wrote no conversation for the signed out turn')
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

/**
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
 * "Helper check on Claude Code <version>: N of N pass", or how many failed and how many are to confirm on a
 * real screen, then each failure and each one to confirm with its reason.
 */
export function summaryLine(version, results) {
  const passed = results.filter((r) => r.ok).length
  const failed = results.filter((r) => !r.ok && !r.confirm)
  const unsure = results.filter((r) => !r.ok && r.confirm)
  let head = `Helper check on Claude Code ${version}: ${passed} of ${results.length} pass`
  if (failed.length) head += `, ${failed.length} fail`
  if (unsure.length) head += `, ${unsure.length} to confirm on a real screen`
  if (!failed.length && !unsure.length) return head
  return `${head}. ${[...failed.map((r) => `FAIL ${r.title}: ${r.why}`), ...unsure.map((r) => `CONFIRM ${r.title}: ${r.why}`)].join('; ')}`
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
  try {
    words = wordsJobs(sources)
  } catch (error) {
    for (const j of JOBS.filter((x) => x.how === 'words')) set(j.id, bad(`could not read the rule: ${error.message}`))
  }
  for (const job of words) {
    if (!want.has(job.id)) continue
    if (!claude?.text?.length) {
      set(job.id, bad('could not run: there is no Claude Code text to read'))
      continue
    }
    const missing = missingWords(claude.text, job.fragments)
    const more = missing.length > 1 ? ` (and ${missing.length - 1} more of its words)` : ''
    set(job.id, missing.length ? toConfirm(`"${missing[0]}"${more} not found in Claude Code's text; may still be painted, confirm on a real screen`) : ok())
  }

  // The login status, FIRST: nothing below starts Claude Code unless a throwaway folder reads signed out.
  let notStarted = null
  if (jobs.some((j) => j.how !== 'words')) {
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
  let waitS = null
  try {
    waitS = readGateRules(sources.block).signedOutWaitS
  } catch (error) {
    for (const j of JOBS.filter((x) => x.how === 'painted')) set(j.id, bad(`could not read the rule: ${error.message}`))
  }
  for (const scene of waitS === null ? [] : scenes(waitS)) {
    const mine = Object.keys(scene.screens).filter((id) => want.has(id))
    if (mine.length === 0) continue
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
        const [row, past, late] = scene.screens[id].map((at) => rows[at] ?? null)
        set(id, [row, past, late].includes(null) ? bad(unpainted) : screenVerdict(id, row, { past, late, waitS }))
      }
    } catch (error) {
      for (const id of mine) set(id, bad(`could not run: ${clip(error?.message ?? error, 160)}`))
    }
  }

  // Print turns.
  if (want.has('flags') || want.has('expired')) {
    if (notStarted) {
      set('flags', bad(notStarted))
      set('expired', bad(notStarted))
    } else if (!deps?.printTurns) {
      set('flags', bad('could not run: no way to start Claude Code here'))
      set('expired', bad('could not run: no way to start Claude Code here'))
    } else {
      try {
        const turns = await deps.printTurns()
        set('flags', flagsVerdict(turns))
        set('expired', await loginExpiredVerdict(turns.transcript, turns.now))
      } catch (error) {
        set('flags', bad(`could not run: ${clip(error?.message ?? error, 160)}`))
        set('expired', bad(`could not run: ${clip(error?.message ?? error, 160)}`))
      }
    }
  }

  const results = jobs.map((j) => ({ id: j.id, title: j.title, ...(verdicts.get(j.id) ?? bad('could not run: nothing checked it')) }))
  const code = results.some((r) => !r.ok && !r.confirm) ? 1 : results.some((r) => r.confirm) ? 3 : 0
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
  return {
    version() {
      return run.claudeVersion(command, envFor(fresh('version')))
    },
    async paint(name, steps, { approve } = {}) {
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
      console.error(`claude: ${found.command}${found.binary !== found.command ? ` (text read from ${found.binary})` : ''}; tcl: ${tcl?.file ?? 'none'}; throwaway folders: ${base}`)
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
