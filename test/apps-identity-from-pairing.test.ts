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
import { createHash, createPublicKey, verify } from 'node:crypto'
import { mkdtemp, mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { main, PAIR_EXIT_CODES } from '../bin/bgos-pair.mjs'
import { agentSigningSecret, handleAppsTool } from '../lib/apps-tools.ts'
import { a2aKeyId } from '../lib/vault-host.mjs'

const BACKEND = 'https://rig.test'
const API = `${BACKEND}/api/v1`
const AGENT = 5
const PAIRING = 284
const TOKEN = 'pairing_token_made_up'
const OWNER = 'user_fixture_maya'

/** The rig's backend, the parts pairing and apps_list touch. */
function backend(opts: { takesKeys?: boolean } = {}) {
  const takesKeys = opts.takesKeys ?? true
  const state = {
    exchangeKey: undefined as string | undefined,
    installedKey: null as string | null,
    enrollCalls: 0,
    bodies: [] as string[],
  }
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const method = String(init?.method ?? 'GET')
    const headers = (init?.headers ?? {}) as Record<string, string>
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    if (init?.body) state.bodies.push(String(init.body))
    if (url === `${API}/integrations/pair-exchange`) {
      state.exchangeKey = body?.signing_public_key
      return Response.json({ pairing_token: TOKEN, pairing_id: PAIRING, user_id: OWNER }, { status: 201 })
    }
    if (url === `${API}/integrations/me`) {
      return Response.json({ assistants: [{ assistant_id: AGENT, agent_route: 'claude', name: 'Juno' }] })
    }
    if (method === 'POST' && url === `${API}/integrations/pairings/${PAIRING}/signing-key`) {
      state.enrollCalls++
      if (!takesKeys) return Response.json({ statusCode: 404, message: 'Cannot POST' }, { status: 404 })
      if (headers['X-BGOS-Pairing'] !== TOKEN) return Response.json({ message: 'Forbidden' }, { status: 403 })
      if (body?.assistant_id !== AGENT) return Response.json({ message: 'This pairing does not serve that agent.' }, { status: 403 })
      if (!state.exchangeKey || body?.signing_public_key !== state.exchangeKey) {
        return Response.json({ message: 'This computer did not present this signing key when it paired.' }, { status: 409 })
      }
      state.installedKey = state.exchangeKey
      return Response.json({ installed: true, key_id: a2aKeyId(AGENT, state.installedKey) })
    }
    return Response.json({})
  }
  return { fetchImpl, state }
}

/** The backend's BGOS-A2A check (assistant-request-signing.ts), against the installed key only. */
function signatureVerifies(state: { installedKey: string | null }, req: { url: string, method: string, headers: Record<string, string>, body?: string }) {
  if (!state.installedKey) return false
  const h = req.headers
  if (h['x-bgos-a2a-key-id'] !== a2aKeyId(AGENT, state.installedKey)) return false
  const canonical = [
    'BGOS-A2A-V1',
    req.method,
    new URL(req.url).pathname,
    String(AGENT),
    String(AGENT),
    '',
    createHash('sha256').update(req.body ?? '').digest('hex'),
    '',
    h['x-bgos-a2a-timestamp'],
    h['x-bgos-a2a-nonce'],
  ].join('\n')
  const key = createPublicKey({ key: Buffer.from(state.installedKey, 'base64url'), format: 'der', type: 'spki' })
  return verify(null, Buffer.from(canonical), key, Buffer.from(String(h['x-bgos-a2a-signature']).replace(/^v1=/, ''), 'base64url'))
}

async function pairFresh(fetchImpl: typeof fetch) {
  const home = await mkdtemp(join(tmpdir(), 'appsident1-'))
  const folder = join(home, 'agents', 'juno')
  await mkdir(folder, { recursive: true })
  const output: string[] = []
  const originalLog = console.log
  const originalError = console.error
  console.log = (...values: unknown[]) => output.push(values.join(' '))
  console.error = (...values: unknown[]) => output.push(values.join(' '))
  try {
    // The app's fresh "Add an agent" code: no target and no pin.
    const code = await main(['BGOS-6MPJ-8S', '--backend', BACKEND, '--no-plugin-update'], {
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
    assert.match(output, /connected apps/i)
    const { result } = await appsList(home, server.state)
    assert.equal(result.isError, true)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
