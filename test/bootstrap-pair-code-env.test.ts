/**
 * The one click bootstraps (bin/hoai-bootstrap.sh and bin/hoai-bootstrap.ps1) with the pair code in
 * HOAI_CODE instead of --pair-code / -PairCode.
 *
 * Each script's own argument block and its own pair step are cut out of the real file and run in a
 * real bash or pwsh, with `node` replaced by a stub that prints its argv, what arrived on its standard
 * input, and whether HOAI_CODE reached it. Nothing else of the bootstrap runs: no installer, no claude.
 *
 *   code only in HOAI_CODE  pairing gets it on stdin (--code-stdin), never in its argv or environment
 *   code only as argument   the pair line is exactly today's: the code is its first argument
 *   both                    the argument wins, one line says so, the HOAI_CODE code goes nowhere
 *   neither                 creds-missing, as today
 *
 * The bash stub also names every environment variable whose value holds a code, so a test can say
 * the code is exported under no name at all. Every output is read with its line endings trimmed:
 * pwsh on Windows ends each line with \r\n.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { bashOrSkip } from './helpers/posix-bash.ts'
import { scratchDir } from './helpers/scratch-dirs'

const ENV_CODE = 'BGOS-ENVB-4M'
const ARG_CODE = 'BGOS-ARGB-8T'
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const sh = readFileSync(join(repoRoot, 'bin', 'hoai-bootstrap.sh'), 'utf8')
const ps1 = readFileSync(join(repoRoot, 'bin', 'hoai-bootstrap.ps1'), 'utf8')

/** The text from the first line holding `from` up to (not including) the first later line holding `to`. */
function between(text: string, from: string, to: string): string {
  const start = text.indexOf(from)
  assert.ok(start > -1, `no ${from}`)
  const end = text.indexOf(to, start + from.length)
  assert.ok(end > -1, `no ${to} after ${from}`)
  return text.slice(text.lastIndexOf('\n', start) + 1, text.lastIndexOf('\n', end) + 1)
}

type Outcome = {
  status: number | null
  out: string
  argv: string
  stdin: string
  childHasEnvCode: boolean
  /** The names of the child's environment variables whose value holds a code (bash stub only). */
  envNamesHoldingCode: string[]
}

/** What a run printed, with every line ending trimmed first, so no comparison below sees a \r. */
function read(status: number | null, raw: string): Outcome {
  const out = raw.replace(/\r\n?/g, '\n')
  const lines = out.split('\n')
  const argv = lines.find((line) => line.startsWith('ARGV')) ?? ''
  const stdin = /STDIN \[([^\]]*)\]/.exec(out)?.[1] ?? ''
  const envNamesHoldingCode = lines.filter((line) => line.startsWith('ENV_HOLDS_CODE ')).map((line) => line.slice('ENV_HOLDS_CODE '.length))
  return { status, out, argv, stdin, childHasEnvCode: out.includes('CHILD_HAS_HOAI_CODE'), envNamesHoldingCode }
}

/** The pair line of a -PairCode run, exactly as today: the code first, then the flags. */
const PS1_ARGUMENT_PAIR_LINE = new RegExp(`^ARGV \\[[^\\]]*bgos-pair\\.mjs\\] \\[${ARG_CODE}\\] \\[--assistant-id\\] \\[1175\\] \\[--backend\\] \\[https://api\\.brandgrowthos\\.ai/api/v1\\]$`)

test('pwsh output is compared with its line endings trimmed (Windows ends each line with \\r\\n)', () => {
  const windows = 'ARGV [C:\\tools\\bin\\bgos-pair.mjs] [' + ARG_CODE + '] [--assistant-id] [1175] [--backend] [https://api.brandgrowthos.ai/api/v1]\r\nSTDIN []\r\nDONE\r\n'
  const run = read(0, windows)
  assert.match(run.argv, PS1_ARGUMENT_PAIR_LINE)
  assert.equal(run.stdin, '')
  assert.ok(!run.out.includes('\r'), JSON.stringify(run.out))
  assert.deepEqual(run.out.split('\n').filter((line) => line === 'DONE'), ['DONE'])
})

// -- bash -----------------------------------------------------------------------------------------

/**
 * Every variable name hoai-bootstrap.sh assigns. A test puts each one, empty, in the environment the
 * script starts with: bash keeps a name that came in the environment exported when the script assigns
 * it, so a copy of the code in any of them would reach every child.
 */
