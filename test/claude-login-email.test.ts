/**
 * lib/claude-login-email.mjs: the login this computer's Claude Code uses now for one agent, the one
 * the start up gate compares with the account screen's "Logged in as" line before it answers it.
 *
 * It comes from the agent's own .claude.json (oauthAccount.emailAddress), the file Claude Code paints
 * that line from: never the credentials file, a keychain, a token or a key. When the agent's
 * environment carries a key, a token or another provider, the login is not that file's, and there
 * is no answer.
 *
 * Run: npx tsx --test test/claude-login-email.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { agentLoginEmail, FOLDER_LOGIN_OVERRIDE_ENV_KEYS, LOGIN_OVERRIDE_ENV_KEYS, signsInWithFolderAccount } from '../lib/claude-login-email.mjs'

const CONFIG = JSON.stringify({ numStartups: 3, oauthAccount: { emailAddress: 'owner-b@example.com', accountUuid: '33333333-3333-4333-8333-333333333333' } })

function reader(files: Record<string, string>) {
  const read: string[] = []
  return {
    read,
    fn: (path: string) => {
      read.push(path)
      if (!(path in files)) throw new Error(`ENOENT ${path}`)
      return files[path]!
    },
  }
}

test('the login is oauthAccount.emailAddress of the agent\'s own .claude.json: its config folder when set, else the home one', () => {
  const inFolder = reader({ '/cfg/agent-7/.claude.json': CONFIG })
  assert.equal(agentLoginEmail({ env: { CLAUDE_CONFIG_DIR: '/cfg/agent-7' }, home: '/home/you', read: inFolder.fn }), 'owner-b@example.com')
  assert.deepEqual(inFolder.read, ['/cfg/agent-7/.claude.json'])
  const inHome = reader({ '/home/you/.claude.json': CONFIG })
  assert.equal(agentLoginEmail({ env: {}, home: '/home/you', read: inHome.fn }), 'owner-b@example.com')
  assert.deepEqual(inHome.read, ['/home/you/.claude.json'])
})

test('no other file is ever opened: not .credentials.json, not anything under the config folder but .claude.json', () => {
  for (const env of [{}, { CLAUDE_CONFIG_DIR: '/cfg/agent-7' }]) {
    const r = reader({ '/home/you/.claude.json': CONFIG, '/cfg/agent-7/.claude.json': CONFIG })
    agentLoginEmail({ env, home: '/home/you', read: r.fn })
    assert.equal(r.read.length, 1)
    assert.match(r.read[0]!, /[\\/]\.claude\.json$/)
    assert.doesNotMatch(r.read[0]!, /credentials/i)
  }
})

test('a key, a token or another provider in the agent\'s environment means the login is not that file\'s: no login, and nothing is read', () => {
  const keys = [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_CUSTOM_HEADERS',
    'ANTHROPIC_IDENTITY_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
    'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
    'CLAUDE_CODE_GATEWAY_TOKEN',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
  ]
  assert.deepEqual([...LOGIN_OVERRIDE_ENV_KEYS].sort(), [...keys].sort())
  for (const key of keys) {
    const r = reader({ '/home/you/.claude.json': CONFIG })
    assert.equal(agentLoginEmail({ env: { [key]: 'x' }, home: '/home/you', read: r.fn }), null, key)
    assert.deepEqual(r.read, [], key)
  }
  // set but empty is not set
  const r = reader({ '/home/you/.claude.json': CONFIG })
  assert.equal(agentLoginEmail({ env: { ANTHROPIC_API_KEY: ' ' }, home: '/home/you', read: r.fn }), 'owner-b@example.com')
})

test('the account of the folder: not when a variable signs Claude Code in another way, in the environment or in a settings file it reads', () => {
  const env = { CLAUDE_CONFIG_DIR: '/cfg/agent-7' }
  const mine = '/cfg/agent-7/settings.json'
  const project = '/agents/seven/.claude/settings.json'
  const local = '/agents/seven/.claude/settings.local.json'
  const managed = ['/etc/claude-code/managed-settings.json', '/Library/Application Support/ClaudeCode/managed-settings.json']
  const ask = (files: Record<string, string>, more: Record<string, string> = {}, there: string[] = []) => {
    const r = reader(files)
    const exists = (path: string) => there.includes(path)
    return { ok: signsInWithFolderAccount({ env: { ...env, ...more }, home: '/home/you', cwd: '/agents/seven', read: r.fn, exists }), read: r.read }
  }
  const plain = JSON.stringify({ env: { EDITOR: 'vi', ANTHROPIC_API_KEY: ' ' }, permissions: { allow: [] }, apiKeyHelper: '' })
  assert.equal(ask({}).ok, true, 'no settings at all')
  assert.equal(ask(Object.fromEntries([mine, project, local, ...managed].map((p) => [p, plain]))).ok, true)
  assert.equal(ask({ [local]: `\uFEFF${plain}` }).ok, true, 'a byte order mark is no setting')
  const more = [
    'ANTHROPIC_PROFILE',
    'ANTHROPIC_CONFIG_DIR',
    'ANTHROPIC_IDENTITY_TOKEN_FILE',
    'ANTHROPIC_FEDERATION_RULE_ID',
    'ANTHROPIC_UNIX_SOCKET',
    'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR',
    'CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR',
    'CLAUDE_CODE_SESSION_ACCESS_TOKEN',
    'CLAUDE_CODE_SESSION_OWNER',
    'CLAUDE_CODE_HOST_AUTH_ENV_VAR',
    'CLAUDE_CODE_HOST_CREDS_FILE',
    'CLAUDE_CODE_MANAGED_SETTINGS_PATH',
    'CLAUDE_SECURESTORAGE_CONFIG_DIR',
    'CLAUDE_CODE_USE_GATEWAY',
    'CLAUDE_CODE_USE_MANTLE',
    'CLAUDE_CODE_USE_ANTHROPIC_AWS',
    'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
  ]
  assert.deepEqual([...FOLDER_LOGIN_OVERRIDE_ENV_KEYS].sort(), [...LOGIN_OVERRIDE_ENV_KEYS, ...more].sort())
  for (const key of FOLDER_LOGIN_OVERRIDE_ENV_KEYS) {
    assert.equal(ask({}, { [key]: 'x' }).ok, false, key)
    assert.equal(ask({ [local]: JSON.stringify({ env: { [key]: 'x' } }) }).ok, false, `${key} in a settings file`)
  }
  for (const file of [mine, project, local, ...managed]) {
    assert.equal(ask({ [file]: JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'x' } }) }).ok, false, file)
    assert.equal(ask({ [file]: JSON.stringify({ apiKeyHelper: '/bin/key' }) }).ok, false, file)
    // one that does not read as settings could say anything
    for (const broken of ['{', 'null', '[]', '"x"']) assert.equal(ask({ [file]: broken }).ok, false, `${file} ${broken}`)
  }
  // another folder named there is another account
  assert.equal(ask({ [local]: JSON.stringify({ env: { CLAUDE_CONFIG_DIR: '/cfg/other' } }) }).ok, false)
  // a profile Claude Code can sign in with by itself, or settings of the computer kept in another place
  for (const path of ['/home/you/.config/anthropic', '/etc/claude-code/managed-settings.d', '/Library/Application Support/ClaudeCode/managed-settings.d', '/Library/Managed Preferences/com.anthropic.claudecode.plist'])
    assert.equal(ask({}, {}, [path]).ok, false, path)
  // settings files only, never the login or a credentials file
  for (const path of ask({}).read) assert.match(path, /settings(?:\.local)?\.json$/)
  assert.equal(signsInWithFolderAccount({ env: {}, home: '/home/you', cwd: '/agents/seven', read: reader({}).fn, exists: () => false }), false, 'no folder was chosen')
})

test('anything but one plain address is no login: missing, unreadable, not JSON, no account, spaces, control or non ASCII characters', () => {
  const at = (config: string | null) =>
    agentLoginEmail({ env: {}, home: '/home/you', read: (p: string) => (config === null ? (() => { throw new Error(`ENOENT ${p}`) })() : config) })
  assert.equal(at(null), null)
  assert.equal(at('{not json'), null)
  assert.equal(at('null'), null)
  assert.equal(at(JSON.stringify({ numStartups: 1 })), null)
  assert.equal(at(JSON.stringify({ oauthAccount: { emailAddress: 42 } })), null)
  assert.equal(at(JSON.stringify({ oauthAccount: { emailAddress: '' } })), null)
  assert.equal(at(JSON.stringify({ oauthAccount: { emailAddress: 'owner b@example.com' } })), null)
  assert.equal(at(JSON.stringify({ oauthAccount: { emailAddress: 'owner-b@example.com\n' } })), null)
  assert.equal(at(JSON.stringify({ oauthAccount: { emailAddress: 'ownér@example.com' } })), null)
  assert.equal(at(JSON.stringify({ oauthAccount: { emailAddress: 'not-an-address' } })), null)
  assert.equal(at(JSON.stringify({ oauthAccount: { emailAddress: `${'a'.repeat(250)}@example.com` } })), null)
  // and no home and no config folder is no login, not a throw
  assert.equal(agentLoginEmail({ env: {}, home: '', read: () => CONFIG }), null)
})
