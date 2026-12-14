import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const root = new URL('../', import.meta.url)
const forbidden = /\.credentials|credentials\.json|\.claude\.json|auth\.json|\.codex\b|keychain|find-generic-password|secret-tool|CLAUDE_CODE_OAUTH_TOKEN|access[_-]?token|refresh[_-]?token|oauth\/usage|wham\/usage|api\.anthropic\.com|chatgpt\.com/i
const usageModules = ['lib/subscription-usage.mjs', 'lib/subscription-usage-store.mjs']

test('the usage modules contain only local measurement sources', () => {
  for (const path of usageModules) {
    assert.ok(!forbidden.test(readFileSync(new URL(path, root), 'utf8')), path)
  }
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
      if (file === 'test/subscription-usage-guard.test.ts' && line === `+const forbidden = ${forbidden}`) continue
      if (forbidden.test(line)) {
        violations.push(file)
        break
      }
    }
  }
  assert.deepEqual(violations, [])
})
