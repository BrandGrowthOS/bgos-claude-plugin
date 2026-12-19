#!/usr/bin/env node
/**
 * hoai vault-host: set up this agent machine as a HOAI vault host.
 *
 *   hoai vault-host            create the host key on first use, store the
 *                              agent signing key (typed here, never echoed),
 *                              register the host with HOAI, show the host
 *                              fingerprint on THIS terminal and record the
 *                              owner's pin confirmation.
 *   hoai vault-host auto       zero setup, no terminal needed: make this
 *                              machine's own keys if it has none and offer the
 *                              public halves to HOAI, which finishes the setup
 *                              in the owner's app with no question. The daemon
 *                              does this by itself; the command is for a
 *                              person who wants to see the state. Prints a
 *                              status word, never a fingerprint or a key.
 *   hoai vault-host status     show the state and the fingerprint again.
 *   hoai vault-host --new-signing-key
 *                              replace the stored agent signing key (after the
 *                              owner rotated it); the host must be pinned again.
 *   Options: --assistant <id>  pick the agent when this folder has no pin.
 *            --state-dir <dir> use another vault host folder (tests).
 *
 * WHY A TERMINAL. The owner compares the fingerprint shown here with the one
 * HOAI shows, then pins the host in HOAI. A chat message cannot be that
 * comparison channel, because the server can rewrite it. So this command
 * refuses to run without a terminal on stdin and stderr, and it writes the
 * fingerprint only to the terminal: never to a pipe, a file, a log or chat.
 *
 * No em or en dashes in this file.
 */

import { readFileSync } from 'node:fs'
import { resolveAuth, resolveCredentialsSelection } from '../lib/agent-credentials-core.mjs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  VaultError,
  anchorOwnerAccount,
  confirmHostPin,
  clearFillTrust,
  fetchOwnerAccount,
  ownerAccountCode,
  readOwnerAnchor,
  hostPinStatus,
  loadOrCreateHostKey,
  provisionSigningIdentity,
  readHostRecord,
  registerHostKey,
  showFingerprintOnTerminal,
  vaultHostDir,
} from '../lib/vault-host.mjs'
import { ensureAutoHost } from '../lib/vault-host-auto.mjs'

const NEED_TERMINAL =
  'hoai vault-host must run in a terminal on this agent machine. The host fingerprint is shown only there, never in a pipe, a log or chat.\n'

export function parseArgs(argv) {
  const out = { command: 'setup', assistant: '', stateDir: '', newSigningKey: false, resetFillTrust: false, error: '' }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--assistant') out.assistant = argv[++i] ?? ''
    else if (a === '--state-dir') out.stateDir = argv[++i] ?? ''
    else if (a === '--new-signing-key') out.newSigningKey = true
    else if (a === '--reset-fill-trust') out.resetFillTrust = true
    else if (a === 'status' || a === 'setup' || a === 'auto') out.command = a
    else out.error = `unknown argument: ${a}`
  }
  return out
}

/** The paired agent's credentials: assistant id, owner, backend and pairing. */
export function resolveAgent({ assistant = '', env = process.env, cwd = process.cwd(), home = homedir() }) {
  const dir = join(home, '.bgos-agent')
  const requestedId = String(assistant || '').trim()
  const configuredId = String(env.BGOS_ASSISTANT_ID || '').trim()
  if (requestedId && (!/^\d+$/.test(requestedId) || (configuredId && configuredId !== '${user_config.assistant_id}' && configuredId !== requestedId))) {
    return { error: 'The requested assistant does not match this pairing identity.' }
  }
  const effectiveEnv = requestedId ? { ...env, BGOS_ASSISTANT_ID: requestedId } : env
  const selection = resolveCredentialsSelection({ env: effectiveEnv, cwd, defaultPath: join(dir, 'credentials.json') })
  if (selection.kind !== 'ok') return { error: 'Run this from the agent folder, or pass --assistant <id>.' }
  let creds = null
  try { creds = JSON.parse(readFileSync(selection.path, 'utf8')) } catch {}
  const auth = resolveAuth({ env: effectiveEnv, creds })
  if (auth.pairingFileRejection || (requestedId && auth.assistantId !== requestedId)) {
    return { error: 'The requested assistant does not match this pairing identity.' }
  }
  if (!auth.complete || auth.mode !== 'pairing' || !/^\d+$/.test(auth.assistantId)) {
    return { error: 'This agent is not paired on this machine. Pair it first with hoai pair.' }
  }
  const id = Number(auth.assistantId)
  if (!Number.isSafeInteger(id) || id <= 0) return { error: 'This pairing has an invalid assistant id.' }
  const base = auth.backendUrl.replace(/\/+$/, '')
  return { assistantId: id, ownerId: auth.userId, pairingToken: auth.pairingToken, apiBase: base.endsWith('/api/v1') ? base : `${base}/api/v1`, stateDir: vaultHostDir(join(dir, auth.assistantId)) }
}

