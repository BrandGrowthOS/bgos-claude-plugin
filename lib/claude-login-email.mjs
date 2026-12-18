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

/** One plain address: printable ASCII, no spaces, one @ with words on both sides, at most 254. */
const PLAIN_ADDRESS = /^(?=[!-~]{3,254}$)[^@]+@[^@]+$/

/**
 * @param {{ env?: Record<string, string | undefined>, home?: string, read?: (path: string) => string | null }} [params]
 * @returns {string | null}
 */
export function agentLoginEmail({ env = process.env, home = homedir(), read = (p) => readFileSync(p, 'utf8') } = {}) {
  for (const key of LOGIN_OVERRIDE_ENV_KEYS) {
    if (String(env?.[key] ?? '').trim()) return null
  }
  let config
  try {
    config = JSON.parse(String(read(claudeConfigFilePath({ env, home }))))
  } catch {
    return null
  }
  const email = config?.oauthAccount?.emailAddress
  return isPlainLoginAddress(email) ? email : null
}

/** @param {unknown} value @returns {value is string} */
export function isPlainLoginAddress(value) {
  return typeof value === 'string' && PLAIN_ADDRESS.test(value)
}