function shAssignedNames(): string[] {
  const names = new Set<string>()
  for (const match of sh.matchAll(/^[ \t]*(?:local[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)=/gm)) names.add(match[1])
  for (const keep of ['PATH', 'HOME', 'IFS']) names.delete(keep)
  return [...names].sort()
}

function runSh(bash: string, args: string[], envCode?: string, parentEnv: Record<string, string> = {}): Outcome {
  const workdir = scratchDir('bootstrap-sh-code-')
  const script = [
    'step() { :; }',
    "say() { printf '%s\\n' \"$1\"; }",
    "fail() { printf 'FAIL %s\\n' \"$1\"; exit 9; }",
    'node() {',
    "  printf 'ARGV'; for a in \"$@\"; do printf ' [%s]' \"$a\"; done; printf '\\n'",
    // The stub's own names start with STUB_, which the script never assigns, so the parent environment
    // that shAssignedNames() builds can never export one of them.
    '  STUB_IN=""; IFS= read -r STUB_IN || true',
    "  printf 'STDIN [%s]\\n' \"$STUB_IN\"",
    "  if [ -n \"${HOAI_CODE+x}\" ] || env | grep -q '^HOAI_CODE='; then printf 'CHILD_HAS_HOAI_CODE\\n'; fi",
    // A real child (env) lists what this child was given; only the names of the ones holding a code are printed.
    '  env | while IFS= read -r STUB_KV; do',
    `    case "$STUB_KV" in *${ENV_CODE}*|*${ARG_CODE}*) printf 'ENV_HOLDS_CODE %s\\n' "\${STUB_KV%%=*}" ;; esac`,
    '  done',
    '  return 0',
    '}',
    between(sh, '# --- arguments', '# --- resolved locations'),
    `WORKDIR=${JSON.stringify(workdir)}`,
    'TOOLS_ROOT=/tools',
    between(sh, "step 'pair'", "step 'preflight'"),
    "printf 'DONE\\n'",
  ].join('\n')
  const env: Record<string, string> = { ...parentEnv, PATH: process.env.PATH ?? '/usr/bin:/bin' }
  if (envCode !== undefined) env.HOAI_CODE = envCode
  const result = spawnSync(bash, ['-c', script, 'bash', ...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 })
  return read(result.status, `${result.stdout}${result.stderr}`)
}

test('hoai-bootstrap.sh: the code only in HOAI_CODE reaches pairing on stdin, never in its argv or environment', (t) => {
  const bash = bashOrSkip(t)
  if (!bash) return
  const run = runSh(bash, ['--assistant-id', '1175'], ENV_CODE)
  assert.match(run.out, /DONE/, run.out)
  assert.equal(run.stdin, ENV_CODE, run.out)
  assert.match(run.argv, /\[\/tools\/bin\/bgos-pair\.mjs\]/)
  assert.match(run.argv, /\[--code-stdin\]/)
  assert.match(run.argv, /\[--assistant-id\] \[1175\]/)
  assert.ok(!run.argv.includes(ENV_CODE), run.argv)
  assert.equal(run.childHasEnvCode, false, run.out)
  assert.deepEqual(run.envNamesHoldingCode, [], run.out)
  assert.equal(run.out.split(ENV_CODE).length, 2, 'the code shows only where the stub printed its stdin')
  // One line says where the code came from, by name only.
  const notes = run.out.split('\n').filter((line) => line.includes('HOAI_CODE'))
  assert.deepEqual(notes, ['[hoai] using the pair code from HOAI_CODE.'], run.out)
  // Spaces around the code are trimmed, as bgos-pair trims them.
  assert.equal(runSh(bash, ['--assistant-id', '1175'], ` \t${ENV_CODE}  `).stdin, ENV_CODE)
})

test('hoai-bootstrap.sh: the code is exported under no name, even when the parent environment holds every name the script assigns', (t) => {
  const bash = bashOrSkip(t)
  if (!bash) return
  const names = shAssignedNames()
  assert.ok(names.includes('PAIR_CODE') && names.includes('PAIR_CODE_FROM_ENV'), names.join(' '))
  assert.ok(!names.some((name) => name.startsWith('STUB_')), 'the stub keeps its own names apart from the script')
  // Empty, as a parent shell that ran `export PAIR_CODE=` (or once sourced another installer) leaves them.
  const parentEnv = Object.fromEntries(names.map((name) => [name, '']))
  const holding: Record<string, string[]> = {}
  for (const [label, args, envCode] of [
    ['the code only in HOAI_CODE', ['--assistant-id', '1175'], ENV_CODE],
    ['the code as --pair-code', ['--pair-code', ARG_CODE, '--assistant-id', '1175'], undefined],
    ['both', ['--pair-code', ARG_CODE, '--assistant-id', '1175'], ENV_CODE],
  ] as const) {
    const run = runSh(bash, [...args], envCode, parentEnv)
    assert.match(run.out, /DONE/, `${label}: ${run.out}`)
    assert.match(run.argv, /bgos-pair\.mjs/, `${label}: pairing ran`)
    assert.equal(run.childHasEnvCode, false, `${label}: ${run.out}`)
    holding[label] = run.envNamesHoldingCode
  }
  // Every path at once, so a failure names each one whose pairing child got the code, and under which name.
  assert.deepEqual(holding, { 'the code only in HOAI_CODE': [], 'the code as --pair-code': [], both: [] })
})

test('hoai-bootstrap.sh: --pair-code pairs exactly as today, the code first on the pair line', (t) => {
  const bash = bashOrSkip(t)
  if (!bash) return
  const run = runSh(bash, ['--pair-code', ARG_CODE, '--assistant-id', '1175'])
  assert.match(run.out, /DONE/, run.out)
  assert.equal(run.argv, `ARGV [/tools/bin/bgos-pair.mjs] [${ARG_CODE}] [--assistant-id] [1175] [--backend] [https://api.brandgrowthos.ai/api/v1]`)
  assert.equal(run.stdin, '')
  assert.deepEqual(run.envNamesHoldingCode, [], run.out)
  assert.ok(!run.out.includes('HOAI_CODE'), run.out)
})

test('hoai-bootstrap.sh: with both, --pair-code wins, one line says so, and the HOAI_CODE code goes nowhere', (t) => {
  const bash = bashOrSkip(t)
  if (!bash) return
  const run = runSh(bash, ['--pair-code', ARG_CODE, '--assistant-id', '1175'], ENV_CODE)
  assert.match(run.out, /DONE/, run.out)
  assert.equal(run.argv, `ARGV [/tools/bin/bgos-pair.mjs] [${ARG_CODE}] [--assistant-id] [1175] [--backend] [https://api.brandgrowthos.ai/api/v1]`)
  assert.equal(run.stdin, '')
  assert.equal(run.childHasEnvCode, false, run.out)
  assert.deepEqual(run.envNamesHoldingCode, [], run.out)
  assert.ok(!run.out.includes(ENV_CODE), run.out)
  assert.equal(run.out.split('\n').filter((line) => line.includes('HOAI_CODE')).length, 1, run.out)
})

test('hoai-bootstrap.sh: with neither, creds-missing as today, and a HOAI_CODE of only spaces counts as none', (t) => {
  const bash = bashOrSkip(t)
  if (!bash) return
  for (const envCode of [undefined, '   ', ' \t ']) {
    const run = runSh(bash, ['--assistant-id', '1175'], envCode)
    assert.match(run.out, /FAIL creds-missing/, `${JSON.stringify(envCode)}: ${run.out}`)
    assert.equal(run.argv, '', 'pairing never ran')
    assert.ok(!run.out.includes('HOAI_CODE'), `${JSON.stringify(envCode)}: ${run.out}`)
  }
})

// -- PowerShell -----------------------------------------------------------------------------------

const PWSH = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], { timeout: 60_000 }).status === 0
const skipPwsh = PWSH ? false : 'pwsh is not installed'

