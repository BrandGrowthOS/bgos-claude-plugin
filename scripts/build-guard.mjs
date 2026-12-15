#!/usr/bin/env node
/**
 * Report Windows startup risks in the four product source roots. This is a
 * text scanner, not a shell parser or an execution policy. It never executes
 * inspected text and has no exclusions or suppression comments.
 *
 * TEMP_LAUNCH is deliberately a documented heuristic: a launch operation and
 * a known temporary path expression must occur on the same or next line.
 * Computed paths that conceal their origin cannot be recognized statically.
 */
import fs from 'node:fs'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOTS = Object.freeze(['bin', 'lib', 'hooks', 'native'])
export const RULE_IDS = Object.freeze([
  'SCRIPT_RUNNER',
  'POLICY_BYPASS',
  'ENCODED_COMMAND',
  'SCHEDULED_TASK',
  'POWERSHELL',
  'WMI',
  'COMMAND_PROMPT',
  'HIDDEN_POWERSHELL',
  'TEMP_LAUNCH',
  'NEW_CONSOLE',
  'DETACHED',
  'SHOW_WINDOW',
  'ALLOC_CONSOLE',
  'HIDDEN_FLAG_NUMBER',
  'HIDDEN_STARTUP',
  'GUARD_ROOT_MISSING',
  'GUARD_LINK_SKIPPED',
  'GUARD_IO',
])