function askHidden(prompt) {
  return new Promise((resolve) => {
    const input = process.stdin
    let value = ''
    process.stderr.write(prompt)
    input.setRawMode(true)
    input.resume()
    input.setEncoding('utf8')
    const done = (answer) => {
      input.setRawMode(false)
      input.pause()
      input.removeListener('data', onData)
      process.stderr.write('\n')
      resolve(answer)
    }
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return done(value)
        if (ch === '\u0003') return done(null)
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1)
        else value += ch
      }
    }
    input.on('data', onData)
  })
}

function askLine(prompt) {
  return new Promise((resolve) => {
    process.stderr.write(prompt)
    process.stdin.resume()
    process.stdin.setEncoding('utf8')
    process.stdin.once('data', (chunk) => {
      process.stdin.pause()
      resolve(String(chunk).split(/\r?\n/)[0].trim())
    })
  })
}

/** What each state reads as on a command line. Exported for its test. */
export const AUTO_TEXT = {
  installed: 'The vault host is installed. Run hoai vault-host again to check the pin and confirm your account for shared logins.',
  offered: 'This computer offered its vault key. HOAI finishes the setup by itself when the owner has the app open with this agent\'s vault on. That needs HOAI 5.28.3 or later on the owner\'s side. With an older app nothing will finish it: then run `hoai vault-host --new-signing-key` here for the older setup, with a signing key the owner mints in HOAI.',
  change_offered: 'This computer offered a NEW vault key. In HOAI 5.28.3 or later the owner sees "this computer changed" and taps Use the new computer. With an older app nothing will show: then run `hoai vault-host --new-signing-key` here for the older setup.',
  off: 'This HOAI server does not set vault hosts up by itself yet.',
  disabled: 'Automatic vault host setup is switched off on this machine (HOAI_VAULT_AUTO_HOST).',
  unavailable: 'HOAI could not be reached. Nothing was changed.',
  busy: 'Another pairing or set up of this agent is running on this computer. Nothing was changed. Run this again in a minute.',
  problem: 'This computer could not keep its vault key file private to this account, so nothing was set up.',
}

/** Zero setup from the command line: codes and fixed words only. */
async function runAuto(agent, stateDir, security) {
  const result = await ensureAutoHost({
    stateDir, assistantId: agent.assistantId, ownerId: agent.ownerId, apiBase: agent.apiBase, pairingToken: agent.pairingToken, security,
  })
  return result
}

const STATUS_TEXT = {
  no_identity: 'No agent signing key is stored yet.',
  unregistered: 'The host key is not registered with HOAI yet.',
  unconfirmed: 'Registered. The owner has not confirmed the pin on this machine yet.',
  pinned: 'The host is registered and pinned.',
}