function runPs1(args: string[], envCode?: string): Outcome {
  const dir = scratchDir('bootstrap-ps1-code-')
  const file = join(dir, 'slice.ps1')
  // The script's own creds check sits after the workdir step, so it is taken from the file as it is.
  const credsCheck = "if (-not $PairCode) { Fail 'creds-missing' }"
  assert.ok(ps1.includes(credsCheck), 'the creds check is still in the bootstrap')
  writeFileSync(
    file,
    [
      between(ps1, 'param(', '# --- resolved locations'),
      credsCheck,
      'function node {',
      "    $line = 'ARGV'",
      "    foreach ($a in $args) { $line += ' [' + $a + ']' }",
      '    Say $line',
      "    $in = (@($input) -join '').Trim()",
      "    Say ('STDIN [' + $in + ']')",
      // A real child says whether HOAI_CODE reached it: PowerShell's own Env: view can disagree.
      "    $seen = & $env:HOAI_TEST_NODE -e \"process.stdout.write(String('HOAI_CODE' in process.env))\"",
      "    if ($seen -ne 'false' -or (Test-Path Env:HOAI_CODE)) { Say 'CHILD_HAS_HOAI_CODE' }",
      '    $global:LASTEXITCODE = 0',
      '}',
      `$Workdir = '${dir}'`,
      "$PluginRoot = '/tools'",
      between(ps1, "Step 'pair'", "Step 'preflight'"),
      "Say 'DONE'",
      '',
    ].join('\n'),
  )
  const env: Record<string, string> = { ...process.env as Record<string, string>, HOAI_TEST_NODE: process.execPath }
  delete env.HOAI_CODE
  if (envCode !== undefined) env.HOAI_CODE = envCode
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', file, ...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 })
  return read(result.status, `${result.stdout}${result.stderr}`)
}

