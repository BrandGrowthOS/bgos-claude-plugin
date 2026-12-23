import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const root = new URL('../', import.meta.url)
const forbidden = /\.credentials|credentials\.json|\.claude\.json|auth\.json|\.codex\b|keychain|find-generic-password|secret-tool|CLAUDE_CODE_OAUTH_TOKEN|access[_-]?token|refresh[_-]?token|oauth\/usage|wham\/usage|api\.anthropic\.com|chatgpt\.com/i
const usageModules = ['lib/subscription-usage.mjs', 'lib/subscription-usage-store.mjs', 'lib/claude-usage.mjs']

// Written exceptions (review rvproviderfix3 F4, mission 562 goal 3). Each
// takes out only the exact words it names, in its own file, and the rest of
// the line is still checked. Names are built from pieces so these lines pass.
const OAUTH_VAR = ['CLAUDE', 'CODE', 'OAUTH', 'TOKEN'].join('_')
const PAIRING_FILE = ['credentials', 'json'].join('\\.')
// The helper account watcher test's own fixture object of HOAI pairing fields.
const PAIRING_FIXTURE = 'credentials'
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
  // Review rvprovider6 (plugin CI): the two helper account tests.
  {
    file: 'test/helper-account-launch.test.ts',
    words: new RegExp(`join\\(home, '\\.bgos-agent', ('watcher', )?'${PAIRING_FILE}'\\)`, 'g'),
    why:
      "The helper account launch tests write and move HOAI's own pairing file (the watcher's and the agent's slot under ~/.bgos-agent) inside a scratch home the test makes. It is HOAI's pairing, never a Claude or Codex sign in, and no real home is read.",
  },
  {
    file: 'test/helper-account-launch.test.ts',
    words: new RegExp(`${OAUTH_VAR}(: 'fixture(-ambient-credential)?'|, undefined)`, 'g'),
    why:
      "The helper account launch must not pass an ambient Claude sign in variable to the account it starts: the test puts a made up value ('fixture...') in the launch environment and asserts it is gone. No sign in is read.",
  },
  {
    file: 'test/helper-account-watcher.test.ts',
    words: new RegExp(`join\\(home, '\\.bgos-agent', 'watcher', '${PAIRING_FILE}'\\)|\\{ \\.\\.\\.${PAIRING_FIXTURE}, token: 'fixture-token' \\}`, 'g'),
    why:
      "The helper account watcher tests write the watcher's own HOAI pairing file, with a made up token, inside a scratch home the test makes, spreading the test's own fixture object of HOAI pairing fields into it. It is HOAI's pairing, never a Claude or Codex sign in.",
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

// Review rvprovider6 (mission 562 goal 3, plugin CI): the two helper account
// tests write HOAI's own pairing file into a scratch home and put a made up
// sign in variable in a launch environment that must come out without it.
// Those exact words pass; a real sign in read in the same files still fails.
test('the helper account tests pass the guard with their written exceptions; a sign in read there still fails it', () => {
  const name = ['CLAUDE', 'CODE', 'OAUTH', 'TOKEN'].join('_')
  const pairingFile = ['credentials', 'json'].join('.')
  const loginFile = ['', 'credentials', 'json'].join('.')
  const launch = 'test/helper-account-launch.test.ts'
  const watcher = 'test/helper-account-watcher.test.ts'
  // The lines the guard named against the lane's merge base.
  assert.equal(lineViolates(launch, `+    join(home, '.bgos-agent', 'watcher', '${pairingFile}'),`), false)
  assert.equal(
    lineViolates(launch, `+  const env: any = { ${name}: 'fixture-ambient-credential', HOAI_HELPER_ACCOUNT_RESTART: 'previous fixture job' }`),
    false,
  )
  const spread = ['..', PAIRING_FIXTURE].join('.')
  assert.equal(lineViolates(watcher, `+  write(join(home, '.bgos-agent', 'watcher', '${pairingFile}'), { ${spread}, token: 'fixture-token' })`), false)
  // Their twins in the same files.
  assert.equal(lineViolates(launch, `+  const oldSlot = join(home, '.bgos-agent', '${pairingFile}')`), false)
  assert.equal(lineViolates(launch, `+  assert.equal(env.${name}, undefined)`), false)
  assert.equal(lineViolates(launch, `+    env: { HOME: home, PATH: bin, ${name}: 'fixture', anthropic_api_key: 'fixture' },`), false)
  assert.equal(lineViolates(watcher, `+  write(join(home, '.bgos-agent', 'watcher', '${pairingFile}'), JSON.stringify(credentials))`), false)
  // Still caught there: Claude's own login file, a sign in variable read into a value, any real value.
  assert.equal(lineViolates(watcher, `+  const login = readFileSync(join(home, '.claude', '${loginFile}'))`), true)
  assert.equal(lineViolates(launch, `+  const token = process.env.${name}`), true)
  assert.equal(lineViolates(launch, `+  const env: any = { ${name}: realLogin }`), true)
  // And the exceptions belong to these two files only.
  assert.equal(lineViolates('lib/helper-accounts.mjs', `+    join(home, '.bgos-agent', 'watcher', '${pairingFile}'),`), true)
  assert.equal(lineViolates('lib/helper-accounts.mjs', `+  const env = { ${name}: 'fixture' }`), true)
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

test('usage discovery is a bodyless, redirect-free GET on the watcher pairing only', async () => {
  const { buildRpcClient } = await import('../lib/watcher-core.mjs')
  const calls: { url: string, options: RequestInit }[] = []
  const logs: string[] = []
  const client = buildRpcClient({
    backendUrl: 'https://example.invalid/api/v1', token: 'watcher-fixture', log: line => logs.push(line),
    fetch: (async (url: string, options: RequestInit) => {
      calls.push({ url, options })
      return Response.json({ links: [] })
    }) as typeof fetch,
  })
  const result = await client.usageLinks()
  assert.deepEqual(result.json, { links: [] })
  assert.equal(result.text, '')
  assert.equal(calls.length, 1)
  const { url, options } = calls[0]!
  assert.equal(url, 'https://example.invalid/api/v1/vault/subscriptions/usage-links')
  assert.equal(options.method, 'GET')
  assert.equal(options.body, undefined)
  assert.equal(options.redirect, 'error')
  assert.equal(options.cache, 'no-store')
  assert.deepEqual(options.headers, { 'X-BGOS-Pairing': 'watcher-fixture', Accept: 'application/json' })
  assert.ok(options.signal instanceof AbortSignal)
  assert.deepEqual(logs, [])
})

test('usage requests discard error bodies and details and bound discovery input', async () => {
  const { buildRpcClient } = await import('../lib/watcher-core.mjs')
  const { randomUUID } = await import('node:crypto')
  const logs: string[] = []
  const sensitive = 'private@example.invalid'
  let response = () => new Response(sensitive, { status: 429, headers: { 'Retry-After': '2400' } })
  const client = buildRpcClient({
    backendUrl: 'https://example.invalid', token: 'watcher-fixture', log: line => logs.push(line),
    fetch: (async (_url: string, _options: RequestInit) => response()) as typeof fetch,
  })
  for (const send of [client.usageLinks, () => client.postUsage({ subscriptionId: randomUUID() })]) {
    const refused = await send()
    assert.equal(refused.retryAfter, '2400')
    assert.equal(JSON.stringify(refused).includes(sensitive), false)
  }
  for (const fail of [
    () => { throw new Error(sensitive) },
    () => new Response(sensitive),
    () => Response.json({ links: [], extra: sensitive.repeat(5000) }),
  ]) {
    response = fail
    const failed = await client.usageLinks()
    assert.equal(failed.json, null)
    assert.equal(JSON.stringify(failed).includes(sensitive), false)
  }
  response = () => { throw new Error(sensitive) }
  assert.equal((await client.postUsage({ subscriptionId: randomUUID() })).ok, false)
  assert.deepEqual(logs, [])
})