export async function main(argv = process.argv.slice(2), { security = undefined } = {}) {
  const args = parseArgs(argv)
  if (args.error) {
    process.stderr.write(`[hoai vault-host] ${args.error}\n`)
    return 2
  }
  if (args.command === 'auto') {
    // No terminal needed: nothing secret is shown and nothing is asked.
    const agent = resolveAgent({ assistant: args.assistant })
    if (agent.error) {
      process.stderr.write(`[hoai vault-host] ${agent.error}\n`)
      return 1
    }
    const result = await runAuto(agent, args.stateDir || agent.stateDir, security).catch(() => ({ status: 'unavailable' }))
    process.stderr.write(`${AUTO_TEXT[result.busy ? 'busy' : result.status] ?? AUTO_TEXT.unavailable}\n`)
    return ['installed', 'offered', 'change_offered'].includes(result.status) ? 0 : 1
  }
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    process.stderr.write(NEED_TERMINAL)
    return 2
  }
  const agent = resolveAgent({ assistant: args.assistant })
  if (agent.error && !args.stateDir) {
    process.stderr.write(`[hoai vault-host] ${agent.error}\n`)
    return 1
  }
  const stateDir = args.stateDir || agent.stateDir
  try {
    if (args.command === 'status') {
      const record = await readHostRecord(stateDir, undefined, security)
      const status = hostPinStatus(record)
      process.stderr.write(`${STATUS_TEXT[status]}\n`)
      showFingerprintOnTerminal(record, process.stderr)
      const anchor = await readOwnerAnchor(stateDir, undefined, security)
      const confirmed = !!anchor && anchor.ownerId === agent.ownerId
      process.stderr.write(confirmed ? 'Your HOAI account is confirmed on this computer.\n' : 'Your account is unconfirmed. Run hoai vault-host to confirm it before sharing logins.\n')
      return status === 'pinned' && confirmed ? 0 : 1
    }
    if (args.resetFillTrust) {
      // What this computer trusted for fills (account keys pinned before an
      // anchor, revision floors, used approvals), never the host keys or the anchor.
      process.stderr.write('This clears what this computer remembered about earlier fills for people you share this agent with. The host keys and your confirmed account stay.\n')
      const answer = await askLine('Type RESET to clear it (anything else stops here): ')
      if (answer !== 'RESET') {
        process.stderr.write('Not confirmed. Nothing was changed.\n')
        return 1
      }
      await clearFillTrust(stateDir, undefined, security)
      process.stderr.write('Cleared.\n')
      return 0
    }
    if (agent.error) {
      process.stderr.write(`[hoai vault-host] ${agent.error}\n`)
      return 1
    }
    let record = await loadOrCreateHostKey(stateDir, agent.assistantId, undefined, security)
    if (!record.signingSecret && !args.newSigningKey) {
      // Zero setup first: where HOAI takes host offers there is nothing to
      // paste, compare or type. Only a server without it falls through to the
      // older steps below.
      const auto = await runAuto(agent, stateDir, security).catch(() => ({ status: 'unavailable' }))
      if (['installed', 'offered', 'change_offered'].includes(auto.status)) {
        process.stderr.write(`${AUTO_TEXT[auto.status]}\n`)
        return 0
      }
      record = await loadOrCreateHostKey(stateDir, agent.assistantId, undefined, security)
    }
    if (!record.signingSecret || args.newSigningKey) {
      process.stderr.write(
        'This agent needs its own Ed25519 signing key, minted by the owner for this agent in HOAI.\n' +
          'Paste it here (base64url PKCS8). It is not shown and is stored only in an owner-only file on this machine.\n',
      )
      const secret = await askHidden('Agent signing key: ')
      if (!secret) {
        process.stderr.write('Cancelled. Nothing was changed.\n')
        return 1
      }
      await provisionSigningIdentity(stateDir, agent.assistantId, secret, undefined, security)
      record = await readHostRecord(stateDir, undefined, security)
    }
    if (hostPinStatus(record) === 'unregistered') {
      await registerHostKey({ security, stateDir, assistantId: agent.assistantId, ownerId: agent.ownerId, apiBase: agent.apiBase, pairingToken: agent.pairingToken })
      record = await readHostRecord(stateDir, undefined, security)
      process.stderr.write('Host key registered with HOAI.\n')
    }
    showFingerprintOnTerminal(record, process.stderr)
    // The owner's account key is anchored here only by a channel
    // the server cannot forge. The owner TYPES the account code HOAI shows
    // (computed there from their own key); it must equal the code of the key
    // the server names here. The code is never printed on this side.
    let owner = null
    const anchor = await readOwnerAnchor(stateDir, undefined, security)
    if (anchor && anchor.ownerId !== agent.ownerId) {
      process.stderr.write('The confirmed account does not match this pairing. Shared logins are unavailable.\n')
      return 1
    }
    if (!anchor) {
      try {
        owner = await fetchOwnerAccount({ apiBase: agent.apiBase, assistantId: agent.assistantId, signingSecret: record.signingSecret, pairingToken: agent.pairingToken })
      } catch {
        owner = null
      }
      if (owner && owner.ownerId !== agent.ownerId) owner = null
      if (!owner) process.stderr.write('HOAI did not give your account key just now, so this computer cannot fill your logins for people you share this agent with yet. Run hoai vault-host again later to confirm it.\n')
    }
    if (hostPinStatus(record) !== 'pinned') {
      process.stderr.write('In HOAI, open this agent\'s vault, compare the host fingerprint with the one above, and pin this host only if they match.\n')
      const answer = await askLine('Type PINNED once you have done that (anything else stops here): ')
      if (answer !== 'PINNED') {
        process.stderr.write('Not confirmed. Run hoai vault-host again after you pinned the host.\n')
        return 1
      }
      await confirmHostPin(stateDir, undefined, security)
    }
    if (owner) {
      process.stderr.write('To let this computer fill your logins for people you share this agent with, confirm your HOAI account.\n')
      const typed = await askHidden('Type the account code shown in HOAI, under This agent\'s computer: ')
      const squeeze = (text) => String(text ?? '').replace(/\s+/g, '').toLowerCase()
      if (!typed || squeeze(typed) !== squeeze(ownerAccountCode(owner.ownerId, owner.accountPublic))) {
        process.stderr.write('The code does not match. Do not continue: your HOAI account key on this computer could not be confirmed.\n')
        return 1
      }
      await anchorOwnerAccount(stateDir, { ...owner, via: 'terminal' }, undefined, security)
      process.stderr.write('Your HOAI account is confirmed on this computer.\n')
    }
    if (!anchor && !owner) return 1
    process.stderr.write(`${STATUS_TEXT.pinned}\n`)
    return 0
  } catch (error) {
    const code = error instanceof VaultError ? error.code : 'VAULT_UNAVAILABLE'
    process.stderr.write(`[hoai vault-host] ${error instanceof VaultError ? error.message : `${code}: unexpected failure`}\n`)
    return 1
  }
}

const invokedDirectly = (() => {
  try { return import.meta.url === new URL(`file://${process.argv[1]}`).href || process.argv[1]?.endsWith('hoai-vault-host.mjs') } catch { return false }
})()
if (invokedDirectly) {
  main().then((code) => { process.exitCode = code })
}
