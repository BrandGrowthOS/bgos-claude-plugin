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

type Outcome = { status: number | null, out: string, argv: string, stdin: string, childHasEnvCode: boolean }

function read(status: number | null, out: string): Outcome {
  const argv = out.split('\n').find((line) => line.startsWith('ARGV')) ?? ''
  const stdin = /STDIN \[([^\]]*)\]/.exec(out)?.[1] ?? ''
  return { status, out, argv, stdin, childHasEnvCode: out.includes('CHILD_HAS_HOAI_CODE') }
}

// -- bash -----------------------------------------------------------------------------------------

function runSh(bash: string, args: string[], envCode?: string): Outcome {
  const workdir = scratchDir('bootstrap-sh-code-')
  const script = [
    'step() { :; }',
    "say() { printf '%s\\n' \"$1\"; }",
    "fail() { printf 'FAIL %s\\n' \"$1\"; exit 9; }",
    'node() {',
    "  printf 'ARGV'; for a in \"$@\"; do printf ' [%s]' \"$a\"; done; printf '\\n'",
    '  line=""; IFS= read -r line || true',
    "  printf 'STDIN [%s]\\n' \"$line\"",
    "  if [ -n \"${HOAI_CODE+x}\" ] || env | grep -q '^HOAI_CODE='; then printf 'CHILD_HAS_HOAI_CODE\\n'; fi",
    '  return 0',
    '}',
    between(sh, '# --- arguments', '# --- resolved locations'),
    `WORKDIR=${JSON.stringify(workdir)}`,
    'TOOLS_ROOT=/tools',
    between(sh, "step 'pair'", "step 'preflight'"),
    "printf 'DONE\\n'",
  ].join('\n')
  const env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin' }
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
  assert.equal(run.out.split(ENV_CODE).length, 2, 'the code shows only where the stub printed its stdin')
})

test('hoai-bootstrap.sh: --pair-code pairs exactly as today, the code first on the pair line', (t) => {
  const bash = bashOrSkip(t)
  if (!bash) return
  const run = runSh(bash, ['--pair-code', ARG_CODE, '--assistant-id', '1175'])
  assert.match(run.out, /DONE/, run.out)
  assert.equal(run.argv, `ARGV [/tools/bin/bgos-pair.mjs] [${ARG_CODE}] [--assistant-id] [1175] [--backend] [https://api.brandgrowthos.ai/api/v1]`)
  assert.equal(run.stdin, '')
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
  assert.ok(!run.out.includes(ENV_CODE), run.out)
  assert.equal(run.out.split('\n').filter((line) => line.includes('HOAI_CODE')).length, 1, run.out)
})

test('hoai-bootstrap.sh: with neither, creds-missing as today', (t) => {
  const bash = bashOrSkip(t)
  if (!bash) return
  const run = runSh(bash, ['--assistant-id', '1175'])
  assert.match(run.out, /FAIL creds-missing/, run.out)
  assert.equal(run.argv, '')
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
})

test('hoai-bootstrap.ps1: -PairCode pairs exactly as today, the code first on the pair line', { skip: skipPwsh, timeout: 180_000 }, () => {
  const run = runPs1(['-PairCode', ARG_CODE, '-AssistantId', '1175'])
  assert.match(run.out, /DONE/, run.out)
  assert.match(run.argv, new RegExp(`^ARGV \\[[^\\]]*bgos-pair\\.mjs\\] \\[${ARG_CODE}\\] \\[--assistant-id\\] \\[1175\\] \\[--backend\\] \\[https://api\\.brandgrowthos\\.ai/api/v1\\]$`))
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

test('hoai-bootstrap.ps1: with neither, creds-missing as today', { skip: skipPwsh, timeout: 180_000 }, () => {
  const run = runPs1(['-AssistantId', '1175'])
  assert.match(run.out, /::hoa-fail::creds-missing/, run.out)
  assert.equal(run.argv, '')
})
