/**
 * The login this computer's Claude Code uses now for one agent: the address its account screen
 * paints after "Logged in as". The start up gate (lib/gate-block.tcl, the account rule) answers that
 * screen only when its "Logged in as" is exactly this login.
 *
 * Where it comes from: oauthAccount.emailAddress in the agent's own .claude.json, the file Claude
 * Code itself keeps its signed in account in ($CLAUDE_CONFIG_DIR/.claude.json when that is set,
 * else ~/.claude.json: claudeConfigFilePath). Nothing else is opened: never the credentials file,
 * never a keychain, and no token or key is read out of anything.
 *
 * When the agent's environment carries a key, a token or another provider, Claude Code signs in
 * with that and not with the file's account, so there is no login here (null) and the gate answers
 * nothing. The same for anything but one plain address: the gate compares printable ASCII words.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'

import { claudeConfigFilePath } from './claude-preseed.mjs'

/** Settings that make Claude Code sign in some other way than the config folder's account. */
export const LOGIN_OVERRIDE_ENV_KEYS = Object.freeze([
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
])

/** The stricter list for a start on a folder HOAI chose (signsInWithFolderAccount): the sign in settings
 *  found in Claude Code 2.1.352. Used only for the form of the account screen that names no login. */
export const FOLDER_LOGIN_OVERRIDE_ENV_KEYS = Object.freeze([
  ...LOGIN_OVERRIDE_ENV_KEYS,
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
])

/** The computer's own Claude Code settings, on Linux and on a Mac. */
const MANAGED_SETTINGS = Object.freeze([
  '/etc/claude-code/managed-settings.json',
  '/Library/Application Support/ClaudeCode/managed-settings.json',
])

/** More of them, kept in a form that is not read here: where one is, nothing can be told. */
const MANAGED_ELSEWHERE = Object.freeze([
  '/etc/claude-code/managed-settings.d',
  '/Library/Application Support/ClaudeCode/managed-settings.d',
  '/Library/Managed Preferences/com.anthropic.claudecode.plist',
])

/** One plain address: printable ASCII, no spaces, one @ with words on both sides, at most 254. */
const PLAIN_ADDRESS = /^(?=[!-~]{3,254}$)[^@]+@[^@]+$/

/**
 * @param {{ env?: Record<string, string | undefined>, home?: string, read?: (path: string) => string | null }} [params]
 * @returns {string | null}
 */
export function agentLoginEmail({ env = process.env, home = homedir(), read = (p) => readFileSync(p, 'utf8') } = {}) {
  if (isSetAny(env, LOGIN_OVERRIDE_ENV_KEYS)) return null
  let config
  try {
    config = JSON.parse(String(read(claudeConfigFilePath({ env, home }))))
  } catch {
    return null
  }
  const email = config?.oauthAccount?.emailAddress
  return isPlainLoginAddress(email) ? email : null
}

/** @param {Record<string, unknown> | null | undefined} env @param {readonly string[]} keys */
function isSetAny(env, keys) {
  return keys.some((key) => String(env?.[key] ?? '').trim() !== '')
}

/**
 * Does nothing HOAI knows of sign this claude in with another account than the one of its config folder
 * ($CLAUDE_CONFIG_DIR)? A key, a token, a profile or another provider would: from its environment, from a
 * settings file it reads (the folder's, the agent's own two, the computer's), or a profile stored in the
 * home folder, which Claude Code can move to by itself. Only whether such a setting is there is looked
 * at, never its value. A settings file that does not read as one could say anything: no.
 * @param {{ env: Record<string, string | undefined>, home: string, cwd: string, read: (path: string) => string | null, exists: (path: string) => boolean }} params
 */
export function signsInWithFolderAccount({ env, home, cwd, read, exists }) {
  const dir = env.CLAUDE_CONFIG_DIR
  if (!dir || isSetAny(env, FOLDER_LOGIN_OVERRIDE_ENV_KEYS)) return false
  if ([`${home}/.config/anthropic`, ...MANAGED_ELSEWHERE].some((path) => exists(path))) return false
  const files = [`${dir}/settings.json`, `${cwd}/.claude/settings.json`, `${cwd}/.claude/settings.local.json`, ...MANAGED_SETTINGS]
  return files.every((path) => {
    let text
    try {
      text = read(path)
    } catch {
      text = null
    }
    if (text === null) return true
    let settings
    try {
      settings = JSON.parse(text.replace(/^\uFEFF/, ''))
    } catch {
      return false
    }
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return false
    return !settings.apiKeyHelper && !isSetAny(settings.env, [...FOLDER_LOGIN_OVERRIDE_ENV_KEYS, 'CLAUDE_CONFIG_DIR'])
  })
}

/** @param {unknown} value @returns {value is string} */
export function isPlainLoginAddress(value) {
  return typeof value === 'string' && PLAIN_ADDRESS.test(value)
}
