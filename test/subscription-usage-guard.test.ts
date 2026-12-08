import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const root = new URL('../', import.meta.url)
const forbidden = /\.credentials|credentials\.json|\.claude\.json|auth\.json|\.codex\b|keychain|find-generic-password|secret-tool|CLAUDE_CODE_OAUTH_TOKEN|access[_-]?token|refresh[_-]?token|oauth\/usage|wham\/usage|api\.anthropic\.com|chatgpt\.com/i
const usageModules = ['lib/subscription-usage.mjs', 'lib/subscription-usage-store.mjs']

// Written exceptions (review rvproviderfix3 F4, mission 562 goal 3). Each
// takes out only the exact words it names, in its own file, and the rest of
// the line is still checked. Names are built from pieces so these lines pass.
const OAUTH_VAR = ['CLAUDE', 'CODE', 'OAUTH', 'TOKEN'].join('_')
const PAIRING_FILE = ['credentials', 'json'].join('\\.')
const exceptions: { file: string; words: RegExp; why: string }[] = [
  {
    file: 'lib/claude-code-brain.mjs',
    words: new RegExp(`^\\+\\s*'${OAUTH_VAR}(_FILE_DESCRIPTOR)?',$`),
    why:
      "The provider brain's strip list: a provider agent's claude has these variables CLEARED from its environment, so no Claude sign in rides beside the provider. The list names them to delete them and never reads a value.",
  },
  {
    file: 'test/claude-code-brain.test.ts',
    words: new RegExp(`${OAUTH_VAR}(: |, | = )('oauth-[a-z0-9-]+'|undefined)`, 'g'),
    why:
      "The tests of that strip list: a made up value ('oauth-...') is put in the launch environment and must be gone for a provider brain, or kept for an account brain. No sign in is read.",
  },
  {
    file: 'bin/hoai-core.mjs',
    words: new RegExp(`pairingFromCredentials\\(readFile\\(joinDir\\(agentDir\\(home\\), '${PAIRING_FILE}'\\)\\), id, env\\)`),
    why:
      "The launcher reads this agent's own HOAI pairing (assistantId, pairingToken, backendUrl) from ~/.bgos-agent to ask HOAI for its brain. That file is HOAI's pairing, the same one the daemon uses, never a Claude or Codex sign in.",
  },
]

/** Whether one added line of a patch to `file` reaches for a sign in. */
function lineViolates(file: string, line: string): boolean {
  if (file === 'test/subscription-usage-guard.test.ts' && line === `+const forbidden = ${forbidden}`) return false
  let rest = line
  for (const exception of exceptions) if (exception.file === file) rest = rest.replace(exception.words, '')
  return forbidden.test(rest)
}

test('the usage modules contain only local measurement sources', () => {
  for (const path of usageModules) {
    assert.ok(!forbidden.test(readFileSync(new URL(path, root), 'utf8')), path)
  }
})

// Review rvproviderfix3 F4: the provider brain names a sign in variable only
// to CLEAR it from a provider agent's claude, and reads the agent's HOAI
// pairing file, never a sign in. Those lines pass; a real read still fails.
test('the brain strip list, its tests and the pairing reader pass the guard; a sign in read still fails it', () => {
  const name = ['CLAUDE', 'CODE', 'OAUTH', 'TOKEN'].join('_')
  const pairingFile = ['credentials', 'json'].join('.')
  // The strip list in lib/claude-code-brain.mjs.
  assert.equal(lineViolates('lib/claude-code-brain.mjs', `+  '${name}',`), false)
  assert.equal(lineViolates('lib/claude-code-brain.mjs', `+  '${name}_FILE_DESCRIPTOR',`), false)
  // Its tests: a made up value is set and must be gone (or kept, for an account brain).
  assert.equal(lineViolates('test/claude-code-brain.test.ts', `+    ${name}: 'oauth-from-the-shell',`), false)
  assert.equal(lineViolates('test/claude-code-brain.test.ts', `+  assert.equal(env.${name}, undefined)`), false)
  assert.equal(lineViolates('test/claude-code-brain.test.ts', `+  env2.${name} = 'oauth-of-the-saved-login'`), false)
  assert.equal(
    lineViolates('test/claude-code-brain.test.ts', `+  assert.equal(claudeOf(account.spawns).opts.env!.${name}, 'oauth-of-872')`),
    false,
  )
  // The launcher's reader of this agent's own HOAI pairing.
  assert.equal(
    lineViolates('bin/hoai-core.mjs', `+          pairingFromCredentials(readFile(joinDir(agentDir(home), '${pairingFile}')), id, env))`),
    false,
  )
  // Still caught: the same names anywhere else, or used to read a value. The
  // sign in names are built from pieces so this file's own lines pass the scan.
  const loginFile = ['', 'credentials', 'json'].join('.')
  const claudeJson = ['', 'claude', 'json'].join('.')
  const accessField = ['access', 'token'].join('_')
  assert.equal(lineViolates('lib/claude-code-brain.mjs', `+  const token = process.env.${name}`), true)
  assert.equal(lineViolates('bin/hoai-core.mjs', `+  const login = readFile(joinDir(home, '.claude', '${loginFile}'))`), true)
  assert.equal(
    lineViolates('bin/hoai-core.mjs', `+  const pairing = JSON.parse(readFile(joinDir(agentDir(home), '${pairingFile}'))).${accessField}`),
    true,
  )
  assert.equal(lineViolates('lib/subscription-usage.mjs', `+  '${name}',`), true)
  assert.equal(lineViolates('test/claude-code-brain.test.ts', `+  const real = readFileSync(join(homedir(), '${claudeJson}'))`), true)
})

test('usage changes introduce no provider sign in access anywhere in the branch', () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
  const base = git('merge-base', 'HEAD', `origin/${process.env.GITHUB_BASE_REF || 'main'}`).trim()
  const files = git('diff', '--no-renames', '--name-only', '--diff-filter=AMT', '-z', base, '--').split('\0').filter(Boolean)
  const changesUsage = files.some(file => usageModules.includes(file))
  const violations: string[] = []
  for (const file of files) {
    // A feature patch can introduce a reader anywhere. On later, unrelated branches
    // keep checking changes to the existing readers and their stream consumers.
    if (!changesUsage && !/^lib\/(watcher-core|watcher-bundle|helper-accounts|stream-json-child|aside-fork|thread-lanes|group-lanes)\./.test(file)) continue
    const patch = git('diff', '--no-ext-diff', '--no-textconv', '--no-renames', '-U0', base, '--', file)
    for (const line of patch.split('\n')) {
      if (!line.startsWith('+') || line.startsWith('+++ ')) continue
      if (lineViolates(file, line)) {
        violations.push(file)
        break
      }
    }
  }
  assert.deepEqual(violations, [])
})
