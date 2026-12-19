/**
 * A freshly paired agent can use connected apps on its own computer, with no
 * separate vault set up step.
 *
 * Before: pairing wrote no vault host record, so the apps tools found no
 * signing identity and refused every call with "This computer needs a signing
 * identity for this agent to use connected apps."
 *
 * Now: bgos-pair makes the agent's Ed25519 identity on this computer, its pair
 * code carries the PUBLIC half (pair-exchange signing_public_key), the private
 * half goes into the agent's owner only vault host file, and only then the
 * pairing's own token asks for exactly that key to be installed
 * (POST pairings/:id/signing-key). The fake backend below holds the backend's
 * rules (BGOS backend/src/integrations/pairing-signing-key.ts) and verifies the
 * BGOS-A2A signature of apps_list against the key it installed, as the real
 * one does (AssistantPrincipalService).
 *
 * Made up values only. No em or en dashes in this file.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { spawnSync } from 'node:child_process'
import * as nodeFs from 'node:fs'
import { chmod, mkdtemp, mkdir, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { generateKeyPairSync } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'

import * as pairing from '../bin/bgos-pair.mjs'
import { agentIdentityForPairing, agentIdentityLine, buildExchangeBody, installAgentIdentity, main, PAIR_EXIT_CODES } from '../bin/bgos-pair.mjs'
import { authHeaders, loadCredentialsFile, resolveAuth, resolveCredentialsPath } from '../lib/agent-credentials.ts'
import { agentSigningSecret, handleAppsTool } from '../lib/apps-tools.ts'
import { boundedFetch } from '../lib/bounded-fetch.ts'
import { createWindowsVaultSecurity, hostPinStatus, loadOrCreateHostKey, provisionSigningIdentity, readHostRecord, writeHostRecord, writePendingIdentities } from '../lib/vault-host.mjs'
import { ensureAutoHost, withSetupLock } from '../lib/vault-host-auto.mjs'
import { readIdentity } from '../lib/vault-key/identity.mjs'
import { PAIR_TIMEOUT_MS } from '../lib/watcher-core.mjs'
import { testSecurity } from './helpers/vault-host.mjs'
import { a2aKeyId, checkSignedRequest } from './fixtures/vault-server-contract.ts'

const BACKEND = 'https://rig.test'
const API = `${BACKEND}/api/v1`
const AGENT = 5
const PAIRING = 284
const TOKEN = 'pairing_token_made_up'
const OWNER = 'user_fixture_maya'

// What a test needs that Windows (or root) does not have, and why it is skipped there.
const noLinks = { skip: process.platform === 'win32' ? 'making a link needs a special right on Windows' : false }
const modeBits = {
  skip: process.platform === 'win32' ? 'Windows has access lists, not mode bits'
    : process.getuid?.() === 0 ? 'root passes every mode bit' : false,
}
/** One whole pairing took up to 36 s on the Windows runner: each access list is a PowerShell of its own. */
const slowPowerShell = { timeout: 120_000 }

/**
 * The rig's backend, the parts pairing and apps_list touch. `refuses` answers
 * the install with that status and sentence, as the real route does for an
 * agent that already holds another key.
 */
function backend(opts: { takesKeys?: boolean, refuses?: { status: number, message: string } } = {}, api = API) {
  const takesKeys = opts.takesKeys ?? true
  const state = {
    exchangeKey: undefined as string | undefined,
    installedKey: null as string | null,
    enrollCalls: 0,
    bound: false,
    bodies: [] as string[],
  }
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const method = String(init?.method ?? 'GET')
    const headers = new Headers(init?.headers)
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    if (init?.body) state.bodies.push(String(init.body))
    if (method === 'POST' && url === `${api}/integrations/pair-exchange`) {
      state.exchangeKey = body?.signing_public_key
      return Response.json({ pairing_token: TOKEN, pairing_id: PAIRING, user_id: OWNER }, { status: 201 })
    }
    if (headers.get('X-BGOS-Pairing') !== TOKEN) return Response.json({ message: 'Forbidden' }, { status: 403 })
    const pairing = `${api}/integrations/pairings/${PAIRING}`
    if (method === 'POST' && url === pairing + '/agent-catalog') return Response.json({})
    if (method === 'POST' && url === pairing + '/assistants') {
      state.bound = true
      return Response.json({})
    }
    if (method === 'GET' && state.bound && url === `${api}/integrations/me`) {
      return Response.json({ assistants: [{ assistant_id: AGENT, agent_route: 'claude', name: 'Juno' }] })
    }
    if (method === 'POST' && url === pairing + '/signing-key') {
      state.enrollCalls++
      if (!takesKeys) return Response.json({ statusCode: 404, message: 'Cannot POST' }, { status: 404 })
      if (opts.refuses) return Response.json({ statusCode: opts.refuses.status, message: opts.refuses.message }, { status: opts.refuses.status })
      if (!state.bound || body?.assistant_id !== AGENT) return Response.json({ message: 'This pairing does not serve that agent.' }, { status: 403 })
      if (!state.exchangeKey || body?.signing_public_key !== state.exchangeKey) {
        return Response.json({ message: 'This computer did not present this signing key when it paired.' }, { status: 409 })
      }
      state.installedKey = state.exchangeKey
      return Response.json({ installed: true, key_id: a2aKeyId(AGENT, state.installedKey) })
    }
    return Response.json({ message: 'Unknown route' }, { status: 404 })
  }
  return { fetchImpl, state }
}

/** The backend's BGOS-A2A check (assistant-request-signing.ts), against the installed key only. */
function signatureVerifies(state: { installedKey: string | null }, req: { url: string, method: string, headers: Record<string, string>, body?: string }) {
  return !!state.installedKey && checkSignedRequest({
    identityPublic: state.installedKey, pairingToken: TOKEN, assistantId: AGENT,
    method: req.method, path: new URL(req.url).pathname, body: req.body ?? '', headers: req.headers,
  }) === null
}

/** `pinned` pairs with --assistant-id, as one click Connect and the Helper do; `limits` are main's own test inputs. */
async function pairFresh(
  fetchImpl: typeof fetch, existingHome?: string, backendUrl = BACKEND,
  { pinned = false, ...limits }: { pinned?: boolean, requestTimeoutMs?: number, bindTimeoutMs?: number } = {},
) {
  const home = existingHome ?? await mkdtemp(join(tmpdir(), 'signing-identity-'))
  const folder = join(home, 'agents', 'juno')
  await mkdir(folder, { recursive: true })
  const output: string[] = []
  const stdout: string[] = []
  const originalLog = console.log
  const originalError = console.error
  console.log = (...values: unknown[]) => { output.push(values.join(' ')); stdout.push(values.join(' ')) }
  console.error = (...values: unknown[]) => output.push(values.join(' '))
  try {
    // The app's fresh "Add an agent" code: no target and no pin.
    const pin = pinned ? ['--assistant-id', String(AGENT)] : []
    const code = await main(['BGOS-6MPJ-8S', ...pin, '--backend', backendUrl, '--no-plugin-update'], {
      env: {}, home, cwd: folder, fetchImpl, isInteractive: () => false, bindTimeoutMs: 2_000, ...limits,
    })
    return { home, code, output: output.join('\n'), stdout: stdout.join('\n') }
  } finally {
    console.log = originalLog
    console.error = originalError
  }
}

/** apps_list exactly as server.ts calls it, against the fake backend's signature check. */
async function appsList(home: string, state: { installedKey: string | null }) {
  const sent: Array<{ url: string, headers: Record<string, string> }> = []
  const result = await handleAppsTool('apps_list', {}, {
    assistantId: String(AGENT),
    ownerId: OWNER,
    actingUserId: OWNER,
    apiBase: API,
    authHeaders: { 'X-BGOS-Pairing': TOKEN },
    signingKey: () => agentSigningSecret(home, String(AGENT)),
    call: async (request, consume) => {
      const init = request.init ?? {}
      const headers = init.headers as Record<string, string>
      sent.push({ url: request.url, headers })
      const ok = signatureVerifies(state, { url: request.url, method: String(init.method), headers, body: init.body as string | undefined })
      return consume(ok
        ? Response.json({ grants: [] })
        : Response.json({ statusCode: 403, message: 'A signed agent identity is required for this connection.' }, { status: 403 }))
    },
  })
  return { result, sent }
}

