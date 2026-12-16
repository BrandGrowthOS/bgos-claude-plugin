/**
 * appsident1 (mission 512 goal 3): a freshly paired agent can use connected
 * apps on its own computer, with no separate vault set up step.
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
import { chmod, mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { generateKeyPairSync } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'

import { agentIdentityForPairing, agentIdentityLine, installAgentIdentity, main, PAIR_EXIT_CODES } from '../bin/bgos-pair.mjs'
import { authHeaders, loadCredentialsFile, resolveAuth, resolveCredentialsPath } from '../lib/agent-credentials.ts'
import { agentSigningSecret, handleAppsTool } from '../lib/apps-tools.ts'
import { boundedFetch } from '../lib/bounded-fetch.ts'
import { hostPinStatus, provisionSigningIdentity, readHostRecord, writeHostRecord, writePendingIdentities } from '../lib/vault-host.mjs'
import { ensureAutoHost } from '../lib/vault-host-auto.mjs'
import { a2aKeyId, checkSignedRequest } from './fixtures/vault-server-contract.ts'

const BACKEND = 'https://rig.test'
const API = `${BACKEND}/api/v1`
const AGENT = 5
const PAIRING = 284
const TOKEN = 'pairing_token_made_up'
const OWNER = 'user_fixture_maya'

/**
 * The rig's backend, the parts pairing and apps_list touch. `refuses` answers
 * the install with that status and sentence, as the real route does for an
 * agent that already holds another key (appsidentfix1 F2).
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

async function pairFresh(fetchImpl: typeof fetch, existingHome?: string, backendUrl = BACKEND) {
  const home = existingHome ?? await mkdtemp(join(tmpdir(), 'appsident1-'))
  const folder = join(home, 'agents', 'juno')
  await mkdir(folder, { recursive: true })
  const output: string[] = []
  const originalLog = console.log
  const originalError = console.error
  console.log = (...values: unknown[]) => output.push(values.join(' '))
  console.error = (...values: unknown[]) => output.push(values.join(' '))
  try {
    // The app's fresh "Add an agent" code: no target and no pin.
    const code = await main(['BGOS-6MPJ-8S', '--backend', backendUrl, '--no-plugin-update'], {
      env: {}, home, cwd: folder, fetchImpl, isInteractive: () => false, bindTimeoutMs: 2_000,
    })
    return { home, code, output: output.join('\n') }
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
 * appsidentfix1 F3 (review RVAPPSIDENT1 Q2). An agent that already holds a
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

test('a vault folder that cannot take the new key: nothing is asked of the server and the pinned identity stays', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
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
 * appsidentfix2 D (review RVAPPSIDENT2 Q7). Once the server holds a key for
 * the agent, a pair again is refused (appsidentfix1 F2, the agentHasKey 409),
 * and since appsidentfix2 B a plain code pinned to an existing agent installs
 * nothing either. So no line may send the person to pair again for a key:
 * only the owner changing the agent's key in HOAI helps. The exception is a
 * key this computer holds and the server may have installed: the server
 * answers that same key again with installed, so offering it again settles it.
 */
const OWNER_REMEDY = /ask the owner to change this agent's key in HOAI/

/**
 * The server's refusal words today (BGOS SIGNING_KEY_REFUSALS, appsidentfix3 F).
 * None of them is helped by pairing again (review RVAPPSIDENT4 finding 2):
 * offering the kept key again installs only when the server already holds that
 * same key, after an owner rotation it is refused with agentHasKey, and on a
 * plain code with notNamedByCode.
 */
const SERVER_REFUSALS = {
  agentHasKey: "This agent already has a signing key. Ask the owner to change this agent's key in HOAI.",
  notPresented: "This computer did not present this signing key when it paired. Ask the owner to change this agent's key in HOAI.",
  notNamedByCode: 'This pair code was not made for this agent, so it cannot give the agent a signing key. The owner changes the key from HOAI.',
}

/** Any advice to pair again, in any words (the server's own pattern, widened). */
const PAIR_AGAIN = /\bpair (it|again|with|this)\b|\bre-?pair|--assistant-id|pair(ed)? again|offer (that|the|this) key again/i

test('the server installed the new key but this computer could not store it: the key waits here and pairing again puts it in place', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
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
    assert.match(output, /pair again with --assistant-id 5, or ask the owner to change this agent's key in HOAI/)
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
    assert.match(line, /pair again with --assistant-id 5, or/, result.kind)
    assert.match(line, OWNER_REMEDY, result.kind)
  }
  // A server with no install route never took a key: its line is unchanged.
  assert.match(agentIdentityLine({ kind: 'not_offered' }), /does not take an agent key at pairing yet/)
})

test('a refused install with a kept key directs the owner to change the key in HOAI', () => {
  for (const message of Object.values(SERVER_REFUSALS)) {
    const line = agentIdentityLine({ kind: 'refused', message, kept: true })
    assert.doesNotMatch(line, PAIR_AGAIN)
    assert.match(line, OWNER_REMEDY)
  }
})

/**
 * appsidentfix2, the review's low note (bin/bgos-pair.mjs:333 and :340). The
 * kept path read the record once and then proved the folder writable by
 * writing that same record back: a pin another process wrote in between was
 * put back to the older record. The proof now writes a temporary file only,
 * so the record is never rewritten until the server installed the new key.
 */
test('pairing again that keeps the pinned identity never rewrites the record it read', { skip: process.platform === 'win32' }, async () => {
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
 * The review of the merged change (0.92.36). Each case below is one way
 * pairing could lose a key that worked, hold another key than the server, or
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
  assert.equal((await readHostRecord(dir)).identityPublic, server.state.key)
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
  assert.equal((await readHostRecord(dir)).identityPublic, server.state.key)
})

test('a set up that never lets go: pairing changes nothing and says so', async (t) => {
  const { home, dir, identity } = await homeWithIdentity(t)
  await writeFile(`${dir}.setup.lock`, '')
  const server = keyServer(identity.identityPublic)
  const result = await install(home, newIdentity(), server.fetchImpl, { lock: { waitMs: 60 } })
  assert.equal(result.kind, 'busy')
  assert.equal(server.state.calls, 0)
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
  assert.deepEqual(result, { status: 'unavailable', retry: true })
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

test('a new agent whose key this computer cannot store asks the server for nothing', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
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