test('hoai-bootstrap.ps1: the code only in HOAI_CODE reaches pairing on stdin, never in its argv or environment', { skip: skipPwsh, timeout: 180_000 }, () => {
  const run = runPs1(['-AssistantId', '1175'], ENV_CODE)
  assert.match(run.out, /DONE/, run.out)
  assert.equal(run.stdin, ENV_CODE, run.out)
  assert.match(run.argv, /\[--code-stdin\]/)
  assert.match(run.argv, /\[--assistant-id\] \[1175\]/)
  assert.ok(!run.argv.includes(ENV_CODE), run.argv)
  assert.equal(run.childHasEnvCode, false, run.out)
  assert.equal(run.out.split(ENV_CODE).length, 2, 'the code shows only where the stub printed its stdin')
  // One line says where the code came from, by name only.
  const notes = run.out.split('\n').filter((line) => line.includes('HOAI_CODE'))
  assert.deepEqual(notes, ['[hoai] using the pair code from HOAI_CODE.'], run.out)
})

test('hoai-bootstrap.ps1: -PairCode pairs exactly as today, the code first on the pair line', { skip: skipPwsh, timeout: 180_000 }, () => {
  const run = runPs1(['-PairCode', ARG_CODE, '-AssistantId', '1175'])
  assert.match(run.out, /DONE/, run.out)
  // read() trimmed the line ending, so the $ holds on Windows too (pwsh ends each line with \r\n there).
  assert.match(run.argv, PS1_ARGUMENT_PAIR_LINE)
  assert.equal(run.stdin, '')
  assert.ok(!run.out.includes('HOAI_CODE'), run.out)
})

test('hoai-bootstrap.ps1: with both, -PairCode wins, one line says so, and the HOAI_CODE code goes nowhere', { skip: skipPwsh, timeout: 180_000 }, () => {
  const run = runPs1(['-PairCode', ARG_CODE, '-AssistantId', '1175'], ENV_CODE)
  assert.match(run.out, /DONE/, run.out)
  assert.match(run.argv, new RegExp(`\\[${ARG_CODE}\\]`))
  assert.equal(run.stdin, '')
  assert.equal(run.childHasEnvCode, false, run.out)
  assert.ok(!run.out.includes(ENV_CODE), run.out)
  assert.equal(run.out.split('\n').filter((line) => line.includes('HOAI_CODE')).length, 1, run.out)
})

test('hoai-bootstrap.ps1: with neither, creds-missing as today, and a HOAI_CODE of only spaces counts as none', { skip: skipPwsh, timeout: 180_000 }, () => {
  for (const envCode of [undefined, '   ', ' \t ']) {
    const run = runPs1(['-AssistantId', '1175'], envCode)
    assert.match(run.out, /::hoa-fail::creds-missing/, `${JSON.stringify(envCode)}: ${run.out}`)
    assert.equal(run.argv, '', 'pairing never ran')
    assert.ok(!run.out.includes('HOAI_CODE'), `${JSON.stringify(envCode)}: ${run.out}`)
  }
})