const textRules = [
  ['SCRIPT_RUNNER', /\b(?:WScript\.Shell|wscript(?:\.exe)?|cscript(?:\.exe)?)\b/gi],
  ['SCHEDULED_TASK', /\b(?:schtasks(?:\.exe)?|Register-ScheduledTask|New-ScheduledTask|Schedule\.Service|ITaskService)\b/gi],
  ['POWERSHELL', /\b(?:powershell|pwsh)(?:\.exe)?\b/gi],
  ['WMI', /\b(?:Get-CimInstance|Get-WmiObject|Win32_Process|wmic(?:\.exe)?)\b/gi],
  ['COMMAND_PROMPT', /\bcmd\.exe\b|\bcmd\s+\/c\b|\b(?:spawn(?:Sync)?|exec(?:File)?(?:Sync)?|Command::new)\s*\(\s*["'`]cmd["'`]|\bcomspec\b[^\r\n]*["'`]\/c["'`]|\bspawn(?:Sync)?\s*\(\s*["'`][^"'`\r\n]*\.(?:cmd|bat)(?=[\s"'`])(?![^\r\n]*\bshell\s*:\s*false\b)/gi],
]
const nativeRules = [
  ['NEW_CONSOLE', /\bCREATE_NEW_CONSOLE\b/g],
  ['DETACHED', /\bDETACHED_PROCESS\b/g],
  ['SHOW_WINDOW', /\b(?:ShowWindow(?:Async)?|SW_HIDE)\b/g],
  ['ALLOC_CONSOLE', /\bAllocConsole\b/g],
  // A hidden wShowWindow: SW_HIDE or 0. STARTF_USESHOWWINDOW with no visible value beside it is checked in scanContent.
  ['HIDDEN_STARTUP', /\b(?:wShowWindow|w_show_window)\s*[:=]\s*(?:SW_HIDE\b|(?:0[xXbBoO]0[0_]*|0[0_]*)(?:_?[ui](?:8|16|32|64|size))?(?![\w.]))/g],
]
// CREATE_NO_WINDOW (0x08000000) and DETACHED_PROCESS (0x00000008) written as numbers: alone, OR'ed in a list, or already summed.
// A hex number counts on any line that names flags. A decimal is too common (offsets, sizes), so it counts only on a line
// that names creation flags or a CreateProcess call, or on a line inside such a call that an earlier line opened.
const hiddenCreationBits = 0x08000000n | 0x8n
// A name for flags: flags, launch_flags, LAUNCH_FLAGS, dwFlags. A keyword that only ends in FLAGS (FILEFLAGS) is not one.
const flagsName = /(?<![A-Za-z0-9])flags?(?![A-Za-z0-9])|\bCreateProcess\w*/i
const camelFlagsName = /[a-z]Flags?(?![A-Za-z0-9])/
const launchCallLine = /\b(?:\w*creation_?flags|CreateProcess\w*)\b/i
// The code just before a "(" that opens a launch call. rustfmt writes a long call one argument per line.
const launchCallName = /\b(?:\w*creation_?flags|CreateProcess\w*)\s*$/i
const numberLiteral = /(?<![\w.])(0x[0-9a-f][0-9a-f_]*|0b[01][01_]*|0o[0-7][0-7_]*|\d[\d_]*)(?:[ui](?:8|16|32|64|size)|u?l{1,2})?(?![\w.])/gi
// STARTF_USESHOWWINDOW makes Windows use wShowWindow, and a zeroed STARTUPINFOW (mem::zeroed, Default::default) leaves
// it at 0, which is SW_HIDE. So the flag is reported unless a visible value is set beside it: a non-zero number, or an
// SW_ name other than SW_HIDE. A variable, a comparison or a type is not a visible value.
const startupShowFlag = /\bSTARTF_USESHOWWINDOW\b/g
const visibleShowValue = /\b(?:wShowWindow|w_show_window)\s*(?:=(?!=)|:)\s*\(?\s*(?:SW_(?!HIDE\b)[A-Z][A-Z0-9_]*\b|(0[xX][0-9a-fA-F][0-9a-fA-F_]*|0[bB][01][01_]*|0[oO][0-7][0-7_]*|\d[\d_]*)(?:_?[ui](?:8|16|32|64|size))?(?![\w.]))/g
// Beside: at most this many lines away (the same line counts), and not inside a { } block that the flag is outside of.
const besideLines = 3
// Rust lexing for nativeLayout: a raw string opener and a char literal (a lone quote is a lifetime).
const rawStringOpen = /b?r(#*)"/y
const charLiteral = /'(?:[^'\\\r\n]|\\(?:u\{[0-9a-fA-F]{1,6}\}|x[0-9a-fA-F]{2}|.))'/y
const shellOnLine = /\b(?:powershell|pwsh)(?:\.exe)?\b/i
const shellInvocation = /\bshell\s*\.\s*Run\b|\bshell\s*[:=]\s*true\b|\bexec(?:Sync)?\s*\((?![^\r\n]*\bshell\s*:\s*false\b)/i
const scriptCommand = /["'][^"'\r\n]*?\.(?:cmd|bat)(?=[\s"'])[^"'\r\n]*["']/gi
const launchOperation = /\b(?:spawn(?:Sync)?|exec(?:File(?:Sync)?|Sync)?|run|execute|start(?:Process)?|CreateProcessW|Start-Process|Command::new)\s*\(|\bStart-Process\b|\.Run\b|(?:^|\s)&\s+\S/i
const temporaryPath = /%(?:TEMP|TMP)%|\$env:(?:TEMP|TMP)\b|\bprocess\.env\.(?:TEMP|TMP)\b|\bprocess\.env\[\s*["'`](?:TEMP|TMP)["'`]\s*\]|\bos\.tmpdir\s*\(\s*\)|\btmpdir\s*\(\s*\)|\btemp_dir\s*\(\s*\)|\bGetTempPath(?:2)?W\b|\b[A-Z]:[\\/]+Windows[\\/]+Temp(?:[\\/]+|\b)/i

const slashPath = (value) => String(value).replace(/\\/g, '/')
const isNative = (file) => /^native(?:\/|$)/i.test(slashPath(file))
const finding = (file, line, ruleId, matchedText) => ({ file: slashPath(file), line, ruleId, matchedText })

/** Extension checks are independent of file contents, including binary data. */
export function scanPath(file) {
  const path = slashPath(file)
  if (/\.vbs$/i.test(path)) return [finding(path, 1, 'SCRIPT_RUNNER', basename(path))]
  if (/\.ps1$/i.test(path)) return [finding(path, 1, 'POWERSHELL', basename(path))]
  return []
}

function addMatches(results, file, line, text, ruleId, pattern) {
  pattern.lastIndex = 0
  for (const match of text.matchAll(pattern)) results.push(finding(file, line, ruleId, match[0]))
}

// A raw string opener (r"..", r#".."#, br"..") at a column that does not continue a word.
function rawStringAt(line, at) {
  if (/\w/.test(line[at - 1] ?? '')) return null
  rawStringOpen.lastIndex = at
  return rawStringOpen.exec(line)
}

/**
 * One pass over a native (Rust) source that skips strings, raw strings, char literals and comments, nested block
 * comments included. For each line it gives the brace depth before every column, which columns are code (1) and
 * which sit in a string, a char or a comment (0), and for a line that starts inside a launch call an earlier line
 * opened, launchEnd: the column just after that call's own closing paren, or the line's length while the call is
 * still open. A call that never closes stays open to the end of the file.
 */
function nativeLayout(lines) {
  const layout = []
  let mode = 'code'
  let comments = 0
  let rawClose = ''
  let braces = 0
  let launches = 0
  const parens = []
  for (const line of lines) {
    const depth = new Int32Array(line.length + 1)
    const code = new Uint8Array(line.length + 1)
    let open = launches > 0
    let launchEnd = open ? line.length : -1
    let at = 0
    const step = (count, inCode = true) => {
      const end = Math.min(line.length, at + count)
      while (at < end) {
        code[at] = inCode ? 1 : 0
        depth[at++] = braces
      }
    }
    while (at < line.length) {
      const char = line[at]
      const raw = mode === 'code' && (char === 'r' || char === 'b') ? rawStringAt(line, at) : null
      if (mode === 'block') {
        const marker = line.startsWith('/*', at) || line.startsWith('*/', at)
        if (line.startsWith('/*', at)) comments++
        else if (line.startsWith('*/', at) && --comments === 0) mode = 'code'
        step(marker ? 2 : 1, false)
      } else if (mode === 'string') {
        if (char === '"') mode = 'code'
        step(char === '\\' ? 2 : 1, false)
      } else if (mode === 'raw') {
        const closes = line.startsWith(rawClose, at)
        if (closes) mode = 'code'
        step(closes ? rawClose.length : 1, false)
      } else if (line.startsWith('//', at)) {
        step(line.length - at, false)
      } else if (line.startsWith('/*', at)) {
        mode = 'block'
        comments = 1
        step(2, false)
      } else if (raw) {
        mode = 'raw'
        rawClose = '"' + raw[1]
        step(raw[0].length, false)
      } else if (char === '"') {
        mode = 'string'
        step(1, false)
      } else if (char === "'") {
        charLiteral.lastIndex = at
        // A char literal is not code; a lone quote is a lifetime, which is.
        if (charLiteral.test(line)) step(charLiteral.lastIndex - at, false)
        else step(1)
      } else if (char === '(') {
        const launch = launchCallName.test(line.slice(0, at))
        parens.push(launch)
        if (launch) launches++
        step(1)
      } else if (char === ')') {
        step(1)
        if (parens.pop()) launches--
        if (open && launches === 0) {
          open = false
          launchEnd = at
        }
      } else if (char === '{') {
        step(1)
        braces++
      } else if (char === '}') {
        braces--
        step(1)
      } else {
        step(1)
      }
    }
    depth[line.length] = braces
    layout.push({ depth, code, launchEnd })
  }
  return layout
}

function hiddenFlagFindings(file, lineNumber, text, launchEnd = -1) {
  const result = []
  const check = (segment, anyNumber) => {
    for (const match of segment.matchAll(numberLiteral)) {
      if (!anyNumber && !/^0[xbo]/i.test(match[1])) continue
      if ((BigInt(match[1].replace(/_/g, '')) & hiddenCreationBits) !== 0n) result.push(finding(file, lineNumber, 'HIDDEN_FLAG_NUMBER', match[1]))
    }
  }
  // Inside a launch call an earlier line opened, every number up to the call's own closing paren counts, as on the call line.
  if (launchEnd >= 0) check(text.slice(0, launchEnd), true)
  const rest = launchEnd >= 0 ? text.slice(launchEnd) : text
  if (flagsName.test(rest) || camelFlagsName.test(rest)) check(rest, launchCallLine.test(rest))
  return result
}

// A visible value counts only where it starts in code, so a comment or a string that holds one switches nothing off.
function visibleShowValues(lines, layout) {
  const values = []
  lines.forEach((text, line) => {
    for (const match of text.matchAll(visibleShowValue)) {
      if (!layout[line].code[match.index]) continue
      if (match[1] === undefined || BigInt(match[1].replace(/_/g, '')) !== 0n) values.push({ line, column: match.index })
    }
  })
  return values
}

// A value is beside the flag when it is at most besideLines away and nothing between them, braces included, is
// shallower than the value itself: so not in an if branch, a closure or another function the flag is outside of.
function showValueBeside(layout, flag, value) {
  if (Math.abs(flag.line - value.line) > besideLines) return false
  const [from, to] = flag.line < value.line || (flag.line === value.line && flag.column < value.column) ? [flag, value] : [value, flag]
  let shallowest = Infinity
  for (let line = from.line; line <= to.line; line++) {
    const { depth } = layout[line]
    const last = line === to.line ? to.column : depth.length - 1
    for (let column = line === from.line ? from.column : 0; column <= last; column++) shallowest = Math.min(shallowest, depth[column])
  }
  return layout[value.line].depth[value.column] === shallowest
}

function switchFindings(file, lineNumber, text, nextLine = '') {
  const result = []
  const hasShell = shellOnLine.test(text)
  const pattern = /(^|[\s"',(\[])([-/])([a-z]+)(?=$|[\s"':,])/gi
  for (const match of text.matchAll(pattern)) {
    const name = match[3].toLowerCase()
    if (name.length <= 2 && !hasShell) continue
    const tokenStart = match.index + match[1].length
    const tokenEnd = match.index + match[0].length
    const suffix = text.slice(tokenEnd)
    const valueShape = /^([\s"':,]*)([a-z0-9]+)(?=$|[\s"':,;)}|`])/i
    const argument = valueShape.exec(suffix)
    // An argument list can hold one token on each line, so a switch that ends its line takes the next line's first token.
    const nextValue = !argument && /^[\s"':,]*$/.test(suffix) ? valueShape.exec(nextLine) : null
    const value = (argument ?? nextValue)?.[2].toLowerCase() ?? ''
    const token = match[2] + match[3]
    const openingQuote = argument && /(["'])\s*$/.exec(argument[1])?.[1]
    const closingQuoteLength = openingQuote && suffix[argument[0].length] === openingQuote ? 1 : 0
    const sourceMatch = argument ? text.slice(tokenStart, tokenEnd + argument[0].length + closingQuoteLength) : nextValue ? `${token} ${nextValue[2]}` : token
    if ((name === 'ep' || (name.length >= 2 && 'executionpolicy'.startsWith(name))) && value === 'bypass') {
      result.push(finding(file, lineNumber, 'POLICY_BYPASS', sourceMatch))
    }
    if (name === 'ec' || 'encodedcommand'.startsWith(name)) result.push(finding(file, lineNumber, 'ENCODED_COMMAND', token))
    if ('windowstyle'.startsWith(name) && (value === '1' || (value.length > 0 && 'hidden'.startsWith(value)))) {
      result.push(finding(file, lineNumber, 'HIDDEN_POWERSHELL', sourceMatch))
    }
  }
  return result
}

/** Scan text without reading, writing, launching or logging anything. */
export function scanContent(file, content) {
  const text = String(content)
  const lines = text.split(/\r?\n/)
  const result = []
  const native = isNative(file)
  const layout = native ? nativeLayout(lines) : []
  const visible = native ? visibleShowValues(lines, layout) : []
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    for (const [ruleId, pattern] of textRules) addMatches(result, file, index + 1, line, ruleId, pattern)
    result.push(...switchFindings(file, index + 1, line, lines[index + 1]))
    if (shellInvocation.test(line)) addMatches(result, file, index + 1, line, 'COMMAND_PROMPT', scriptCommand)
    if (native) {
      for (const [ruleId, pattern] of nativeRules) addMatches(result, file, index + 1, line, ruleId, pattern)
      result.push(...hiddenFlagFindings(file, index + 1, line, layout[index].launchEnd))
      for (const match of line.matchAll(startupShowFlag)) {
        const flag = { line: index, column: match.index }
        if (!visible.some((value) => showValueBeside(layout, flag, value))) result.push(finding(file, index + 1, 'HIDDEN_STARTUP', match[0]))
      }
    }
    if (launchOperation.test(line)) {
      const adjacent = [line, lines[index + 1]].filter((value) => value !== undefined)
      const match = adjacent.map((value) => temporaryPath.exec(value)).find(Boolean)
      if (match) result.push(finding(file, index + 1, 'TEMP_LAUNCH', match[0]))
    }
  }
  return result
}

function containedPath(file, folder) {
  const candidate = slashPath(file).toLowerCase()
  const parent = slashPath(folder).replace(/\/+$/, '').toLowerCase()
  return candidate === parent || candidate.startsWith(parent + '/')
}

function describeError(error) {
  return typeof error?.code === 'string' ? error.code : 'READ_FAILED'
}

/**
 * Read the four roots and return findings without printing or changing files.
 * Directory and file links are reported and never followed. The optional
 * strict folder changes the result code, not the set of findings collected.
 */
export function scan(root, { strict } = {}) {
  const base = resolve(root)
  const results = []
  const inspectedPaths = new Set()
  let strictFolder
  if (strict !== undefined) {
    const target = resolve(base, strict)
    const rel = relative(base, target)
    if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
      return { findings: [finding(slashPath(strict), 1, 'GUARD_ROOT_MISSING', 'OUTSIDE_SCAN_ROOT')], counts: countsOf([finding(slashPath(strict), 1, 'GUARD_ROOT_MISSING', 'OUTSIDE_SCAN_ROOT')]), exitCode: 1 }
    }
    strictFolder = slashPath(rel || '.')
  }

  function visit(path, rel, requiredRoot = false) {
    inspectedPaths.add(slashPath(rel).toLowerCase())
    let info
    try {
      info = fs.lstatSync(path)
    } catch (error) {
      results.push(finding(rel, 1, requiredRoot && error?.code === 'ENOENT' ? 'GUARD_ROOT_MISSING' : 'GUARD_IO', describeError(error)))
      return
    }
    if (info.isSymbolicLink()) {
      results.push(finding(rel, 1, 'GUARD_LINK_SKIPPED', 'LINK_NOT_FOLLOWED'))
      return
    }
    if (info.isDirectory()) {
      let entries
      try {
        entries = fs.readdirSync(path).sort()
      } catch (error) {
        results.push(finding(rel, 1, 'GUARD_IO', describeError(error)))
        return
      }
      for (const name of entries) visit(resolve(path, name), rel + '/' + name)
      return
    }
    if (!info.isFile()) {
      results.push(finding(rel, 1, 'GUARD_IO', 'NOT_REGULAR_FILE'))
      return
    }
    results.push(...scanPath(rel))
    try {
      const bytes = fs.readFileSync(path)
      if (!bytes.subarray(0, 8192).includes(0)) results.push(...scanContent(rel, bytes.toString('utf8')))
    } catch (error) {
      results.push(finding(rel, 1, 'GUARD_IO', describeError(error)))
    }
  }

  for (const name of ROOTS) {
    visit(resolve(base, name), name, true)
  }
  // Use only paths already reached through the no-follow traversal. Looking
  // up an otherwise missing strict descendant could follow a skipped link.
  const blockingAncestor = strictFolder && results.some((item) =>
    ['GUARD_LINK_SKIPPED', 'GUARD_ROOT_MISSING', 'GUARD_IO'].includes(item.ruleId) && containedPath(strictFolder, item.file))
  if (strictFolder && strictFolder !== '.' && !blockingAncestor && !inspectedPaths.has(strictFolder.toLowerCase())) {
    results.push(finding(strictFolder, 1, 'GUARD_ROOT_MISSING', 'NOT_IN_SCAN_TREE'))
  }
  results.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.ruleId.localeCompare(b.ruleId) || a.matchedText.localeCompare(b.matchedText))
  const exitCode = strictFolder === '.'
    ? Number(results.length > 0)
    : Number(strictFolder !== undefined && (blockingAncestor || results.some((item) => containedPath(item.file, strictFolder))))
  return { findings: results, counts: countsOf(results), exitCode }
}

function countsOf(findings) {
  const counts = Object.fromEntries(RULE_IDS.map((id) => [id, 0]))
  for (const item of findings) counts[item.ruleId]++
  return counts
}

export function main(args = process.argv.slice(2), cwd = process.cwd()) {
  let strict
  let jsonPath
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if ((arg === '--strict' || arg === '--json') && args[index + 1] && !args[index + 1].startsWith('--')) {
      if (arg === '--strict') strict = args[++index]
      else jsonPath = args[++index]
    } else {
      process.stderr.write('Usage: node scripts/build-guard.mjs [--strict <folder>] [--json <path>]\n')
      return 2
    }
  }
  const report = scan(cwd, { strict })
  for (const item of report.findings) process.stdout.write(`${item.file}:${item.line} ${item.ruleId} ${item.matchedText}\n`)
  for (const ruleId of RULE_IDS) process.stdout.write(`${ruleId}: ${report.counts[ruleId]}\n`)
  if (jsonPath !== undefined) {
    try {
      fs.writeFileSync(resolve(cwd, jsonPath), JSON.stringify({ findings: report.findings, counts: report.counts }, null, 2) + '\n')
    } catch (error) {
      process.stderr.write(`GUARD_IO ${describeError(error)}\n`)
      return strict === undefined ? 0 : 1
    }
  }
  return report.exitCode
}

// Node keeps a link in argv[1] and gives import.meta.url the real path, so compare real paths.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main()