test('a freshly paired agent answers apps_list instead of the signing refusal', async () => {
  const server = backend()
  const { home, code, output } = await pairFresh(server.fetchImpl as typeof fetch)
  try {
    assert.equal(code, PAIR_EXIT_CODES.DONE, output)
    const { result } = await appsList(home, server.state)
    assert.equal(result.isError, undefined, `apps_list refused: ${result.content[0].text}`)
    assert.deepEqual(JSON.parse(result.content[0].text), { grants: [] })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('fresh pairing authorizes apps_list, apps_tools and apps_run over loopback', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'apps-loopback-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const http = createServer()
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  t.after(() => new Promise<void>((done) => http.close(() => done())))
  const address = http.address()
  assert.ok(address && typeof address === 'object')
  const origin = `http://127.0.0.1:${address.port}`
  const api = origin + '/api/v1'
  const rig = backend({}, api)
  const apps = `${api}/app-connections/agents/${AGENT}`
  const grants = { connections: [{ id: 'calendar_1', app: 'calendar' }] }
  const catalog = { tools: [{ name: 'CALENDAR_LIST' }], nextCursor: null }
  const run = { connectionId: 'calendar_1', tool: 'CALENDAR_LIST', arguments: { limit: 1 } }
  http.on('request', async (req, res) => {
    try {
      const url = new URL(req.url!, origin)
      const method = req.method!
      const headers = Object.fromEntries(Object.entries(req.headersDistinct).map(([k, v]) => [k, v!.join(', ')]))
      const body = await text(req)
      let reply: Response
      if (url.pathname.startsWith('/api/v1/integrations/')) {
        reply = await rig.fetchImpl(url, { method, headers, body })
      } else if (headers['x-caller-assistant-id'] !== String(AGENT) ||
                 !signatureVerifies(rig.state, { method, url: url.href, headers, body })) {
        reply = Response.json({ message: 'Signed agent identity required.' }, { status: 403 })
      } else if (method === 'GET' && url.href === apps + '/grants') {
        reply = Response.json(grants)
      } else if (method === 'GET' && url.href === apps + '/tools?app=calendar') {
        reply = Response.json(catalog)
      } else if (method === 'POST' && url.href === apps + '/execute') {
        reply = Response.json({ successful: true, data: JSON.parse(body) })
      } else {
        reply = Response.json({ message: 'Unknown route' }, { status: 404 })
      }
      res.writeHead(reply.status, { 'content-type': 'application/json' }).end(await reply.text())
    } catch {
      res.writeHead(500).end('Invalid fixture request')
    }
  })

  const { code, output } = await pairFresh(fetch, home, origin)
  assert.equal(code, PAIR_EXIT_CODES.DONE, output)
  assert.equal(rig.state.enrollCalls, 1)
  assert.ok(rig.state.installedKey)
  const path = resolveCredentialsPath({
    env: {}, cwd: join(home, 'agents', 'juno'), defaultPath: join(home, '.bgos-agent', 'credentials.json'),
  })
  const auth = resolveAuth({ env: {}, creds: loadCredentialsFile(path) })
  assert.equal(auth.source, 'pairing-file')
  assert.equal(auth.backendUrl, api)
  const headers = authHeaders(auth)
  const unsigned = await fetch(apps + '/grants', { headers: { ...headers, 'X-Caller-Assistant-Id': auth.assistantId } })
  assert.equal(unsigned.status, 403)
  await unsigned.text()

  for (const [name, args, expected] of [
    ['apps_list', {}, grants],
    ['apps_tools', { app: 'calendar' }, catalog],
    ['apps_run', run, { successful: true, data: run }],
  ] as const) {
    const result = await handleAppsTool(name, args, {
      assistantId: auth.assistantId, ownerId: auth.userId, actingUserId: OWNER,
      apiBase: auth.backendUrl, authHeaders: headers,
      signingKey: () => agentSigningSecret(home, auth.assistantId), call: boundedFetch,
    })
    assert.equal(result.isError, undefined, `${name}: ${result.content[0].text}`)
    assert.deepEqual(JSON.parse(result.content[0].text), expected)
  }
})

test('the key the server installed is the one the pair code carried, and its private half stays on this computer only', async () => {
  const server = backend()
  const { home, output } = await pairFresh(server.fetchImpl as typeof fetch)
  try {
    assert.match(server.state.exchangeKey ?? '', /^[A-Za-z0-9_-]{59}$/, 'the exchange carries an Ed25519 SPKI public key')
    assert.equal(server.state.installedKey, server.state.exchangeKey)
    assert.equal(server.state.enrollCalls, 1)
    const secret = await agentSigningSecret(home, String(AGENT))
    assert.ok(secret, 'the private half is in the agent vault host file')
    // Never sent to the server, never printed.
    assert.ok(!server.state.bodies.some((b) => b.includes(secret!)), 'the private key never left the computer')
    assert.ok(!output.includes(secret!), 'the private key is never printed')
    assert.ok(!output.includes(server.state.exchangeKey!), 'not even the public key is printed')
    // The file is the vault host file, owner only (POSIX mode bits; Windows is guarded by its ACL read).
    if (process.platform !== 'win32') {
      const dir = join(home, '.bgos-agent', String(AGENT), 'vault')
      const { statSync } = await import('node:fs')
      assert.equal(statSync(dir).mode & 0o077, 0)
      assert.equal(statSync(join(dir, 'vault-host.json')).mode & 0o077, 0)
      assert.deepEqual(await readdir(dir), ['vault-host.json'])
      const record = JSON.parse(await readFile(join(dir, 'vault-host.json'), 'utf8'))
      assert.equal(record.assistantId, AGENT)
      assert.equal(record.identityPublic, server.state.exchangeKey)
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('a second pairing of the same pinned agent reuses this computer identity instead of making a new one', async () => {
  const first = backend()
  const { home } = await pairFresh(first.fetchImpl as typeof fetch)
  try {
    const second = backend()
    const folder = join(home, 'agents', 'juno')
    const originalLog = console.log
    const originalError = console.error
    console.log = () => {}
    console.error = () => {}
    let code
    try {
      code = await main(['BGOS-7NQK-9T', '--assistant-id', String(AGENT), '--backend', BACKEND, '--no-plugin-update'], {
        env: {}, home, cwd: folder, fetchImpl: second.fetchImpl as typeof fetch, isInteractive: () => false, bindTimeoutMs: 2_000,
      })
    } finally {
      console.log = originalLog
      console.error = originalError
    }
    assert.equal(code, PAIR_EXIT_CODES.DONE)
    assert.equal(second.state.exchangeKey, first.state.exchangeKey, 'the same identity, so a vault host pin is kept')
    const { result } = await appsList(home, second.state)
    assert.equal(result.isError, undefined)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('an older backend that installs no key: pairing still succeeds and says so in one plain line', async () => {
  const server = backend({ takesKeys: false })
  const { home, code, output } = await pairFresh(server.fetchImpl as typeof fetch)
  try {
    assert.equal(code, PAIR_EXIT_CODES.DONE)
    assert.match(output, /does not take an agent key at pairing yet, so connected apps wait for the vault set up/)
    const { result } = await appsList(home, server.state)
    assert.equal(result.isError, true)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

/**
 * An agent that already holds a
 * registered and pinned vault identity pairs again WITHOUT --assistant-id
 * (a plain `/hoai:pair CODE` reconnect). Pairing makes a new key for the
 * exchange, but the file must keep the identity the server trusts until the
 * server confirms the new one: on a 404 or a refusal nothing on this computer
 * changes, so connected apps and the owner's pin keep working.
 */
async function pinnedHome() {
  const first = backend()
  const { home, code } = await pairFresh(first.fetchImpl as typeof fetch)
  assert.equal(code, PAIR_EXIT_CODES.DONE)
  const dir = join(home, '.bgos-agent', String(AGENT), 'vault')
  const record = await readHostRecord(dir)
  const at = '2026-12-01T10:00:00.000Z'
  await writeHostRecord(dir, {
    ...record,
    registration: { publicKey: record.publicKey, identityPublic: record.identityPublic, ownerId: OWNER, at },
    pin: { publicKey: record.publicKey, identityPublic: record.identityPublic, at },
  })
  const before = await readHostRecord(dir)
  assert.equal(hostPinStatus(before), 'pinned')
  return { home, dir, first, before }
}

for (const [name, opts] of [
  ['a server without the install route (404)', { takesKeys: false }],
  ['a server that refuses the install (409)', { refuses: { status: 409, message: 'This agent already has a signing key. The owner manages it from HOAI.' } }],
] as const) {
  test(`pairing again without --assistant-id keeps the pinned identity when ${name} answers`, async () => {
    const { home, dir, first, before } = await pinnedHome()
    try {
      const second = backend(opts)
      const { code, output } = await pairFresh(second.fetchImpl as typeof fetch, home)
      assert.equal(code, PAIR_EXIT_CODES.DONE, output)
      assert.notEqual(second.state.exchangeKey, before.identityPublic, 'an unpinned pairing offers a new key')
      assert.equal(second.state.enrollCalls, 1)
      const after = await readHostRecord(dir)
      assert.equal(after.identityPublic, before.identityPublic, 'the identity the server trusts is still on this computer')
      assert.equal(after.signingSecret, before.signingSecret)
      assert.equal(hostPinStatus(after), 'pinned', 'the owner pin is kept')
      assert.deepEqual(after.pin, before.pin)
      assert.deepEqual(after.registration, before.registration)
      // The server still trusts the first key, and this computer still signs with it.
      const { result } = await appsList(home, first.state)
      assert.equal(result.isError, undefined, `apps_list refused: ${result.content[0].text}`)
      assert.ok(!output.includes(second.state.exchangeKey!), 'no key is printed')
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })
}

test('pairing again without --assistant-id stores the new identity only after the server installed it', async () => {
  const { home, dir, before } = await pinnedHome()
  try {
    const second = backend()
    let fileAtInstall: string | undefined
    const watching = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith(`/pairings/${PAIRING}/signing-key`)) {
        fileAtInstall = (await readHostRecord(dir)).identityPublic
      }
      return second.fetchImpl(input, init)
    }) as typeof fetch
    const { code, output } = await pairFresh(watching, home)
    assert.equal(code, PAIR_EXIT_CODES.DONE, output)
    assert.equal(fileAtInstall, before.identityPublic, 'the file still held the old identity while the server decided')
    const after = await readHostRecord(dir)
    assert.equal(after.identityPublic, second.state.installedKey, 'the installed key is now this computer identity')
    assert.equal(after.publicKey, before.publicKey, 'the host key is kept')
    assert.equal(hostPinStatus(after), 'unregistered', 'the old pin does not describe the new identity')
    const { result } = await appsList(home, second.state)
    assert.equal(result.isError, undefined, `apps_list refused: ${result.content[0].text}`)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('a vault folder that cannot take the new key: nothing is asked of the server and the pinned identity stays', modeBits, async () => {
  const { home, dir, before } = await pinnedHome()
  const { chmod } = await import('node:fs/promises')
  try {
    const second = backend()
    await chmod(dir, 0o500)
    let code, output
    try {
      ({ code, output } = await pairFresh(second.fetchImpl as typeof fetch, home))
    } finally {
      await chmod(dir, 0o700)
    }
    assert.equal(code, PAIR_EXIT_CODES.DONE, output)
    assert.equal(second.state.enrollCalls, 0, 'no install was asked for a key this computer could not keep')
    const after = await readHostRecord(dir)
    assert.equal(after.identityPublic, before.identityPublic)
    assert.equal(hostPinStatus(after), 'pinned')
    assert.deepEqual(await readdir(dir), ['vault-host.json'], 'no temporary file is left')
    assert.match(output, /keeps the agent's current signing key/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

/**
 * Once the server holds a key for the agent, a pair again is refused (the
 * agentHasKey 409), and a plain code pinned to an existing agent installs
 * nothing either. So no line may send the person to pair again for a key:
 * only the owner changing the agent's key in HOAI helps. The exception is a
 * key this computer holds and the server may have installed: the server
 * answers that same key again with installed, so offering it again settles it.
 */
const OWNER_REMEDY = /ask the owner to change this agent's key in HOAI/i

/**
 * Every refusal of the install route today, in the server's words
 * (SIGNING_KEY_REFUSALS). None of them is helped by pairing again:
 * offering the kept key again installs only when the server already holds that
 * same key, after an owner rotation it is refused with agentHasKey, and on a
 * plain code with notNamedByCode.
 */
const SERVER_REFUSALS = {
  notThisPairing: 'This pairing cannot install a signing key.',
  notServed: 'This pairing does not serve that agent.',
  severalAgents: 'This computer serves more than one agent on this pairing, and each agent needs its own key.',
  alreadyInstalled: 'This pairing already installed its signing key. The owner manages the key from here.',
  otherAgent: 'That signing key belongs to another agent.',
  agentHasKey: "This agent already has a signing key. Ask the owner to change this agent's key in HOAI.",
  notPresented: "This computer did not present this signing key when it paired. Ask the owner to change this agent's key in HOAI.",
  notNamedByCode: 'This pair code was not made for this agent, so it cannot give the agent a signing key. The owner changes the key from HOAI.',
}

/** Any advice to pair again, in any words (the server's own pattern, widened). */
const PAIR_AGAIN = /\bpair (it|again|with|this)\b|\bre-?pair|--assistant-id|pair(ed)? again|offer (that|the|this) key again/i

test('the server installed the new key but this computer could not store it: the key waits here and pairing again puts it in place', modeBits, async () => {
  const { home, dir } = await pinnedHome()
  const { chmod } = await import('node:fs/promises')
  try {
    const second = backend()
    // The server installs, then the folder stops taking writes before this
    // computer stores the new key (the narrow race the preflight cannot close).
    const lockingAfterInstall = (async (input: string | URL | Request, init?: RequestInit) => {
      const answer = await second.fetchImpl(input, init)
      if (String(input).endsWith(`/pairings/${PAIRING}/signing-key`)) await chmod(dir, 0o500)
      return answer
    }) as typeof fetch
    let code, output
    try {
      ({ code, output } = await pairFresh(lockingAfterInstall, home))
    } finally {
      await chmod(dir, 0o700)
    }
    assert.equal(code, PAIR_EXIT_CODES.DONE, output)
    assert.ok(second.state.installedKey, 'the server did install the new key')
    assert.match(output, /the server installed this agent's new signing key but this computer could not store it/)
    assert.match(output, /pair again with --assistant-id 5 and a code the owner made for this agent in HOAI, or ask the owner to change this agent's key in HOAI/)
    assert.ok(!output.includes(second.state.installedKey!), 'no key is printed')
    // That advice works: the installed key waits beside the record, and the server answers it again.
    const waiting = await agentIdentityForPairing({ home, requestedId: String(AGENT) })
    assert.equal(waiting.identityPublic, second.state.installedKey)
    const again = keyServer(second.state.installedKey)
    assert.equal((await install(home, waiting, again.fetchImpl)).kind, 'installed')
    assert.equal((await readHostRecord(dir)).identityPublic, second.state.installedKey)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('a server that refuses the install because the agent already has a key: the line says to ask the owner to change the key, not to pair again', async () => {
  const server = backend({ refuses: { status: 409, message: SERVER_REFUSALS.agentHasKey } })
  const { home, code, output } = await pairFresh(server.fetchImpl as typeof fetch)
  try {
    assert.equal(code, PAIR_EXIT_CODES.DONE, output)
    assert.equal(server.state.enrollCalls, 1)
    assert.match(output, OWNER_REMEDY)
    assert.doesNotMatch(output, /until it is paired again/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('no line for an agent left without a working key tells the person to pair again', () => {
  for (const result of [
    { kind: 'refused', message: 'This agent already has a signing key.' },
    { kind: 'refused', message: 'This agent already has a signing key.', kept: true },
    { kind: 'store_failed' },
    { kind: 'store_failed', kept: true },
    { kind: 'unreadable' },
    { kind: 'busy' },
  ]) {
    const line = agentIdentityLine(result)
    assert.doesNotMatch(line, PAIR_AGAIN, result.kind)
    assert.match(line, OWNER_REMEDY, result.kind)
  }
  // The exception: this computer holds a key the server may have installed, and offering it again settles it.
  for (const result of [
    { kind: 'store_failed', installed: true },
    { kind: 'unreachable' },
    { kind: 'unreachable', kept: true },
    { kind: 'refused', message: 'no', kept: true, waiting: true },
    { kind: 'refused', message: 'no', waiting: true },
  ]) {
    const line = agentIdentityLine(result, '5')
    assert.match(line, /pair again with --assistant-id 5 and a code the owner made for this agent in HOAI, or/, result.kind)
    assert.match(line, OWNER_REMEDY, result.kind)
  }
  // A server with no install route never took a key: its line is unchanged.
  assert.match(agentIdentityLine({ kind: 'not_offered' }), /does not take an agent key at pairing yet/)
})

test('every refusal is told in the server\'s words and directs the owner to change the key in HOAI', async (t) => {
  for (const earlier of [false, true]) {
    const { home } = earlier ? await homeWithIdentity(t) : await emptyHome(t)
    for (const message of Object.values(SERVER_REFUSALS)) {
      const server = keyServer(null, () => Response.json({ message }, { status: /^This pairing (cannot|does)/.test(message) ? 403 : 409 }))
      const result = await install(home, newIdentity(), server.fetchImpl, { security: testSecurity })
      assert.deepEqual([result.kind, result.message, result.kept, server.state.calls], ['refused', message, earlier, 1])
      const line = agentIdentityLine(result, '5')
      assert.ok(line.includes(`(${message})`), line)
      assert.doesNotMatch(line, PAIR_AGAIN)
      assert.match(line, OWNER_REMEDY)
    }
  }
})

/**
 * The record is never written back as proof that the folder takes writes: a
 * pin another process wrote in between would go back to the older record. The
 * proof is the waiting key's own file, so the record is never rewritten until
 * the server installed the new key.
 */
test('pairing again that keeps the pinned identity never rewrites the record it read', async () => {
  const { home, dir, before } = await pinnedHome()
  try {
    const { stat } = await import('node:fs/promises')
    const file = join(dir, 'vault-host.json')
    const was = await stat(file)
    const bytes = await readFile(file, 'utf8')
    const second = backend({ refuses: { status: 409, message: 'This agent already has a signing key.' } })
    const { code, output } = await pairFresh(second.fetchImpl as typeof fetch, home)
    assert.equal(code, PAIR_EXIT_CODES.DONE, output)
    assert.equal(second.state.enrollCalls, 1)
    const now = await stat(file)
    assert.equal(now.ino, was.ino, 'the record file is the same file: nothing was written over it')
    assert.equal(await readFile(file, 'utf8'), bytes)
    assert.deepEqual((await readHostRecord(dir)).pin, before.pin)
    assert.deepEqual(await readdir(dir), ['vault-host.json'], 'the write proof leaves no temporary file')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

/**
 * Each case below is one way pairing could lose a key that worked, hold another key than the server, or
 * say something that cannot help. They call the two pairing steps directly,
 * against a server that holds one key and keeps the real route's rules: the
 * same key is answered installed again, another key is refused.
 */
const PENDING = 'vault-host.pending.json'

function newIdentity() {
  const pair = generateKeyPairSync('ed25519')
  return {
    secret: pair.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
    identityPublic: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
  }
}

type Answer = (offered: string, state: { key: string | null, calls: number }) => Response | Promise<Response>

function keyServer(key: string | null = null, answer?: Answer) {
  const state = { key, calls: 0 }
  const rules: Answer = (offered) => {
    if (state.key && state.key !== offered) return Response.json({ message: SERVER_REFUSALS.agentHasKey }, { status: 409 })
    state.key = offered
    return Response.json({ installed: true })
  }
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    state.calls++
    const offered = JSON.parse(String(init?.body)).signing_public_key
    return answer ? answer(offered, state) : rules(offered, state)
  }) as typeof fetch
  return { state, fetchImpl, rules }
}

const install = (home: string, identity: ReturnType<typeof newIdentity>, fetchImpl: typeof fetch, more: Record<string, unknown> = {}) =>
  installAgentIdentity({ home, assistantId: AGENT, identity, apiBase: API, pairingId: PAIRING, pairingToken: TOKEN, fetchImpl, pauseMs: 1, ...more })

/** A home whose agent already has a registered and pinned identity. */
async function homeWithIdentity(t: { after: (fn: () => unknown) => void }, pinned = true) {
  const home = await mkdtemp(join(tmpdir(), 'signing-identity-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const dir = join(home, '.bgos-agent', String(AGENT), 'vault')
  const identity = newIdentity()
  await provisionSigningIdentity(dir, AGENT, identity.secret)
  if (pinned) {
    const record = await readHostRecord(dir)
    const keys = { publicKey: record.publicKey, identityPublic: record.identityPublic }
    await writeHostRecord(dir, { ...record, registration: keys, pin: keys })
  }
  return { home, dir, identity }
}

async function emptyHome(t: { after: (fn: () => unknown) => void }) {
  const home = await mkdtemp(join(tmpdir(), 'signing-identity-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return { home, dir: join(home, '.bgos-agent', String(AGENT), 'vault') }
}

/** Windows access lists that are always private, with `fails` reads that could not run and a pause per check. */
function windowsSecurity({ fails = 0, pauseMs = 0 } = {}) {
  const acl = { ownerSid: 'S-1-5-21-1', userSid: 'S-1-5-21-1', protected: true, entries: [{ sid: 'S-1-5-21-1', type: 'Allow', rights: 2032127 }] }
  const state = { fails }
  const check = async () => {
    if (pauseMs) await new Promise((done) => setTimeout(done, pauseMs))
    return acl
  }
  return {
    platform: 'win32',
    readWindowsAcl: async () => {
      if (state.fails > 0) { state.fails--; throw new Error('powershell timed out') }
      return check()
    },
    restrictWindowsAcl: check,
  }
}

for (const [name, fails, kind] of [
  ['once', 1, 'refused'],
  ['every time', Infinity, 'unreadable'],
] as const) {
  test(`a key file check that fails ${name} never makes pairing replace the working key`, async (t) => {
    const { home, dir, identity } = await homeWithIdentity(t)
    const before = await readFile(join(dir, 'vault-host.json'), 'utf8')
    const server = keyServer(identity.identityPublic)
    const result = await install(home, newIdentity(), server.fetchImpl, { security: windowsSecurity({ fails }) })
    assert.equal(result.kind, kind)
    assert.equal(await readFile(join(dir, 'vault-host.json'), 'utf8'), before, 'the key the server trusts and its pin are untouched')
    assert.equal(server.state.key, identity.identityPublic)
    if (kind === 'unreadable') assert.equal(server.state.calls, 0, 'nothing is asked for a file this computer cannot read')
  })
}

test('a key file that holds another agent\'s keys is left alone and no key is installed', async (t) => {
  const { home, dir } = await emptyHome(t)
  const other = newIdentity()
  await provisionSigningIdentity(dir, AGENT + 1, other.secret)
  const server = keyServer()
  const result = await install(home, newIdentity(), server.fetchImpl)
  assert.equal(result.kind, 'unreadable')
  assert.equal(server.state.calls, 0)
  assert.equal((await readHostRecord(dir)).identityPublic, other.identityPublic)
  assert.equal(await agentSigningSecret(home, String(AGENT)), undefined, 'and the apps tools never sign with it')
})

test('two pairings at once leave this computer holding the key the server holds', async (t) => {
  const { home, dir } = await emptyHome(t)
  const server = keyServer()
  const results = await Promise.all([newIdentity(), newIdentity()].map((identity, i) =>
    install(home, identity, server.fetchImpl, { security: windowsSecurity({ pauseMs: 3 + i * 4 }) })))
  assert.deepEqual(results.map((r) => r.kind).sort(), ['installed', 'refused'])
  // Read through the same made up access lists: on a real Windows PC nothing protected these files.
  assert.equal((await readHostRecord(dir, undefined, windowsSecurity())).identityPublic, server.state.key)
})

test('the daemon setting up its vault during a pairing never replaces the key pairing installed', async (t) => {
  const { home, dir } = await emptyHome(t)
  const server = keyServer()
  const offers = (async () => Response.json({ status: 'offered' })) as unknown as typeof fetch
  const [result] = await Promise.all([
    install(home, newIdentity(), server.fetchImpl, { security: windowsSecurity({ pauseMs: 5 }) }),
    ensureAutoHost({
      stateDir: dir, assistantId: AGENT, ownerId: OWNER, apiBase: API, pairingToken: TOKEN,
      fetch: offers, env: {}, security: windowsSecurity({ pauseMs: 8 }),
    }),
  ])
  assert.equal(result.kind, 'installed')
  assert.equal((await readHostRecord(dir, undefined, windowsSecurity())).identityPublic, server.state.key)
})

test('a set up that never lets go: pairing changes nothing and says so', async (t) => {
  const { home, dir, identity } = await homeWithIdentity(t)
  await writeFile(`${dir}.setup.lock`, '')
  const server = keyServer(identity.identityPublic)
  const result = await install(home, newIdentity(), server.fetchImpl, { lock: { waitMs: 60 } })
  assert.equal(result.kind, 'busy')
  assert.equal(server.state.calls, 0)
  assert.match(agentIdentityLine(result), /could not start on this agent's keys \(another set up of this agent is using them\)/)
  assert.match(agentIdentityLine(result), OWNER_REMEDY)
})

for (const [name, lose] of [
  ['a lost answer', () => { throw new Error('socket hang up') }],
  ['a 502 after the server installed', () => Response.json({ message: 'Bad Gateway' }, { status: 502 })],
  ['an answer cut off after its status', () => new Response('{"instal', { status: 200 })],
] as const) {
  test(`${name} is asked again, and the same key is confirmed`, async (t) => {
    const { home, dir } = await homeWithIdentity(t, false)
    const offered = newIdentity()
    const server = keyServer(null, async (key, state) => {
      const answer = await server.rules(key, state)
      return state.calls === 1 ? lose() : answer
    })
    const result = await install(home, offered, server.fetchImpl)
    assert.equal(result.kind, 'installed')
    assert.equal(server.state.calls, 2)
    assert.equal((await readHostRecord(dir)).identityPublic, offered.identityPublic)
    assert.deepEqual(await readdir(dir), ['vault-host.json'])
  })
}

test('a key the server installed but never confirmed is kept on this computer, and pairing again with --assistant-id puts it in place', async (t) => {
  const { home, dir, identity } = await homeWithIdentity(t, false)
  const offered = newIdentity()
  const server = keyServer(null, async (key, state) => {
    await server.rules(key, state)
    throw new Error('socket hang up')
  })
  const lost = await install(home, offered, server.fetchImpl)
  assert.equal(lost.kind, 'unreachable')
  assert.equal(server.state.key, offered.identityPublic, 'the server did install it')
  assert.equal((await readHostRecord(dir)).identityPublic, identity.identityPublic, 'the earlier key is not replaced on a guess')
  if (process.platform !== 'win32') assert.equal((await stat(join(dir, PENDING))).mode & 0o077, 0, 'the waiting key is owner only')
  assert.match(agentIdentityLine(lost, String(AGENT)), /--assistant-id 5/)

  // A pairing with no id in between offers another key, is refused, and must not forget the waiting one.
  const again = keyServer(server.state.key)
  assert.equal((await install(home, newIdentity(), again.fetchImpl)).kind, 'refused')

  const next = await agentIdentityForPairing({ home, requestedId: String(AGENT) })
  assert.equal(next.identityPublic, offered.identityPublic, 'the key that waits is the one offered again')
  assert.equal((await install(home, next, again.fetchImpl)).kind, 'installed')
  assert.equal((await readHostRecord(dir)).identityPublic, server.state.key)
  assert.deepEqual(await readdir(dir), ['vault-host.json'], 'nothing waits any more')
})

for (const [name, status, message] of [
  ['an older server image', 404, 'Cannot POST'],
  ['a refusal that never compared the keys', 403, 'This pairing cannot install a signing key.'],
  ['a pairing that serves several agents', 409, 'This computer serves more than one agent on this pairing, and each agent needs its own key.'],
] as const) {
  test(`${name} never costs a waiting key the server may have installed`, async (t) => {
    const { home, dir } = await homeWithIdentity(t, false)
    const offered = newIdentity()
    const losing = keyServer(null, async (key, state) => {
      await losing.rules(key, state)
      throw new Error('socket hang up')
    })
    assert.equal((await install(home, offered, losing.fetchImpl)).kind, 'unreachable')
    const waiting = () => agentIdentityForPairing({ home, requestedId: String(AGENT) })
    const odd = keyServer(offered.identityPublic, () => Response.json({ message }, { status }))
    const result = await install(home, await waiting(), odd.fetchImpl)
    assert.equal(result.kind, 'unreachable')
    assert.match(agentIdentityLine(result, '5'), /pair again with --assistant-id 5/)
    assert.equal((await waiting()).identityPublic, offered.identityPublic, 'it still waits')
    const healthy = keyServer(offered.identityPublic)
    assert.equal((await install(home, await waiting(), healthy.fetchImpl)).kind, 'installed')
    assert.equal((await readHostRecord(dir)).identityPublic, offered.identityPublic)
  })

  test(`${name} right after an unclear answer does not drop the new key either`, async (t) => {
    const { home } = await homeWithIdentity(t, false)
    const offered = newIdentity()
    const server = keyServer(null, (key, state) => state.calls === 1
      ? Response.json({ message: 'Bad Gateway' }, { status: 502 })
      : Response.json({ message }, { status }))
    assert.equal((await install(home, offered, server.fetchImpl)).kind, 'unreachable')
    assert.equal((await agentIdentityForPairing({ home, requestedId: String(AGENT) })).identityPublic, offered.identityPublic)
  })
}

for (const status of [408, 425, 429]) {
  test(`a ${status} is a server to ask again, not a refusal`, async (t) => {
    const { home } = await emptyHome(t)
    const server = keyServer(null, (key, state) => state.calls === 1
      ? Response.json({ message: 'later' }, { status })
      : server.rules(key, state))
    assert.equal((await install(home, newIdentity(), server.fetchImpl)).kind, 'installed')
  })
}

test('an agent with no earlier identity uses a key the server never confirmed, since nothing is lost by it', async (t) => {
  const { home, dir } = await emptyHome(t)
  const server = keyServer(null, async (key, state) => {
    await server.rules(key, state)
    throw new Error('socket hang up')
  })
  assert.equal((await install(home, newIdentity(), server.fetchImpl)).kind, 'unreachable')
  assert.equal((await readHostRecord(dir)).identityPublic, server.state.key, 'the key works if the server did install it')
  assert.deepEqual(await readdir(dir), ['vault-host.json'])
})

test('a refusal while another key still waits says to pair again with --assistant-id', async (t) => {
  const { home, dir } = await homeWithIdentity(t, false)
  const down = keyServer(null, () => { throw new Error('connect refused') })
  const first = newIdentity()
  const second = newIdentity()
  await install(home, first, down.fetchImpl)
  await install(home, second, down.fetchImpl)
  // The server holds the second; the first is offered first, is refused, and the line points at the one left.
  const server = keyServer(second.identityPublic)
  const waiting = () => agentIdentityForPairing({ home, requestedId: String(AGENT) })
  const refused = await install(home, await waiting(), server.fetchImpl)
  assert.equal(refused.kind, 'refused')
  assert.match(agentIdentityLine(refused, '5'), /pair again with --assistant-id 5/)
  assert.equal((await install(home, await waiting(), server.fetchImpl)).kind, 'installed')
  assert.equal((await readHostRecord(dir)).identityPublic, second.identityPublic)
})

test('a waiting key is used only when it is this agent\'s, whole and private to this account', async (t) => {
  const { home, dir, identity } = await homeWithIdentity(t, false)
  const file = join(dir, PENDING)
  const waiting = newIdentity()
  const offered = async () => (await agentIdentityForPairing({ home, requestedId: String(AGENT) })).identityPublic
  await writePendingIdentities(dir, AGENT, [waiting])
  assert.equal(await offered(), waiting.identityPublic)
  await writePendingIdentities(dir, AGENT + 1, [waiting])
  assert.equal(await offered(), identity.identityPublic, 'another agent\'s')
  await writeFile(file, '{"version":1,')
  assert.equal(await offered(), identity.identityPublic, 'damaged')
  if (process.platform !== 'win32') {
    await writePendingIdentities(dir, AGENT, [waiting])
    await chmod(file, 0o644)
    assert.equal(await offered(), identity.identityPublic, 'readable by others')
  }
})

test('a waiting key file this computer cannot check never stops a pairing', noLinks, async (t) => {
  const { home, dir, identity } = await homeWithIdentity(t, false)
  await symlink(join(home, 'nothing-here.json'), join(dir, PENDING))
  assert.equal((await agentIdentityForPairing({ home, requestedId: String(AGENT) })).identityPublic, identity.identityPublic)
})

test('the line for an installed key is ordinary output, and a note goes to the error output', async (t) => {
  const installed = await pairFresh(backend().fetchImpl as typeof fetch, (await emptyHome(t)).home)
  assert.match(installed.stdout, /this agent has its own signing key on this computer/)
  const refused = backend({ refuses: { status: 409, message: SERVER_REFUSALS.agentHasKey } })
  const noted = await pairFresh(refused.fetchImpl as typeof fetch, (await emptyHome(t)).home)
  assert.match(noted.output, /note: the server did not install/)
  assert.doesNotMatch(noted.stdout, /note: the server did not install/)
})

test('the server hands the apps tools the key pairing stored', () => {
  const source = nodeFs.readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
  assert.match(source, /handleAppsTool\([^]{0,400}signingKey: \(\) => agentSigningSecret\(homedir\(\), ASSISTANT_ID\),/)
})

test('a waiting key file this computer cannot check is never written over', async (t) => {
  const { home, dir } = await homeWithIdentity(t, false)
  const waiting = newIdentity()
  await writePendingIdentities(dir, AGENT, [waiting])
  const before = await readFile(join(dir, PENDING), 'utf8')
  const good = windowsSecurity()
  const security = {
    ...good,
    readWindowsAcl: async (path: string) => {
      if (path.endsWith(PENDING)) throw new Error('powershell timed out')
      return good.readWindowsAcl()
    },
  }
  const server = keyServer()
  assert.equal((await install(home, newIdentity(), server.fetchImpl, { security })).kind, 'store_failed')
  assert.equal(server.state.calls, 0)
  assert.equal(await readFile(join(dir, PENDING), 'utf8'), before)
})

test('every ask for the install has a deadline', async (t) => {
  const { home } = await emptyHome(t)
  const signals: unknown[] = []
  const server = keyServer()
  const watching = (async (input: string | URL | Request, init?: RequestInit) => {
    signals.push(init?.signal)
    return server.fetchImpl(input, init)
  }) as typeof fetch
  await install(home, newIdentity(), watching)
  assert.equal(signals.length, 1)
  assert.ok(signals[0] instanceof AbortSignal)
})

test('the daemon tries its vault set up again when a pairing held the lock', async (t) => {
  const { dir } = await homeWithIdentity(t, false)
  await writeFile(`${dir}.setup.lock`, '')
  const result = await ensureAutoHost({
    stateDir: dir, assistantId: AGENT, ownerId: OWNER, apiBase: API, pairingToken: TOKEN, env: {},
    fetch: (async () => Response.json({ status: 'offered' })) as unknown as typeof fetch, lock: { waitMs: 60 },
  })
  assert.deepEqual(result, { status: 'unavailable', retry: true, busy: true })
})

test('a waiting key the server refuses is dropped and the working key is offered next time', async (t) => {
  const { home, dir, identity } = await homeWithIdentity(t)
  const down = keyServer(identity.identityPublic, () => { throw new Error('connect refused') })
  assert.equal((await install(home, newIdentity(), down.fetchImpl)).kind, 'unreachable')
  const up = keyServer(identity.identityPublic)
  const waiting = await agentIdentityForPairing({ home, requestedId: String(AGENT) })
  assert.notEqual(waiting.identityPublic, identity.identityPublic)
  assert.equal((await install(home, waiting, up.fetchImpl)).kind, 'refused')
  const record = await readHostRecord(dir)
  assert.equal(record.identityPublic, identity.identityPublic)
  assert.equal(hostPinStatus(record), 'pinned')
  assert.equal((await agentIdentityForPairing({ home, requestedId: String(AGENT) })).identityPublic, identity.identityPublic)
})

test('the new key is already on this computer while the server decides', async (t) => {
  const { home, dir } = await emptyHome(t)
  let held = ''
  const server = keyServer(null, async (key, state) => {
    held = await readFile(join(dir, PENDING), 'utf8')
    return server.rules(key, state)
  })
  const offered = newIdentity()
  assert.equal((await install(home, offered, server.fetchImpl)).kind, 'installed')
  assert.ok(held.includes(offered.secret), 'a crash right after the install cannot lose the key')
  assert.deepEqual(await readdir(dir), ['vault-host.json'])
})

test('a new agent whose key this computer cannot store asks the server for nothing', modeBits, async (t) => {
  const { home, dir } = await emptyHome(t)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o500)
  const server = keyServer()
  try {
    assert.equal((await install(home, newIdentity(), server.fetchImpl)).kind, 'store_failed')
  } finally {
    await chmod(dir, 0o700)
  }
  assert.equal(server.state.calls, 0)
})

for (const [name, status, kind] of [['has no install route', 404, 'not_offered'], ['refuses the key', 409, 'refused']] as const) {
  test(`a server that ${name}: no uninstalled key is left as this agent's identity`, async (t) => {
    const { home, dir } = await emptyHome(t)
    const server = keyServer(null, () => Response.json({ message: 'no' }, { status }))
    const result = await install(home, newIdentity(), server.fetchImpl)
    assert.equal(result.kind, kind)
    assert.equal(server.state.calls, 1, 'a plain answer is not asked again')
    // hoai vault-host asks for the owner's key only while no identity is stored.
    assert.equal(hostPinStatus(await readHostRecord(dir)), 'no_identity')
    assert.deepEqual(await readdir(dir), [])
  })
}

test('a 404 is a server without the install route, whatever its body says', async (t) => {
  const { home } = await emptyHome(t)
  const server = keyServer(null, () => new Response('<html>made up page</html>', { status: 404 }))
  assert.equal((await install(home, newIdentity(), server.fetchImpl, { security: testSecurity })).kind, 'not_offered')
  assert.equal(server.state.calls, 1)
})

test('a stored identity whose halves do not belong together is never offered', async (t) => {
  const { home, dir } = await homeWithIdentity(t, false)
  const record = await readHostRecord(dir)
  for (const identityPublic of [newIdentity().identityPublic, 'not a key']) {
    await writeHostRecord(dir, { ...record, identityPublic })
    const offered = await agentIdentityForPairing({ home, requestedId: String(AGENT) })
    assert.notEqual(offered.identityPublic, identityPublic)
    assert.notEqual(offered.secret, record.signingSecret)
  }
  const other = newIdentity()
  await writeHostRecord(dir, { ...record, assistantId: AGENT + 1, signingSecret: other.secret, identityPublic: other.identityPublic })
  assert.notEqual((await agentIdentityForPairing({ home, requestedId: String(AGENT) })).identityPublic, other.identityPublic)
})

test('a refusal that carries terminal control characters is not printed', async (t) => {
  const { home } = await homeWithIdentity(t)
  for (const message of ['\u001b[2Jcleared', '\u001b]0;title\u0007', 'two\nlines', '\u009b2J']) {
    const server = keyServer(null, () => Response.json({ message }, { status: 409 }))
    const line = agentIdentityLine(await install(home, newIdentity(), server.fetchImpl))
    assert.doesNotMatch(line, /[\u0000-\u001f\u007f-\u009f]/)
    assert.match(line, /HTTP 409/)
  }
})

test('each line says what happened and where the owner\'s new key goes', () => {
  assert.match(agentIdentityLine({ kind: 'store_failed', installed: true }), /the server installed this agent's new signing key but this computer could not store it/)
  assert.match(agentIdentityLine({ kind: 'not_offered', kept: true }), /keeps the agent's current signing key/)
  for (const result of [{ kind: 'refused', message: 'no' }, { kind: 'store_failed' }, { kind: 'unreachable' }, { kind: 'unreadable' }, { kind: 'busy' }]) {
    assert.match(agentIdentityLine(result, '5'), /hoai vault-host --assistant 5 --new-signing-key/, result.kind)
  }
  // An answer that never came is not a refusal: the key may well work.
  assert.doesNotMatch(agentIdentityLine({ kind: 'unreachable' }), /will refuse/)
})

// ---------------------------------------------------------------------------
// What can go wrong around the key, one block per rule.
//
// The steps below call installAgentIdentity with the repository's stand in for
// Windows access lists (real owner and mode bits elsewhere), so a Windows run
// starts no PowerShell for them.

const keyFileOf = (dir: string) => join(dir, 'vault-host.json')
const quick = { security: testSecurity }

// A link to nothing, and every other place that could go round without end.

async function linkToNothing(home: string) {
  const dir = join(home, '.bgos-agent', String(AGENT), 'vault')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await symlink(join(home, 'nothing-here.json'), keyFileOf(dir))
  return dir
}

test('a key file that is a link to nothing is refused, never taken for no file', noLinks, async (t) => {
  const { home } = await emptyHome(t)
  await assert.rejects(readHostRecord(await linkToNothing(home)), { code: 'VAULT_HOST_KEY_EXPOSED' })
})

for (const pinned of [false, true]) {
  test(`pairing ${pinned ? 'pinned' : 'a fresh agent'} over a key file that is a link to nothing ends with its line`, noLinks, async (t) => {
    const { home } = await emptyHome(t)
    const dir = await linkToNothing(home)
    const server = backend()
    const { code, output } = await pairFresh(server.fetchImpl as typeof fetch, home, BACKEND, { pinned })
    assert.equal(code, PAIR_EXIT_CODES.DONE, output)
    assert.equal(server.state.enrollCalls, 0, 'no key is asked for that this computer could not keep')
    assert.ok(output.includes(`(${keyFileOf(dir)} is a link, not a file of its own)`), output)
    assert.match(output, OWNER_REMEDY)
    assert.equal(nodeFs.lstatSync(keyFileOf(dir)).isSymbolicLink(), true, 'the link is left as it was')
    assert.deepEqual(await readdir(dir), ['vault-host.json'], 'no temporary file is left')
  })
}

test('making the key file tries once more when another process made it first, and never loops', async (t) => {
  const { dir } = await emptyHome(t)
  let links = 0
  // A disk where no key file is ever seen and every create finds one there.
  const disk = {
    ...nodeFs,
    existsSync: (path: nodeFs.PathLike) => (String(path).endsWith('vault-host.json') ? false : nodeFs.existsSync(path)),
    linkSync: () => {
      if (++links > 5) throw new Error('the create kept being tried')
      throw Object.assign(new Error('EEXIST: file already exists'), { code: 'EEXIST' })
    },
  } as unknown as typeof nodeFs
  await assert.rejects(loadOrCreateHostKey(dir, AGENT, disk, testSecurity), { code: 'VAULT_HOST_KEY_UNAVAILABLE' })
  assert.equal(links, 2, 'the first try and one more')
  assert.deepEqual(await readdir(dir), [], 'no temporary file is left')
})

/** The real disk, where taking the set up lock gives up after 500 tries, so a lock that never waits fails its test. */
function countedLocks() {
  const state = { tries: 0 }
  const disk = {
    ...nodeFs,
    openSync: (path: nodeFs.PathLike, ...rest: [nodeFs.OpenMode, nodeFs.Mode?]) => {
      if (String(path).endsWith('.setup.lock') && ++state.tries > 500) throw new Error('the lock kept being tried')
      return nodeFs.openSync(path, ...rest)
    },
  } as unknown as typeof nodeFs
  return { state, disk }
}

test('a set up lock that is a link to nothing is waited for like any lock, then left', noLinks, async (t) => {
  const { home, dir } = await emptyHome(t)
  await mkdir(join(home, '.bgos-agent', String(AGENT)), { recursive: true })
  await symlink(join(home, 'nothing-here'), `${dir}.setup.lock`)
  const { state, disk } = countedLocks()
  assert.equal(await withSetupLock(dir, disk, async () => 'worked', { waitMs: 80 }), null)
  assert.ok(state.tries <= 10, `tried ${state.tries} times in 80 ms`)
  const line = agentIdentityLine(await install(home, newIdentity(), keyServer().fetchImpl, { lock: { waitMs: 1 } }), '5')
  assert.ok(line.includes(`(${dir}.setup.lock is a link, not a file of its own)`), line)
})

test('an old set up lock this computer cannot remove ends the wait, and pairing says what is in the way', modeBits, async (t) => {
  const { home, dir } = await emptyHome(t)
  const agentDir = join(home, '.bgos-agent', String(AGENT))
  await mkdir(agentDir, { recursive: true })
  await writeFile(`${dir}.setup.lock`, '')
  await utimes(`${dir}.setup.lock`, new Date(0), new Date(0))
  await chmod(agentDir, 0o500)
  const server = keyServer()
  try {
    const { state, disk } = countedLocks()
    const result = await install(home, newIdentity(), server.fetchImpl, { ...quick, fs: disk, lock: { waitMs: 80 } })
    assert.equal(result.kind, 'busy')
    assert.ok(state.tries <= 10, `tried ${state.tries} times in 80 ms`)
    assert.ok(agentIdentityLine(result, '5').includes(`(${agentDir} does not take writes)`), agentIdentityLine(result, '5'))
  } finally {
    await chmod(agentDir, 0o700)
  }
  assert.equal(server.state.calls, 0)
})

// Time limits. The Helper stops a pairing after PAIR_TIMEOUT_MS and calls it failed.

/** A server that takes the request and never answers; it lets go only when the caller gives up. */
const neverAnswers = (init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
  init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
})

/** Pair with a backend that does the work of every request to `path` and answers none (or only the first). */
async function pairWhileSilent(t: { after: (fn: () => unknown) => void }, path: string, times = Infinity) {
  const { home } = await emptyHome(t)
  const server = backend()
  let silent = 0
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const answer = await server.fetchImpl(input, init)
    return String(input).endsWith(path) && silent++ < times ? neverAnswers(init) : answer
  }) as typeof fetch
  return { ...await pairFresh(fetchImpl, home, BACKEND, { requestTimeoutMs: 100 }), server, silent: () => silent }
}

test('an exchange that never answers ends in its plain line', slowPowerShell, async (t) => {
  const { code, output } = await pairWhileSilent(t, '/integrations/pair-exchange')
  assert.equal(code, PAIR_EXIT_CODES.UNEXPECTED_ERROR, output)
  // The server did the work, so it is told as a code that may be used (test/pair-lost-answer.test.ts).
  assert.match(output, /HOAI did not confirm this pairing \(no answer in/)
  assert.doesNotMatch(output, /internet connection/)
})

for (const [name, path, times, line] of [
  ['catalog', '/agent-catalog', Infinity, /paired\. Adding your agent/],
  ['bind', '/assistants', Infinity, /could not bind the agent automatically \(\S[^\n]*\); checking the app/],
  ['first status poll', '/integrations/me', 1, /paired\. Adding your agent/],
] as const) {
  test(`a ${name} that never answers does not hold pairing up`, slowPowerShell, async (t) => {
    const { code, output, server } = await pairWhileSilent(t, path, times)
    assert.equal(code, PAIR_EXIT_CODES.DONE, output)
    assert.match(output, line)
    assert.equal(server.state.enrollCalls, 1)
    assert.match(output, /this agent has its own signing key on this computer/)
  })
}

test('an install that never answers is asked three times, then told as could not confirm', slowPowerShell, async (t) => {
  const { code, output, silent } = await pairWhileSilent(t, '/signing-key')
  assert.equal(code, PAIR_EXIT_CODES.DONE, output)
  assert.equal(silent(), 3)
  assert.match(output, /could not confirm that the server installed this agent's signing key \(no answer\)/)
})

test('status polls that never answer end with the wait for the agent, not a whole request later', slowPowerShell, async (t) => {
  const { home } = await emptyHome(t)
  const server = backend()
  const started = Date.now()
  const { output } = await pairFresh(((input: string | URL | Request, init?: RequestInit) =>
    String(input).endsWith('/integrations/me') ? neverAnswers(init) : server.fetchImpl(input, init)) as typeof fetch,
  home, BACKEND, { requestTimeoutMs: 30_000, bindTimeoutMs: 200 })
  assert.match(output, /no agent is bound yet/)
  assert.ok(Date.now() - started < 20_000)
})

test('a pairing that has used up its time does not wait for a held key lock', slowPowerShell, async (t) => {
  const { home, dir } = await emptyHome(t)
  await mkdir(join(home, '.bgos-agent', String(AGENT)), { recursive: true })
  await writeFile(`${dir}.setup.lock`, '')
  // The clock pairing counts itself by: it starts at 0, and every later look says 169 s.
  let looks = 0
  t.mock.method(performance, 'now', () => (looks++ === 0 ? 0 : 169_000))
  const started = Date.now()
  const { code, output } = await pairFresh(backend().fetchImpl as typeof fetch, home)
  assert.equal(code, PAIR_EXIT_CODES.DONE, output)
  assert.match(output, /another set up of this agent is using them/)
  assert.ok(Date.now() - started < 40_000, 'the whole lock wait would be 65 s')
})

test('every request of a pairing carries a time limit', async (t) => {
  const { home } = await emptyHome(t)
  const server = backend()
  const without: string[] = []
  await pairFresh((async (input: string | URL | Request, init?: RequestInit) => {
    if (!(init?.signal instanceof AbortSignal)) without.push(String(input))
    return server.fetchImpl(input, init)
  }) as typeof fetch, home)
  assert.deepEqual(without, [])
})

test('replacing this computer\'s own earlier pairing gives up on a server that never answers', slowPowerShell, async (t) => {
  const { home } = await emptyHome(t)
  await mkdir(join(home, '.bgos-agent'), { recursive: true })
  await writeFile(join(home, '.bgos-agent', `credentials-${AGENT}.json`), JSON.stringify({
    backendUrl: API, pairingToken: TOKEN, pairingId: PAIRING, userId: OWNER, assistantId: AGENT, pairedAt: '2026-01-01T00:00:00.000Z',
  }))
  const body = { message: `Pairing refused: Helper (agent ${AGENT}) is already served by live pairing ${PAIRING} (rig). Revoke pairing ${PAIRING} in BGOS (or stop that daemon and retry in ~10 minutes) before pairing this machine.` }
  const asked: string[] = []
  for (const silent of ['/integrations/me', `/pairings/${PAIRING}`]) {
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      asked.push(`${init?.method ?? 'GET'} ${String(input).slice(API.length)}`)
      if (String(input).endsWith(silent)) return neverAnswers(init)
      return Response.json({ assistants: [{ assistant_id: AGENT, agent_route: 'claude', name: 'Juno' }] })
    }) as typeof fetch
    assert.deepEqual(await pairing.replaceOwnLivePairing({
      status: 409, body, requestedId: String(AGENT), home, apiBase: API, fetchImpl, timeoutMs: 50,
    }), { replaced: false })
  }
  assert.deepEqual(asked, ['GET /integrations/me', 'GET /integrations/me', `DELETE /integrations/pairings/${PAIRING}`])
})

test('a whole pairing stays inside the time the Helper gives it, whatever the server and the lock do', () => {
  const { EXCHANGE_MS, EXCHANGE_MIN_MS, REQUEST_MS, BIND_WAIT_MIN_MS, INSTALL_MS, KEY_READ_MS, TOTAL_MS } = pairing.PAIR_LIMITS
  // Every step takes its whole limit: the checks before the exchange, the exchange (refused after `first` ms when
  // this computer's own pairing is in the way, and tried again), the catalog, the bind, the polls, the lock, the install.
  for (const reads of [0, 5_000, KEY_READ_MS]) {
    for (const first of [null, 0, 1_000, 16_000, 24_000, 39_000, 39_200, 60_000, Infinity]) {
      let at = reads
      const exchange = pairing.exchangeLimitMs(at)
      assert.ok(exchange >= 70_000 && exchange <= EXCHANGE_MS, `${exchange} ms for the exchange`)
      at += Math.min(first ?? Infinity, exchange)
      if (first !== null && pairing.mayExchangeAgain(at)) {
        at += 2 * REQUEST_MS
        assert.ok(pairing.exchangeLimitMs(at) >= EXCHANGE_MIN_MS)
        at += pairing.exchangeLimitMs(at)
      }
      at += 2 * REQUEST_MS
      assert.ok(pairing.bindWaitMs(at) >= BIND_WAIT_MIN_MS)
      at += pairing.bindWaitMs(at)
      at += pairing.keyLockWaitMs(at) + INSTALL_MS
      assert.ok(at <= TOTAL_MS, `checks ${reads} ms and a first answer after ${first} ms make ${at} ms`)
    }
  }
  assert.equal(pairing.bindWaitMs(20_000), 60_000, 'a pairing that meets no trouble waits a minute for the agent, as before')
  assert.ok(TOTAL_MS <= PAIR_TIMEOUT_MS - 10_000, 'with room for what pairing does on this computer')
  // In a pairing that meets no trouble the wait outlasts a lock a dead run left behind (60 s).
  assert.ok(pairing.keyLockWaitMs(20_000) > 60_000)
})

// The server's words reach the terminal only as one short plain line (mutant M12).

for (const [name, message] of [
  ['a delete character', 'x\u007fy'],
  ['a tab', 'x\ty'],
  ['a carriage return', 'x\ry'],
  ['more than 300 characters', 'x'.repeat(301)],
  ['no text', ['assistant_id must be an integer number']],
] as const) {
  test(`M12: a refusal with ${name} gives the fixed HTTP status text`, async (t) => {
    const { home } = await emptyHome(t)
    const server = keyServer(null, () => Response.json({ message }, { status: 409 }))
    const result = await install(home, newIdentity(), server.fetchImpl, quick)
    assert.equal(result.kind, 'refused')
    assert.equal(result.message, 'HTTP 409')
  })
}

test('a refusal is printed without invisible or direction characters, and one of only those gives the HTTP status', async (t) => {
  const { home } = await emptyHome(t)
  for (const [message, told] of [
    ['This \u202epairing\u202c does\u200b not serve\u2066 that agent.\ufeff\u{e0041}', 'This pairing does not serve that agent.'],
    ['\u202e\u200b', 'HTTP 409'],
    ['two\u2028lines', 'HTTP 409'],
  ]) {
    const result = await install(home, newIdentity(), keyServer(null, () => Response.json({ message }, { status: 409 })).fetchImpl, quick)
    assert.deepEqual([result.kind, result.message], ['refused', told])
  }
})

// A waiting file that cannot be used is moved aside and named, never written over.

for (const [name, spoil, problem, skip] of [
  ['damaged', async (file: string) => { await writeFile(file, '{"version":1,') }, 'is damaged', false],
  ['damaged in one entry', async (file: string) => {
    const waiting = JSON.parse(await readFile(file, 'utf8'))
    await writeFile(file, JSON.stringify({ ...waiting, identities: [...waiting.identities, { secret: 5 }] }))
  }, 'is damaged', false],
  ['of another agent', async (file: string) => {
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), assistantId: AGENT + 1 }))
  }, "holds another agent's keys", false],
  ['readable by others', async (file: string) => { await chmod(file, 0o644) }, 'can be read by other users', modeBits.skip],
] as const) {
  test(`a waiting key file that is ${name} is moved aside with its bytes, and a line names both places`, { skip }, async (t) => {
    for (const outcome of ['installed', 'refused', 'unreachable', 'the key already in place']) {
      const same = outcome === 'the key already in place'
      const { home, dir, identity } = await homeWithIdentity(t)
      const file = join(dir, PENDING)
      const waiting = newIdentity()
      await writePendingIdentities(dir, AGENT, [waiting], undefined, testSecurity)
      await spoil(file)
      const bytes = await readFile(file, 'utf8')
      const server = keyServer(same ? identity.identityPublic : null,
        outcome === 'refused' ? () => Response.json({ message: 'no' }, { status: 409 })
          : outcome === 'unreachable' ? () => { throw new Error('socket hang up') } : undefined)
      const result = await install(home, same ? identity : newIdentity(), server.fetchImpl, quick)
      assert.equal(result.kind, same ? 'installed' : outcome)
      const aside = (await readdir(dir)).filter((entry) => entry.endsWith('.aside'))
      assert.equal(aside.length, 1, `${outcome}: ${await readdir(dir)}`)
      const moved = join(dir, aside[0])
      assert.equal(await readFile(moved, 'utf8'), bytes, 'the key in it is still there')
      if (process.platform !== 'win32') assert.equal((await stat(moved)).mode & 0o077, 0, 'and private now')
      const line = pairing.asideLine(result.aside!, '5')
      assert.ok(line.includes(`${file} ${problem}`) && line.includes(moved), line)
      assert.match(line, OWNER_REMEDY)
      assert.ok(!line.includes(waiting.secret) && !line.includes(waiting.identityPublic), 'no key is printed')
    }
  })
}

test('a whole pairing prints the line for a waiting file it moved aside', async (t) => {
  const { home, dir } = await homeWithIdentity(t)
  await writeFile(join(dir, PENDING), '{"version":1,', { mode: 0o600 })
  // On Windows a file written by the test itself has the folder's access list, which is the test's own setup.
  const { code, output, stdout } = await pairFresh(backend().fetchImpl as typeof fetch, home)
  assert.equal(code, PAIR_EXIT_CODES.DONE, output)
  assert.match(output, /vault-host\.pending\.json (is damaged|can be read by other users), so pairing did not use the keys in it and moved it to /)
  assert.doesNotMatch(stdout, /moved it to/)
})

test('a waiting file that cannot be moved aside is left as it was, and nothing is asked', async (t) => {
  const { home, dir, identity } = await homeWithIdentity(t)
  const file = join(dir, PENDING)
  await writePendingIdentities(dir, AGENT, [newIdentity()], undefined, testSecurity)
  await writeFile(file, '{"version":1,')
  const disk = { ...nodeFs, renameSync: (from: nodeFs.PathLike, to: nodeFs.PathLike) => {
    if (String(to).endsWith('.aside')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
    nodeFs.renameSync(from, to)
  } } as unknown as typeof nodeFs
  const server = keyServer(identity.identityPublic)
  assert.equal((await install(home, newIdentity(), server.fetchImpl, { ...quick, fs: disk })).kind, 'store_failed')
  assert.equal(server.state.calls, 0)
  assert.equal(await readFile(file, 'utf8'), '{"version":1,')
  // The key already in place is confirmed all the same, and the file is still not removed.
  assert.equal((await install(home, identity, server.fetchImpl, { ...quick, fs: disk })).kind, 'installed')
  assert.equal(await readFile(file, 'utf8'), '{"version":1,')
})

test('a changed key drops the registration and the pin of the old one, and the same key keeps them', async (t) => {
  const { dir, identity } = await homeWithIdentity(t)
  await provisionSigningIdentity(dir, AGENT, identity.secret)
  const same = await readHostRecord(dir)
  assert.ok(same.registration && same.pin)
  await provisionSigningIdentity(dir, AGENT, newIdentity().secret)
  const changed = await readHostRecord(dir)
  assert.equal('registration' in changed, false)
  assert.equal('pin' in changed, false)
  assert.equal(changed.hostSeed, same.hostSeed, 'the host key stays')
})

test('Windows: the key step of a new agent starts PowerShell ten times, not fourteen', async (t) => {
  const { home, dir } = await emptyHome(t)
  const acl = await windowsSecurity().readWindowsAcl()
  let starts = 0
  const security = createWindowsVaultSecurity({ execFileImpl: ((_file: string, _args: string[], options: any, done: any) => {
    starts++
    done(null, options.env.HOAI_VAULT_ACL_PATH.split('\n').map(() => JSON.stringify(acl)).join('\r\n'))
  }) as any })
  assert.equal((await install(home, newIdentity(), keyServer().fetchImpl, { security })).kind, 'installed')
  assert.equal(starts, 10)
  starts = 0
  assert.ok(await readHostRecord(dir, undefined, security))
  assert.equal(starts, 1, 'the folder and the file in one')
})

// The line names the file and what is wrong with it, then the advice.

test('a damaged key file is named, with what is wrong with it, before the advice', async (t) => {
  const { home, dir } = await emptyHome(t)
  await loadOrCreateHostKey(dir, AGENT)
  await writeFile(keyFileOf(dir), '{"version":1,')
  const server = backend()
  const { code, output } = await pairFresh(server.fetchImpl as typeof fetch, home, BACKEND, { pinned: true })
  assert.equal(code, PAIR_EXIT_CODES.DONE, output)
  assert.equal(server.state.enrollCalls, 0)
  assert.ok(output.includes(`could not use the agent's key file (${keyFileOf(dir)} is damaged), so pairing left it as it is`), output)
  assert.match(output, OWNER_REMEDY)
  assert.equal(await readFile(keyFileOf(dir), 'utf8'), '{"version":1,')
})

test('a key file other users can read is named as such, and left as it is', modeBits, async (t) => {
  const { home, dir } = await homeWithIdentity(t)
  await chmod(keyFileOf(dir), 0o644)
  const bytes = await readFile(keyFileOf(dir), 'utf8')
  const server = keyServer()
  const result = await install(home, newIdentity(), server.fetchImpl)
  assert.ok(agentIdentityLine(result, '5').includes(`(${keyFileOf(dir)} can be read by other users)`), agentIdentityLine(result, '5'))
  assert.equal(server.state.calls, 0)
  assert.equal(await readFile(keyFileOf(dir), 'utf8'), bytes)
})

test('a key file that names another agent is named as such', async (t) => {
  const { home, dir } = await emptyHome(t)
  await provisionSigningIdentity(dir, AGENT + 1, newIdentity().secret, undefined, testSecurity)
  const line = agentIdentityLine(await install(home, newIdentity(), keyServer().fetchImpl, quick), '5')
  assert.ok(line.includes(`(${keyFileOf(dir)} holds another agent's key)`), line)
})

test('a key file Windows cannot answer for is named without calling it damaged or shared', async (t) => {
  const { home, dir } = await homeWithIdentity(t)
  const line = agentIdentityLine(await install(home, newIdentity(), keyServer().fetchImpl, { security: windowsSecurity({ fails: Infinity }) }), '5')
  assert.ok(line.includes(`(this computer could not confirm that ${keyFileOf(dir)} is private to this account)`), line)
})

test('a vault folder that takes no new key is named as such, and the kept key is named as kept', modeBits, async (t) => {
  for (const kept of [true, false]) {
    const { home, dir } = kept ? await homeWithIdentity(t) : await emptyHome(t)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await chmod(dir, 0o500)
    const server = keyServer()
    const result = await install(home, newIdentity(), server.fetchImpl).finally(() => chmod(dir, 0o700))
    const line = agentIdentityLine(result, '5')
    assert.ok(line.includes(`(${dir} does not take writes)`), line)
    assert.equal(/keeps the agent's current signing key/.test(line), kept, line)
    assert.equal(server.state.calls, 0)
  }
})

test('something that is no folder where the vault folder goes is named, and nothing is asked', async (t) => {
  const { home, dir } = await emptyHome(t)
  await mkdir(join(home, '.bgos-agent', String(AGENT)), { recursive: true })
  await writeFile(dir, '', { mode: 0o600 })
  const server = keyServer()
  const line = agentIdentityLine(await install(home, newIdentity(), server.fetchImpl, quick), '5')
  assert.ok(line.includes(`(${dir} is not a folder)`), line)
  assert.equal(server.state.calls, 0)
})

// An answer that says nothing about the key is no refusal.

for (const [name, status, body] of [
  ['a gateway page (502)', 502, '<html>made up page</html>'],
  ['a server error in the server\'s own shape (500)', 500, '{"statusCode":500,"message":"Internal server error"}'],
  ['a page that is not JSON (200)', 200, '<html>made up page</html>'],
  ['a refusal page that is not JSON (403)', 403, '<html>made up page</html>'],
] as const) {
  test(`${name} every time is told as could not confirm, never as a refusal`, async (t) => {
    const { home, dir } = await homeWithIdentity(t)
    const before = await readFile(keyFileOf(dir), 'utf8')
    const server = keyServer(null, () => new Response(body, { status }))
    const result = await install(home, newIdentity(), server.fetchImpl, quick)
    assert.equal(result.kind, 'unreachable')
    assert.equal(server.state.calls, 3, 'asked again, and not without end')
    const line = agentIdentityLine(result, '5')
    assert.ok(line.includes(`could not confirm that the server installed a new signing key (HTTP ${status})`), line)
    assert.doesNotMatch(line, /did not install|will refuse/)
    assert.equal(await readFile(keyFileOf(dir), 'utf8'), before)
    const fresh = agentIdentityLine({ kind: 'unreachable', message: `HTTP ${status}` }, '5')
    assert.ok(fresh.includes(`could not confirm that the server installed this agent's signing key (HTTP ${status})`), fresh)
  })
}

// Rules an undone copy used to pass (M03, M10, M14, M15).

test('M03: pairing pinned never offers the key of a file that names another agent', async (t) => {
  const { home, dir } = await emptyHome(t)
  const other = newIdentity()
  await provisionSigningIdentity(dir, AGENT + 1, other.secret)
  const server = backend()
  await pairFresh(server.fetchImpl as typeof fetch, home, BACKEND, { pinned: true })
  assert.match(server.state.exchangeKey ?? '', /^[A-Za-z0-9_-]{59}$/)
  assert.notEqual(server.state.exchangeKey, other.identityPublic)
})

for (const [name, body] of [
  ['no installed field', { key_id: 'a5.made-up' }],
  ['installed as text', { installed: 'true' }],
  ['installed false', { installed: false }],
] as const) {
  test(`M10: a 200 with ${name} is no install, and the kept key stays`, async (t) => {
    const { home, dir } = await homeWithIdentity(t)
    const before = await readFile(keyFileOf(dir), 'utf8')
    const result = await install(home, newIdentity(), keyServer(null, () => Response.json(body)).fetchImpl, quick)
    assert.deepEqual([result.kind, result.message, result.kept], ['refused', 'HTTP 200', true])
    assert.equal(await readFile(keyFileOf(dir), 'utf8'), before)
  })
}

test('M14: a store another program changed in between is not counted as stored, and the installed key still waits here', async (t) => {
  const { home, dir } = await emptyHome(t)
  const someoneElse = newIdentity()
  // The record is renamed into place, then another program writes its own key over it.
  const disk = {
    ...nodeFs,
    renameSync: (from: nodeFs.PathLike, to: nodeFs.PathLike) => {
      nodeFs.renameSync(from, to)
      if (!String(to).endsWith('vault-host.json')) return
      const record = JSON.parse(nodeFs.readFileSync(to, 'utf8'))
      nodeFs.writeFileSync(to, JSON.stringify({ ...record, signingSecret: someoneElse.secret, identityPublic: someoneElse.identityPublic }))
    },
  } as unknown as typeof nodeFs
  const offered = newIdentity()
  const result = await install(home, offered, keyServer().fetchImpl, { ...quick, fs: disk })
  assert.deepEqual([result.kind, result.installed], ['store_failed', true])
  const line = agentIdentityLine(result, '5')
  assert.ok(line.includes(`(${keyFileOf(dir)} was changed by another program while the key was written)`), line)
  const waiting = JSON.parse(await readFile(join(dir, PENDING), 'utf8'))
  assert.deepEqual(waiting.identities, [offered])
})

test('M15: pairing again pinned over a file that already holds the key leaves the file as it was', async () => {
  const { home, dir, before } = await pinnedHome()
  try {
    const was = await stat(keyFileOf(dir))
    const bytes = await readFile(keyFileOf(dir), 'utf8')
    const { code, output } = await pairFresh(backend().fetchImpl as typeof fetch, home, BACKEND, { pinned: true })
    assert.equal(code, PAIR_EXIT_CODES.DONE, output)
    assert.match(output, /this agent has its own signing key on this computer/)
    const now = await stat(keyFileOf(dir))
    assert.deepEqual([now.ino, now.mtimeMs], [was.ino, was.mtimeMs], 'nothing was written over it')
    assert.equal(await readFile(keyFileOf(dir), 'utf8'), bytes)
    assert.deepEqual((await readHostRecord(dir)).pin, before.pin)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

// The advice is said once.

test('a refusal that already gives the advice is not followed by it again', () => {
  const advice = /ask the owner to change this agent's key in HOAI/gi
  for (const result of [
    ...Object.values(SERVER_REFUSALS).flatMap((message) => [false, true].flatMap((kept) =>
      [false, true].map((waiting) => ({ kind: 'refused', message, kept, waiting })))),
    { kind: 'refused', message: 'HTTP 409' },
    { kind: 'unreachable', message: 'HTTP 502' },
    { kind: 'unreachable', kept: true },
    { kind: 'unreadable', problem: '/made/up/vault-host.json is damaged' },
    { kind: 'busy', problem: '/made/up does not take writes' },
    { kind: 'store_failed', problem: '/made/up/vault does not take writes' },
    { kind: 'store_failed', installed: true, problem: '/made/up/vault does not take writes' },
  ]) {
    const line = agentIdentityLine(result, '5')
    assert.equal(line.match(advice)?.length, 1, line)
    assert.equal(line.match(/hoai vault-host --assistant 5 --new-signing-key/g)?.length, 1, line)
    assert.doesNotMatch(line, /undefined|\.\.|\(\)/, line)
  }
})

test('the advice to pair again says which code works for an agent that existed before', () => {
  const line = agentIdentityLine({ kind: 'unreachable', kept: true }, '5')
  assert.match(line, /pair again with --assistant-id 5 and a code the owner made for this agent in HOAI, or ask the owner/)
})

// What travels, and what does not.

test('the exchange names the key only when there is one, and the install sends exactly the two fields the server reads', async (t) => {
  assert.equal('signing_public_key' in buildExchangeBody({ code: 'BGOS-7F3A-2K', deviceLabel: 'rig' }), false)
  const { home } = await emptyHome(t)
  const server = backend()
  await pairFresh(server.fetchImpl as typeof fetch, home)
  assert.deepEqual(JSON.parse(server.state.bodies.at(-1)!), { assistant_id: AGENT, signing_public_key: server.state.exchangeKey })
})

test('a pairing that ends with no agent bound installs nothing and stores nothing', async (t) => {
  const { home, dir } = await emptyHome(t)
  const server = backend()
  const { code, output } = await pairFresh(server.fetchImpl as typeof fetch, home, BACKEND, { bindTimeoutMs: 0 })
  assert.equal(code, PAIR_EXIT_CODES.DONE, output)
  assert.equal(server.state.enrollCalls, 0)
  assert.equal(nodeFs.existsSync(dir), false)
  assert.match(output, /no agent is bound yet, so no signing key was installed/)
})

test('a new key whose halves do not match is never offered in place of the kept one', async (t) => {
  const { home, dir } = await homeWithIdentity(t)
  const before = await readFile(keyFileOf(dir), 'utf8')
  const server = keyServer()
  const result = await install(home, { secret: newIdentity().secret, identityPublic: newIdentity().identityPublic }, server.fetchImpl, quick)
  assert.equal(result.kind, 'store_failed')
  assert.equal(server.state.calls, 0)
  assert.equal(await readFile(keyFileOf(dir), 'utf8'), before)
})

test('a tool that uses a key the owner assigned reads the identity pairing stored', async (t) => {
  const { home, dir } = await emptyHome(t)
  const offered = newIdentity()
  await install(home, offered, keyServer().fetchImpl, quick)
  const identity = await readIdentity({ stateDir: dir, assistantId: AGENT, pairingId: PAIRING, security: testSecurity })
  assert.equal(identity.signingSecret, offered.secret)
})

// Crashes and races.

for (const earlier of [false, true]) {
  test(`pairing dies after the server installed the key and before it is stored (${earlier ? 'an agent with an earlier key' : 'a new agent'}): the next pairing puts that key in place`, async (t) => {
    const { home, dir } = earlier ? await homeWithIdentity(t) : await emptyHome(t)
    const before = earlier ? await readFile(keyFileOf(dir), 'utf8') : null
    const offered = newIdentity()
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { writeSync } from 'node:fs'
      import { installAgentIdentity } from ${JSON.stringify(new URL('../bin/bgos-pair.mjs', import.meta.url).href)}
      const fetchImpl = () => { writeSync(1, 'the server installed it'); process.kill(process.pid, 'SIGKILL'); return new Promise(() => {}) }
      await installAgentIdentity({ ...JSON.parse(process.env.CASE), fetchImpl })`], {
      encoding: 'utf8', timeout: 120_000,
      env: { ...process.env, CASE: JSON.stringify({ home, assistantId: AGENT, identity: offered, apiBase: API, pairingId: PAIRING, pairingToken: TOKEN }) },
    })
    assert.equal(run.stdout, 'the server installed it', run.stderr)
    assert.notEqual(run.status, 0)
    assert.equal(nodeFs.existsSync(keyFileOf(dir)) ? await readFile(keyFileOf(dir), 'utf8') : null, before, 'the key file is as it was')

    // The server holds the key. The dead run's lock is still there, and is taken over once it is old.
    assert.equal(nodeFs.existsSync(`${dir}.setup.lock`), true)
    const server = keyServer(offered.identityPublic)
    const next = await agentIdentityForPairing({ home, requestedId: String(AGENT) })
    assert.equal(next.identityPublic, offered.identityPublic)
    assert.equal((await install(home, next, server.fetchImpl, { lock: { staleMs: 1 } })).kind, 'installed')
    assert.equal((await readHostRecord(dir)).identityPublic, offered.identityPublic)
    assert.deepEqual(await readdir(dir), ['vault-host.json'])
    assert.equal(nodeFs.existsSync(`${dir}.setup.lock`), false)
  })
}

for (const [name, same, answer] of [
  ['pinned, and the server holds its key', true, undefined],
  ['pinned, at an older server', true, () => Response.json({ message: 'Cannot POST' }, { status: 404 })],
  ['pinned, and no answer comes', true, () => { throw new Error('connect refused') }],
  ['with a plain code, and the server refuses', false, undefined],
  ['with a plain code, at an older server', false, () => Response.json({ message: 'Cannot POST' }, { status: 404 })],
  ['with a plain code, and no answer comes', false, () => { throw new Error('connect refused') }],
] as const) {
  test(`an agent paired before this version keeps its key file byte for byte (${name})`, async (t) => {
    const { home, dir, identity } = await homeWithIdentity(t)
    const bytes = await readFile(keyFileOf(dir))
    const was = await stat(keyFileOf(dir))
    const server = keyServer(identity.identityPublic, answer)
    const offered = same ? await agentIdentityForPairing({ home, requestedId: String(AGENT) }) : newIdentity()
    const result = await install(home, offered, server.fetchImpl, quick)
    assert.equal(result.kind === 'installed', same && !answer)
    assert.deepEqual(await readFile(keyFileOf(dir)), bytes)
    assert.equal((await stat(keyFileOf(dir))).mtimeMs, was.mtimeMs, 'not even the same bytes were written again')
  })
}
