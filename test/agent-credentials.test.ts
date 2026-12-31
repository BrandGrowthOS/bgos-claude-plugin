/**
 * agent-credentials tests: resolve the plugin's auth mode (pairing token vs the
 * legacy raw account API key) and produce the right HTTP header + WebSocket
 * handshake for each. Precedence: BGOS_PAIRING_TOKEN env, then an
 * identity-compatible pairing credentials file, then the legacy BGOS_API_KEY
 * env. The legacy path must stay byte identical so existing agents keep
 * working.
 *
 * Run: npm test (node --test) or bun test
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Server as SocketServer } from 'socket.io'
import { io as socketIoClient } from 'socket.io-client'

import {
  resolveAuth,
  resolveCredentialsPath,
  resolveCredentialsSelection,
  FOLDER_PIN_FILE,
  describeEnvOnlyIdentityRisk,
  formatCredentialsRefusal,
  formatAuthResolution,
  formatPairingRejection,
  loadCredentialsFile,
  authHeaders,
  wsAuthOptions,
  formatHandshakeAgent,
  missingCredsMessage,
} from '../lib/agent-credentials.ts'
import {
  resolveReadCredentialsPath,
  writeCredentialsFile,
  buildCredentials,
} from '../bin/bgos-pair.mjs'

const serverSource = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')

test('legacy api-key env resolves to apikey mode (Echo path, unchanged)', () => {
  const auth = resolveAuth({
    env: {
      BGOS_BACKEND_URL: 'https://api.brandgrowthos.ai/api/v1',
      BGOS_API_KEY: 'raw_key',
      BGOS_USER_ID: 'user_abc',
      BGOS_ASSISTANT_ID: '1234',
    },
    creds: null,
  })
  assert.equal(auth.mode, 'apikey')
  assert.equal(auth.apiKey, 'raw_key')
  assert.equal(auth.pairingToken, '')
  assert.equal(auth.backendUrl, 'https://api.brandgrowthos.ai/api/v1')
  assert.equal(auth.userId, 'user_abc')
  assert.equal(auth.assistantId, '1234')
  assert.equal(auth.complete, true)
  assert.deepEqual(authHeaders(auth), { 'X-API-Key': 'raw_key' })
  assert.deepEqual(wsAuthOptions(auth), { auth: { apiKey: 'raw_key', assistantId: '1234' } })
  assert.deepEqual(wsAuthOptions(auth, ['heard_reactions']), {
    auth: { apiKey: 'raw_key', assistantId: '1234', capabilities: ['heard_reactions'] },
  })
})

test('credentials file resolves to pairing mode with X-BGOS-Pairing + query token', () => {
  const auth = resolveAuth({
    env: {},
    creds: {
      backendUrl: 'https://api.brandgrowthos.ai/api/v1',
      pairingToken: 'pair_secret',
      pairingId: 42,
      userId: 'user_abc',
      assistantId: 1234,
      pairedAt: '2026-07-11T00:00:00.000Z',
    },
  })
  assert.equal(auth.mode, 'pairing')
  assert.equal(auth.pairingToken, 'pair_secret')
  assert.equal(auth.apiKey, '')
  assert.equal(auth.assistantId, '1234', 'numeric assistant id becomes a string')
  assert.equal(auth.complete, true)
  assert.deepEqual(authHeaders(auth), { 'X-BGOS-Pairing': 'pair_secret' })
  assert.deepEqual(wsAuthOptions(auth), { query: { pairingToken: 'pair_secret' }, auth: { servesAgent: 1234 } })
})

test('BGOS_PAIRING_TOKEN env takes precedence over the credentials file', () => {
  const auth = resolveAuth({
    env: {
      BGOS_PAIRING_TOKEN: 'env_token',
      BGOS_BACKEND_URL: 'https://api.brandgrowthos.ai/api/v1',
      BGOS_USER_ID: 'user_env',
      BGOS_ASSISTANT_ID: '99',
    },
    creds: { pairingToken: 'file_token', userId: 'user_file', assistantId: 1, backendUrl: 'x' },
  })
  assert.equal(auth.mode, 'pairing')
  assert.equal(auth.pairingToken, 'env_token')
  assert.equal(auth.userId, 'user_env')
  assert.equal(auth.assistantId, '99')
})

test('mismatched pairing file cannot override an explicitly configured assistant', () => {
  const auth = resolveAuth({
    env: {
      BGOS_BACKEND_URL: 'https://env.example/api/v1',
      BGOS_API_KEY: 'env_key',
      BGOS_USER_ID: 'user_env',
      BGOS_ASSISTANT_ID: '888',
    },
    creds: {
      backendUrl: 'https://file.example/api/v1',
      pairingToken: 'pair_secret',
      userId: 'user_file',
      assistantId: 972,
    },
  })

  assert.equal(auth.mode, 'apikey')
  assert.equal(auth.source, 'apikey-env')
  assert.equal(auth.backendUrl, 'https://env.example/api/v1')
  assert.equal(auth.userId, 'user_env')
  assert.equal(auth.assistantId, '888')
  assert.equal(auth.apiKey, 'env_key')
  assert.equal(auth.pairingToken, '')
  assert.equal(auth.complete, true)
  assert.deepEqual(authHeaders(auth), { 'X-API-Key': 'env_key' })
  assert.deepEqual(wsAuthOptions(auth), {
    auth: { apiKey: 'env_key', assistantId: '888' },
  })
})

test('mismatched pairing file fails closed when no env api key is available', () => {
  const auth = resolveAuth({
    env: {
      BGOS_BACKEND_URL: 'https://env.example/api/v1',
      BGOS_USER_ID: 'user_env',
      BGOS_ASSISTANT_ID: '888',
    },
    creds: {
      backendUrl: 'https://file.example/api/v1',
      pairingToken: 'pair_secret',
      userId: 'user_file',
      assistantId: 972,
    },
  })

  assert.equal(auth.mode, 'apikey')
  assert.equal(auth.source, 'none')
  assert.equal(auth.assistantId, '888')
  assert.equal(auth.pairingToken, '')
  assert.equal(auth.apiKey, '')
  assert.equal(auth.complete, false)
  assert.deepEqual(auth.missing, ['apiKey'])
})

test('matching configured and file assistant ids keep pairing file auth', () => {
  const auth = resolveAuth({
    env: {
      BGOS_BACKEND_URL: 'https://env.example/api/v1',
      BGOS_API_KEY: 'env_key',
      BGOS_USER_ID: 'user_env',
      BGOS_ASSISTANT_ID: '888',
    },
    creds: {
      backendUrl: 'https://file.example/api/v1',
      pairingToken: 'pair_secret',
      userId: 'user_file',
      assistantId: 888,
    },
  })

  assert.equal(auth.mode, 'pairing')
  assert.equal(auth.source, 'pairing-file')
  assert.equal(auth.backendUrl, 'https://file.example/api/v1')
  assert.equal(auth.userId, 'user_file')
  assert.equal(auth.assistantId, '888')
  assert.equal(auth.pairingToken, 'pair_secret')
  assert.equal(auth.apiKey, '')
  assert.equal(auth.complete, true)
  assert.deepEqual(authHeaders(auth), { 'X-BGOS-Pairing': 'pair_secret' })
  assert.deepEqual(wsAuthOptions(auth), { query: { pairingToken: 'pair_secret' }, auth: { servesAgent: 888 } })
})

test('unsubstituted assistant config placeholder keeps pairing file auth', () => {
  const auth = resolveAuth({
    env: {
      BGOS_BACKEND_URL: '${user_config.backend_url}',
      BGOS_API_KEY: '${user_config.api_key}',
      BGOS_USER_ID: '${user_config.user_id}',
      BGOS_ASSISTANT_ID: '${user_config.assistant_id}',
    },
    creds: {
      backendUrl: 'https://file.example/api/v1',
      pairingToken: 'pair_secret',
      userId: 'user_file',
      assistantId: 972,
    },
  })

  assert.equal(auth.mode, 'pairing')
  assert.equal(auth.source, 'pairing-file')
  assert.equal(auth.assistantId, '972')
  assert.equal(auth.pairingToken, 'pair_secret')
})

test('pairing file keeps precedence when no assistant id is configured', () => {
  const auth = resolveAuth({
    env: {
      BGOS_API_KEY: 'env_key',
      BGOS_BACKEND_URL: 'https://env.example/api/v1',
      BGOS_USER_ID: 'user_env',
    },
    creds: {
      backendUrl: 'https://file.example/api/v1',
      pairingToken: 'pair_secret',
      userId: 'user_file',
      assistantId: 972,
    },
  })

  assert.equal(auth.mode, 'pairing')
  assert.equal(auth.source, 'pairing-file')
  assert.equal(auth.backendUrl, 'https://file.example/api/v1')
  assert.equal(auth.userId, 'user_file')
  assert.equal(auth.assistantId, '972')
  assert.equal(auth.pairingToken, 'pair_secret')
  assert.equal(auth.apiKey, '')
  assert.equal(auth.complete, true)
  assert.deepEqual(authHeaders(auth), { 'X-BGOS-Pairing': 'pair_secret' })
  assert.deepEqual(wsAuthOptions(auth), { query: { pairingToken: 'pair_secret' }, auth: { servesAgent: 972 } })
})

// ── The pairing connection names the agent it serves ─────────────────────────
//
// A paired daemon says which agent it serves in its connection handshake: a
// positive whole number in the handshake auth, beside `capabilities`. It sends
// nothing there when it does not know its agent, and never any other value.

/** A pairing identity as the resolver hands it over, for the agent id given. */
function pairingAuthFor(assistantId: unknown) {
  return {
    ...resolveAuth({
      env: {},
      creds: { backendUrl: 'https://file.example/api/v1', pairingToken: 'pair_secret', userId: 'user_file', assistantId: 1234 },
    }),
    assistantId: assistantId as string,
  }
}

/** The handshake auth exactly as it is sent: JSON, the way the socket encodes it. */
const sent = (options: unknown) => JSON.stringify(options)

test('the pairing connection names its agent as a whole number, beside its capabilities', () => {
  const auth = pairingAuthFor('1234')
  assert.deepEqual(wsAuthOptions(auth), { query: { pairingToken: 'pair_secret' }, auth: { servesAgent: 1234 } })
  assert.deepEqual(wsAuthOptions(auth, ['heard_reactions', 'lane_memory_rpc']), {
    query: { pairingToken: 'pair_secret' },
    auth: { capabilities: ['heard_reactions', 'lane_memory_rpc'], servesAgent: 1234 },
  })
  assert.equal(sent(wsAuthOptions(auth, ['heard_reactions'])), '{"query":{"pairingToken":"pair_secret"},"auth":{"capabilities":["heard_reactions"],"servesAgent":1234}}')
  // The largest id a number holds exactly still goes out whole.
  assert.deepEqual(wsAuthOptions(pairingAuthFor('9007199254740991')).auth, { servesAgent: 9007199254740991 })
  assert.deepEqual(wsAuthOptions(pairingAuthFor('1')).auth, { servesAgent: 1 })
})

test('a pairing connection that does not know its agent names none: the handshake is what it was', () => {
  for (const unknown of ['', undefined, null]) {
    const auth = pairingAuthFor(unknown)
    assert.equal(sent(wsAuthOptions(auth)), '{"query":{"pairingToken":"pair_secret"}}', `agent ${String(unknown)}`)
    assert.equal(
      sent(wsAuthOptions(auth, ['heard_reactions', 'lane_memory_rpc'])),
      '{"query":{"pairingToken":"pair_secret"},"auth":{"capabilities":["heard_reactions","lane_memory_rpc"]}}',
      `agent ${String(unknown)}`,
    )
  }
  // The resolver's own "not known yet": a pairing token with no agent beside it.
  const unbound = resolveAuth({ env: { BGOS_PAIRING_TOKEN: 'pair_secret', BGOS_BACKEND_URL: 'https://env.example/api/v1', BGOS_USER_ID: 'user_env' }, creds: null })
  assert.equal(unbound.mode, 'pairing')
  assert.equal(sent(wsAuthOptions(unbound)), '{"query":{"pairingToken":"pair_secret"}}')
})

test('a value that is not a positive whole number is never sent as the agent', () => {
  const strays = [
    'abc', '0', '-7', '+7', '1.5', '7.0', '1e3', '0x10', '007', ' 12', '12 ', '1 2', '12abc', '1,234', '１２',
    '9007199254740992', '9007199254740993', '9999999999999999', '12345678901234567',
    'NaN', 'Infinity', 'true', 'null', 'undefined', '[object Object]', '${user_config.assistant_id}',
    0, -7, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, true, false, {}, [], [12, 13],
  ]
  for (const stray of strays) {
    const auth = pairingAuthFor(stray)
    const label = `agent ${JSON.stringify(stray) ?? String(stray)}`
    assert.equal(sent(wsAuthOptions(auth)), '{"query":{"pairingToken":"pair_secret"}}', label)
    const withCapabilities = wsAuthOptions(auth, ['heard_reactions'])
    assert.deepEqual(withCapabilities, { query: { pairingToken: 'pair_secret' }, auth: { capabilities: ['heard_reactions'] } }, label)
    assert.ok(!('servesAgent' in (withCapabilities.auth ?? {})), `${label}: not even an empty field`)
  }
  // Read from the environment as a real start does: an unfilled setting is not an agent.
  const placeholder = resolveAuth({
    env: { BGOS_PAIRING_TOKEN: 'pair_secret', BGOS_BACKEND_URL: 'https://env.example/api/v1', BGOS_USER_ID: 'user_env', BGOS_ASSISTANT_ID: '${user_config.assistant_id}' },
    creds: null,
  })
  assert.equal(placeholder.mode, 'pairing')
  assert.equal(sent(wsAuthOptions(placeholder)), '{"query":{"pairingToken":"pair_secret"}}')
})

test('whatever goes out as the agent is a positive whole number that reads back as the id the daemon holds', () => {
  const held = ['1', '7', '42', '1234', '999999', '4294967296', '9007199254740991', '0', '-1', '1.0', '08', 'x', '', ' 5']
  let named = 0
  for (const id of held) {
    const auth = wsAuthOptions(pairingAuthFor(id)).auth as { servesAgent?: unknown } | undefined
    if (!auth || !('servesAgent' in auth)) continue
    named++
    assert.equal(typeof auth.servesAgent, 'number', id)
    assert.ok(Number.isSafeInteger(auth.servesAgent) && (auth.servesAgent as number) > 0, id)
    assert.equal(String(auth.servesAgent), id, 'the same agent, digit for digit')
  }
  assert.equal(named, 7, 'the seven plain ids are named, the other seven are not')
})

test('an agent id held as a number is named the same as its text', () => {
  assert.deepEqual(wsAuthOptions(pairingAuthFor(1234)), { query: { pairingToken: 'pair_secret' }, auth: { servesAgent: 1234 } })
  assert.deepEqual(wsAuthOptions(pairingAuthFor(1), ['heard_reactions']).auth, { capabilities: ['heard_reactions'], servesAgent: 1 })
  assert.deepEqual(wsAuthOptions(pairingAuthFor(Number.MAX_SAFE_INTEGER)).auth, { servesAgent: 9007199254740991 })
  assert.equal(formatHandshakeAgent(pairingAuthFor(1234)), 'WS handshake names agent 1234')
})

// One line at connect says whether the handshake named an agent: its id, or
// that none was named. A start whose agent setting is padded or unfilled
// connects without a name, and this line is where that shows.

test('the connect line names the agent the handshake carries, the id only', () => {
  for (const id of ['1', '42', '1234', '9007199254740991']) {
    const auth = pairingAuthFor(id)
    assert.equal(formatHandshakeAgent(auth), `WS handshake names agent ${id}`)
    assert.equal(String((wsAuthOptions(auth).auth as { servesAgent?: number }).servesAgent), id, 'the line and the handshake agree')
  }
  const line = formatHandshakeAgent(pairingAuthFor('1234')) ?? ''
  assert.ok(!line.includes('pair_secret') && !line.includes('user_file'), 'no token and no user in the line')
})

test('the connect line says "no agent named" when the handshake carries none, and never repeats the stray value', () => {
  for (const held of ['', undefined, null, ' 12 ', '12 ', '007', '0', '-7', '1.5', 'abc', '${user_config.assistant_id}', 0, 1.5, {}]) {
    const auth = pairingAuthFor(held)
    assert.equal(formatHandshakeAgent(auth), 'WS handshake: no agent named', `agent ${JSON.stringify(held) ?? String(held)}`)
    assert.ok(!('auth' in wsAuthOptions(auth)), 'and the handshake carries none')
  }
  // The environment pairing route, read as a real start reads it.
  const fromEnv = (assistantId: string | undefined) => resolveAuth({
    env: { BGOS_PAIRING_TOKEN: 'pair_secret', BGOS_BACKEND_URL: 'https://env.example/api/v1', BGOS_USER_ID: 'user_env', BGOS_ASSISTANT_ID: assistantId },
    creds: null,
  })
  assert.equal(formatHandshakeAgent(fromEnv(' 12 ')), 'WS handshake: no agent named', 'a padded setting')
  assert.equal(formatHandshakeAgent(fromEnv('${user_config.assistant_id}')), 'WS handshake: no agent named', 'an unfilled setting')
  assert.equal(formatHandshakeAgent(fromEnv(undefined)), 'WS handshake: no agent named', 'no setting')
  assert.equal(formatHandshakeAgent(fromEnv('12')), 'WS handshake names agent 12')
})

test('the API key connection gets no such line: its handshake never carries the field', () => {
  const apikey = resolveAuth({
    env: { BGOS_BACKEND_URL: 'https://api.brandgrowthos.ai/api/v1', BGOS_API_KEY: 'raw_key', BGOS_USER_ID: 'user_abc', BGOS_ASSISTANT_ID: '1234' },
    creds: null,
  })
  assert.equal(apikey.mode, 'apikey')
  assert.equal(formatHandshakeAgent(apikey), null)
})

test('server.ts: the handshake is built from the daemon\'s own identity, and every connect logs that line right after it logs the connection', () => {
  // The handshake and the line read the same identity, so the id the line reports is the id that went out.
  assert.match(serverSource, /\.\.\.wsAuthOptions\(AUTH, \[HEARD_REACTIONS_CAPABILITY, \.\.\.\(laneSupport\(\)\.ok \? \[LANE_MEMORY_RPC_TOKEN\] : \[\]\)\]\),/)
  assert.match(serverSource, /^  formatHandshakeAgent,$/m, 'imported from the credentials module')
  const at = serverSource.indexOf("realtimeSocket.on('connect', () => {")
  assert.ok(at > serverSource.indexOf('function connectWebsocket(): void {'), 'inside connectWebsocket')
  const handler = serverSource.slice(at, at + 400).replace(/\r\n/g, '\n')
  assert.match(handler, /log\(`WS connected \(id=\$\{realtimeSocket\?\.id\}\), polling will throttle`\)\n    const handshakeAgent = formatHandshakeAgent\(AUTH\)\n    if \(handshakeAgent\) log\(handshakeAgent\)\n/)
})

test('the API key connection is unchanged: it never carries the new field', () => {
  const apikey = resolveAuth({
    env: { BGOS_BACKEND_URL: 'https://api.brandgrowthos.ai/api/v1', BGOS_API_KEY: 'raw_key', BGOS_USER_ID: 'user_abc', BGOS_ASSISTANT_ID: '1234' },
    creds: null,
  })
  assert.equal(apikey.mode, 'apikey')
  assert.equal(sent(wsAuthOptions(apikey)), '{"auth":{"apiKey":"raw_key","assistantId":"1234"}}')
  assert.equal(
    sent(wsAuthOptions(apikey, ['heard_reactions', 'lane_memory_rpc'])),
    '{"auth":{"apiKey":"raw_key","assistantId":"1234","capabilities":["heard_reactions"]}}',
  )
  assert.equal(sent(wsAuthOptions(apikey, ['lane_memory_rpc'])), '{"auth":{"apiKey":"raw_key","assistantId":"1234"}}')
})

test('the capabilities a pairing connection declares are unchanged by the agent name', () => {
  const lists = [['heard_reactions'], ['heard_reactions', 'lane_memory_rpc'], ['lane_memory_rpc', 'heard_reactions']]
  for (const list of lists) {
    const named = wsAuthOptions(pairingAuthFor('1234'), list).auth as { capabilities?: string[] }
    const unnamed = wsAuthOptions(pairingAuthFor(''), list).auth as { capabilities?: string[] }
    assert.deepEqual(named.capabilities, list)
    assert.deepEqual(unnamed.capabilities, list)
    assert.notEqual(named.capabilities, list, 'a copy, never the caller\'s own list')
    assert.equal(Object.keys(named)[0], 'capabilities', 'capabilities stays first, the name follows it')
  }
})

test('on a real connection the server end receives the agent as a number, with the token and capabilities where they were', { timeout: 30_000 }, async () => {
  const http = createServer()
  const io = new SocketServer(http)
  await new Promise<void>((ok) => http.listen(0, '127.0.0.1', ok))
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`
  const arrivals: Array<{ auth: Record<string, unknown>; token: unknown }> = []
  io.on('connection', (socket) => {
    arrivals.push({ auth: { ...socket.handshake.auth }, token: socket.handshake.query.pairingToken })
  })
  const connect = async (options: ReturnType<typeof wsAuthOptions>) => {
    const before = arrivals.length
    const client = socketIoClient(url, { transports: ['websocket'], reconnection: false, ...options })
    try {
      await new Promise<void>((ok, fail) => {
        client.once('connect', () => ok())
        client.once('connect_error', fail)
      })
      assert.equal(arrivals.length, before + 1)
      return arrivals[before]
    } finally {
      client.close()
    }
  }
  try {
    assert.deepEqual(await connect(wsAuthOptions(pairingAuthFor('1234'), ['heard_reactions'])), {
      auth: { capabilities: ['heard_reactions'], servesAgent: 1234 },
      token: 'pair_secret',
    })
    assert.deepEqual(await connect(wsAuthOptions(pairingAuthFor('1234'))), { auth: { servesAgent: 1234 }, token: 'pair_secret' })
    assert.deepEqual(await connect(wsAuthOptions(pairingAuthFor(''), ['heard_reactions'])), {
      auth: { capabilities: ['heard_reactions'] },
      token: 'pair_secret',
    })
    assert.deepEqual(await connect(wsAuthOptions(pairingAuthFor('12abc'))), { auth: {}, token: 'pair_secret' })
  } finally {
    await io.close()
  }
})

test('missing everything is incomplete and names the missing fields', () => {
  const auth = resolveAuth({ env: {}, creds: null })
  assert.equal(auth.complete, false)
  assert.ok(auth.missing.length > 0)
  assert.match(missingCredsMessage(auth), /pair/i)
})

test('pairing file lacking an assistant id is incomplete (binding not finished)', () => {
  const auth = resolveAuth({
    env: {},
    creds: { pairingToken: 'pair_secret', userId: 'user_abc', assistantId: null, backendUrl: 'https://api.brandgrowthos.ai/api/v1' },
  })
  assert.equal(auth.mode, 'pairing')
  assert.equal(auth.complete, false)
  assert.ok(auth.missing.includes('assistantId'))
})

test('BGOS_CREDENTIALS_PATH overrides the default pairing credentials path', () => {
  assert.equal(
    resolveCredentialsPath({
      env: { BGOS_CREDENTIALS_PATH: '/agents/888/credentials.json' },
      defaultPath: '/home/user/.bgos-agent/credentials.json',
    }),
    '/agents/888/credentials.json',
  )
})

test('credentials path keeps the existing default when no override is set', () => {
  assert.equal(
    resolveCredentialsPath({
      env: {},
      defaultPath: '/home/user/.bgos-agent/credentials.json',
      exists: () => true,
    }),
    '/home/user/.bgos-agent/credentials.json',
  )
})

// ── Defect 2 (read side): per-assistant file, strict total precedence ───────

test('per-assistant credentials file is preferred when it exists for the configured id', () => {
  // Built the way server.ts builds the default (joinPath(homedir(), ...)), so the fixture
  // and the per-assistant path the lib joins share one separator on every host.
  const defaultPath = join('/home/user', '.bgos-agent', 'credentials.json')
  const perAssistant = join('/home/user', '.bgos-agent', 'credentials-871.json')
  assert.equal(
    resolveCredentialsPath({
      env: { BGOS_ASSISTANT_ID: '871' },
      defaultPath,
      exists: (p) => p === perAssistant,
    }),
    perAssistant,
  )
})

test('legacy single credentials file still resolves when no per-assistant file exists (fleet backward compat)', () => {
  // Mirrors server-a TODAY: agent 872 authenticates off the legacy
  // ~/.bgos-agent/credentials.json with no BGOS_CREDENTIALS_PATH and no
  // per-assistant file; this machine's assistant 900 is the identical shape.
  // If this fallback regresses, those agents silently drop to api-key.
  // The legacy file is 872's own pairing: that is what makes it this agent's to read (helperwedge
  // finding 4; another agent's legacy file is never read for 872).
  const path = resolveCredentialsPath({
    env: { BGOS_ASSISTANT_ID: '872' },
    defaultPath: '/home/user/.bgos-agent/credentials.json',
    exists: (p: string) => p === '/home/user/.bgos-agent/credentials.json',
    readText: (p: string) => (p === '/home/user/.bgos-agent/credentials.json' ? JSON.stringify({ assistantId: 872, pairingToken: 'pair_secret' }) : null),
  })
  assert.equal(path, '/home/user/.bgos-agent/credentials.json')
  const auth = resolveAuth({
    env: { BGOS_ASSISTANT_ID: '872' },
    creds: {
      backendUrl: 'https://api.brandgrowthos.ai/api/v1',
      pairingToken: 'pair_secret',
      pairingId: 42,
      userId: 'user_abc',
      assistantId: 872,
      pairedAt: '2026-07-11T00:00:00.000Z',
    },
  })
  assert.equal(auth.mode, 'pairing')
  assert.equal(auth.source, 'pairing-file')
  assert.equal(auth.assistantId, '872')
  assert.equal(auth.complete, true)
})

test('legacy file with no configured assistant id keeps resolving (single-agent hosts)', () => {
  assert.equal(
    resolveCredentialsPath({
      env: {},
      defaultPath: '/home/user/.bgos-agent/credentials.json',
      exists: () => true,
    }),
    '/home/user/.bgos-agent/credentials.json',
  )
})

test('BGOS_CREDENTIALS_PATH wins outright over an existing per-assistant file', () => {
  assert.equal(
    resolveCredentialsPath({
      env: { BGOS_CREDENTIALS_PATH: '/agents/871/credentials.json', BGOS_ASSISTANT_ID: '871' },
      defaultPath: '/home/user/.bgos-agent/credentials.json',
      exists: () => true,
    }),
    '/agents/871/credentials.json',
  )
})

test('unsubstituted assistant id placeholder never selects a per-assistant path', () => {
  assert.equal(
    resolveCredentialsPath({
      env: { BGOS_ASSISTANT_ID: '${user_config.assistant_id}' },
      defaultPath: '/home/user/.bgos-agent/credentials.json',
      exists: () => true,
    }),
    '/home/user/.bgos-agent/credentials.json',
  )
})

test('read order in lib and the bgos-pair mirror never drift apart', () => {
  const home = '/home/user'
  // Exactly what server.ts passes (joinPath(homedir(), '.bgos-agent', 'credentials.json')),
  // which is also what the mirror joins from home: one spelling on every host.
  const defaultPath = join(home, '.bgos-agent', 'credentials.json')
  const cases = [
    { env: { BGOS_CREDENTIALS_PATH: '/x/c.json', BGOS_ASSISTANT_ID: '871' }, exists: () => true },
    { env: { BGOS_ASSISTANT_ID: '871' }, exists: (p: string) => p.endsWith('credentials-871.json') },
    { env: { BGOS_ASSISTANT_ID: '871' }, exists: () => false },
    { env: {}, exists: () => true },
    { env: { BGOS_ASSISTANT_ID: '${user_config.assistant_id}' }, exists: () => true },
    // Whitespace padding must not make the write path and the read path diverge.
    { env: { BGOS_CREDENTIALS_PATH: '  /x/c.json  ', BGOS_ASSISTANT_ID: '871' }, exists: () => true },
    { env: { BGOS_CREDENTIALS_PATH: '   ' }, exists: () => true },
    { env: { BGOS_ASSISTANT_ID: ' 871 ' }, exists: (p: string) => p.endsWith('credentials-871.json') },
  ]
  for (const c of cases) {
    assert.equal(
      resolveCredentialsPath({ env: c.env, defaultPath, exists: c.exists }),
      resolveReadCredentialsPath({ env: c.env, home, exists: c.exists }),
      `mirror drift for env ${JSON.stringify(c.env)}`,
    )
  }
})

test('when both the per-assistant and legacy files exist, exactly one (per-assistant) is used', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bgos-creds-both-'))
  try {
    const legacyPath = join(dir, '.bgos-agent', 'credentials.json')
    const perAssistantPath = join(dir, '.bgos-agent', 'credentials-871.json')
    await writeCredentialsFile(
      legacyPath,
      buildCredentials({
        backendUrl: 'https://api.brandgrowthos.ai/api/v1',
        pairingToken: 'legacy_token_stale',
        pairingId: 1,
        userId: 'user_abc',
        assistantId: 871,
        nowIso: '2026-07-01T00:00:00.000Z',
      }),
    )
    await writeCredentialsFile(
      perAssistantPath,
      buildCredentials({
        backendUrl: 'https://api.brandgrowthos.ai/api/v1',
        pairingToken: 'per_assistant_token_fresh',
        pairingId: 2,
        userId: 'user_abc',
        assistantId: 871,
        nowIso: '2026-08-04T00:00:00.000Z',
      }),
    )
    const env = { BGOS_ASSISTANT_ID: '871' }
    const resolvedPath = resolveCredentialsPath({ env, defaultPath: legacyPath })
    assert.equal(resolvedPath, perAssistantPath)
    const auth = resolveAuth({ env, creds: loadCredentialsFile(resolvedPath) })
    assert.equal(auth.mode, 'pairing')
    assert.equal(auth.pairingToken, 'per_assistant_token_fresh')
    // The startup log names WHICH file resolved, so ambiguity is visible.
    assert.equal(
      formatAuthResolution(auth, resolvedPath),
      `Credential source: pairing-file at ${perAssistantPath}; assistantId: 871`,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ── Defect 3: a rejected pairing file must be loud, not silent ──────────────

test('a mismatch-rejected pairing file surfaces rejection info with both ids', () => {
  const auth = resolveAuth({
    env: {
      BGOS_BACKEND_URL: 'https://env.example/api/v1',
      BGOS_API_KEY: 'env_key',
      BGOS_USER_ID: 'user_env',
      BGOS_ASSISTANT_ID: '871',
    },
    creds: {
      backendUrl: 'https://file.example/api/v1',
      pairingToken: 'pair_secret',
      userId: 'user_file',
      assistantId: 872,
    },
  })
  assert.equal(auth.source, 'apikey-env')
  assert.deepEqual(auth.pairingFileRejection, {
    fileAssistantId: '872',
    configuredAssistantId: '871',
  })
  const warn = formatPairingRejection(auth, '/home/user/.bgos-agent/credentials.json')
  assert.ok(warn, 'rejection warn must be non-null')
  assert.match(String(warn), /\/home\/user\/\.bgos-agent\/credentials\.json/)
  assert.match(String(warn), /IGNORED/)
  assert.match(String(warn), /872/)
  assert.match(String(warn), /871/)
  assert.match(String(warn), /falling back to api key/)
})

test('a mismatch-rejected pairing file with no api key says there is no fallback', () => {
  const auth = resolveAuth({
    env: { BGOS_ASSISTANT_ID: '871', BGOS_BACKEND_URL: 'https://env.example/api/v1' },
    creds: { pairingToken: 'pair_secret', userId: 'user_file', assistantId: 872, backendUrl: 'x' },
  })
  assert.equal(auth.source, 'none')
  assert.ok(auth.pairingFileRejection)
  const warn = String(formatPairingRejection(auth, '/p/credentials.json'))
  assert.match(warn, /no fallback api key/i)
})

test('no rejection info when the file matches, is absent, or env pairing wins', () => {
  const matching = resolveAuth({
    env: { BGOS_ASSISTANT_ID: '871' },
    creds: { pairingToken: 't', userId: 'u', assistantId: 871, backendUrl: 'b' },
  })
  assert.equal(matching.pairingFileRejection, null)
  assert.equal(formatPairingRejection(matching, '/p'), null)

  const absent = resolveAuth({ env: { BGOS_API_KEY: 'k' }, creds: null })
  assert.equal(absent.pairingFileRejection, null)

  const envWins = resolveAuth({
    env: { BGOS_PAIRING_TOKEN: 'env_tok', BGOS_ASSISTANT_ID: '871' },
    creds: { pairingToken: 't', userId: 'u', assistantId: 872, backendUrl: 'b' },
  })
  assert.equal(envWins.pairingFileRejection, null)
})

test('server startup threads the pairing rejection warn into the log', () => {
  assert.equal(/formatPairingRejection\(AUTH, CREDENTIALS_PATH\)/.test(serverSource), true)
  // Reaches both the incomplete-creds stderr path and the normal startup log.
  assert.equal(
    serverSource.includes(
      'process.stderr.write(`[bgos] WARN ${PAIRING_REJECTION_WARN}\\n`)',
    ),
    true,
    'failed-startup stderr path must carry the warn',
  )
  assert.equal(
    serverSource.includes('if (PAIRING_REJECTION_WARN) log(`WARN ${PAIRING_REJECTION_WARN}`)'),
    true,
    'normal startup log must carry the warn',
  )
})

test('server loads credentials from the folder-scoped selection and refuses the ambiguous case', () => {
  // The default path literal stays pinned (0.33.0 extracted it to a named
  // const so the auth divergence recheck re-resolves the SAME default).
  assert.equal(
    /const DEFAULT_CREDENTIALS_FILE = joinPath\(homedir\(\), '\.bgos-agent', 'credentials\.json'\)/.test(
      serverSource,
    ),
    true,
  )
  // Phase two: boot resolves via the folder-scoped selection (with cwd), so a
  // <cwd>/.bgos-agent-id pin or a sole file self-resolves with no env var.
  assert.equal(
    /const CREDENTIALS_SELECTION = MARKETPLACE_ATTACH\?\.selection \?\? resolveCredentialsSelection\(\{\s*env: process\.env,\s*defaultPath: DEFAULT_CREDENTIALS_FILE,\s*cwd: LAUNCH_CWD,\s*\}\)/.test(
      serverSource,
    ),
    true,
  )
  // The ambiguous many-agent-no-pin case REFUSES loudly and exits, never
  // silently falling back to the shared legacy file.
  assert.equal(
    /if \(CREDENTIALS_SELECTION\.kind === 'refuse'\) \{[\s\S]*?formatCredentialsRefusal\(CREDENTIALS_SELECTION\)[\s\S]*?process\.exit\(1\)/.test(
      serverSource,
    ),
    true,
  )
  assert.equal(/const CREDENTIALS_PATH = CREDENTIALS_SELECTION\.path/.test(serverSource), true)
  // The credentials file is loaded ONCE from the selected path and that single
  // object feeds both auth and the home-folder binding. What matters here is
  // not the shape of the call but that neither consumer can end up reading a
  // DIFFERENT file than the selection chose, which is the whole point of the
  // selection. Two separate loads would be two chances to diverge.
  assert.equal(
    /const CREDENTIALS_FILE = MARKETPLACE_ATTACH && 'credentials' in MARKETPLACE_ATTACH\s*\? MARKETPLACE_ATTACH\.credentials \?\? null\s*: loadCredentialsFile\(CREDENTIALS_PATH\)/.test(serverSource),
    true,
  )
  assert.equal(/creds: CREDENTIALS_FILE/.test(serverSource), true)
  assert.equal(
    /recordedHomeDir: CREDENTIALS_FILE\?\.homeDir/.test(serverSource),
    true,
    'the home binding must read the home from the same file auth was resolved from',
  )
  // The binding refuses and EXITS once the notice has been served; a warn-only
  // version would leave the stray speaking, which is the behaviour it exists
  // to stop. Scoped to the branch itself (test/home-refused-server.test.ts has
  // the notice): an exit found anywhere later in the file would prove nothing.
  const refuseBranch = /if \(HOME_BINDING\.action === 'refuse' && !MARKETPLACE_ATTACH\) \{[\s\S]*?\n\}/.exec(serverSource)
  assert.ok(refuseBranch, 'the refusal branch exists')
  assert.match(refuseBranch![0], /formatHomeBindingRefusal\(HOME_BINDING\)/)
  assert.match(refuseBranch![0], /\n\s*process\.exit\(served \? 0 : 1\)\n\}$/)
})

// The auth recheck exists to notice when the credentials on disk stop matching
// the identity we booted as. It resolved WITHOUT cwd, so it could not see a
// <cwd>/.bgos-agent-id folder pin; on a host with several paired agents the
// resolver's refuse case maps to the shared legacy file, and the recheck then
// compared our booted identity against a DIFFERENT agent's credentials. Both
// halves of a comparison have to resolve by the same rules or the comparison
// means nothing. Found 2026-08-26 alongside the six-agent host above.
test('the auth recheck resolves credentials by the SAME rules as boot (cwd included)', () => {
  const recheck = /function runAuthRecheck\(\)[\s\S]*?const currentAuth =/.exec(serverSource)
  assert.ok(recheck, 'runAuthRecheck must still resolve a path before resolving auth')
  assert.match(
    recheck[0],
    /resolveCredentialsPath\(\{[\s\S]*?cwd: LAUNCH_CWD,[\s\S]*?\}\)/,
    'runAuthRecheck must resolve from the SAME directory as boot, or the two disagree',
  )
})

test('auth resolution log identifies the credential source and assistant id', () => {
  const envAuth = resolveAuth({
    env: {
      BGOS_BACKEND_URL: 'https://env.example/api/v1',
      BGOS_API_KEY: 'env_key',
      BGOS_USER_ID: 'user_env',
      BGOS_ASSISTANT_ID: '888',
    },
    creds: {
      backendUrl: 'https://file.example/api/v1',
      pairingToken: 'pair_secret',
      userId: 'user_file',
      assistantId: 972,
    },
  })
  const pairingAuth = resolveAuth({
    env: { BGOS_ASSISTANT_ID: '888' },
    creds: {
      backendUrl: 'https://file.example/api/v1',
      pairingToken: 'pair_secret',
      userId: 'user_file',
      assistantId: 888,
    },
  })

  assert.equal(
    formatAuthResolution(envAuth, '/agents/888/credentials.json'),
    'Credential source: env-apikey; assistantId: 888',
  )
  assert.equal(
    formatAuthResolution(pairingAuth, '/agents/888/credentials.json'),
    'Credential source: pairing-file at /agents/888/credentials.json; assistantId: 888',
  )
})

test('server logs the auth resolution for failed and complete startup', () => {
  assert.equal(
    /if \(!AUTH\.complete\) \{\s*process\.stderr\.write\(`\[bgos\] \$\{formatAuthResolution\(AUTH, CREDENTIALS_PATH\)\}\\n`\)/.test(
      serverSource,
    ),
    true,
  )
  // The startup path must report it too. Asserted as a CALL rather than an
  // exact string: the intent of this test is that neither path silently stops
  // reporting, not that the argument list never grows. It grew on 2026-08-27 to
  // carry the resolution route and the cwd, which is pinned separately below.
  assert.match(
    serverSource,
    /log\(\s*formatAuthResolution\(AUTH, CREDENTIALS_PATH/,
    'the complete-startup path must still log the auth resolution',
  )
})

// ── Phase two: resolveCredentialsSelection (the folder-scoped auto-pin) ──────
//
// server.ts boot consumes this. With NO env pin it (1) reads a <cwd>/.bgos-agent-id
// folder pin, (2) else uses a sole per-assistant file when there is no legacy,
// (3) else REFUSES when several per-assistant files exist with no pin, so a
// multi-agent host never silently collapses to one identity.

// A stub agent dir: exists/listDir/readText driven from an in-memory map.
function stubHost(opts: {
  agentDir: string
  perAssistantIds?: number[]
  hasLegacy?: boolean
  folderPin?: { cwd: string; id: string } | null
}) {
  const files = new Set<string>()
  for (const id of opts.perAssistantIds ?? []) {
    files.add(join(opts.agentDir, `credentials-${id}.json`))
  }
  if (opts.hasLegacy) files.add(join(opts.agentDir, 'credentials.json'))
  const pinPath = opts.folderPin ? join(opts.folderPin.cwd, '.bgos-agent-id') : null
  return {
    exists: (p: string) => files.has(p),
    listDir: (p: string) =>
      p === opts.agentDir
        ? (opts.perAssistantIds ?? []).map((id) => `credentials-${id}.json`).concat(opts.hasLegacy ? ['credentials.json'] : [])
        : [],
    readText: (p: string) => (pinPath && p === pinPath ? opts.folderPin!.id : null),
  }
}

// Joined, as server.ts joins the real default from homedir(): stubHost registers its files
// with join(), and dirname(DEFAULT_PATH) must be AGENT_DIR in the host's own spelling.
const AGENT_DIR = join('/home/user', '.bgos-agent')
const DEFAULT_PATH = join(AGENT_DIR, 'credentials.json')

test('selection: BGOS_CREDENTIALS_PATH override wins as ok/env-path', () => {
  const sel = resolveCredentialsSelection({
    env: { BGOS_CREDENTIALS_PATH: '/x/c.json' },
    defaultPath: DEFAULT_PATH,
  })
  assert.deepEqual(sel, { kind: 'ok', path: '/x/c.json', via: 'env-path' })
})

test('selection: configured BGOS_ASSISTANT_ID with a matching file is ok/env-assistant', () => {
  const host = stubHost({ agentDir: AGENT_DIR, perAssistantIds: [1017, 1019], hasLegacy: true })
  const sel = resolveCredentialsSelection({
    env: { BGOS_ASSISTANT_ID: '1017' },
    defaultPath: DEFAULT_PATH,
    ...host,
  })
  assert.equal(sel.kind, 'ok')
  assert.equal(sel.path, join(AGENT_DIR, 'credentials-1017.json'))
  assert.equal(sel.via, 'env-assistant')
})

test('selection: an env pin suppresses the refusal even on a many-file host', () => {
  const host = stubHost({ agentDir: AGENT_DIR, perAssistantIds: [1013, 1017, 1019], hasLegacy: true })
  const sel = resolveCredentialsSelection({
    env: { BGOS_ASSISTANT_ID: '1017' },
    defaultPath: DEFAULT_PATH,
    ...host,
  })
  assert.equal(sel.kind, 'ok')
})

test('selection: NO env, a folder pin resolves that agents own file (folder-pin)', () => {
  const host = stubHost({
    agentDir: AGENT_DIR,
    perAssistantIds: [1013, 1015, 1017, 1019],
    hasLegacy: true,
    folderPin: { cwd: '/work/agent-1017', id: '1017' },
  })
  const sel = resolveCredentialsSelection({
    env: {},
    defaultPath: DEFAULT_PATH,
    cwd: '/work/agent-1017',
    ...host,
  })
  assert.deepEqual(sel, { kind: 'ok', path: join(AGENT_DIR, 'credentials-1017.json'), via: 'folder-pin' })
})

test('selection: NO env, seven paired agents (Alexs host) REFUSE, listing the ids', () => {
  const ids = [1013, 1015, 1016, 1017, 1018, 1019, 1020]
  const host = stubHost({ agentDir: AGENT_DIR, perAssistantIds: ids, hasLegacy: true })
  const sel = resolveCredentialsSelection({ env: {}, defaultPath: DEFAULT_PATH, cwd: '/work/nowhere', ...host })
  assert.equal(sel.kind, 'refuse')
  assert.deepEqual(sel.candidateIds, ids.map(String))
  assert.equal(sel.agentDir, AGENT_DIR)
})

test('selection: NO env, a folder pin still wins over the many-file refusal', () => {
  const ids = [1013, 1015, 1017]
  const host = stubHost({
    agentDir: AGENT_DIR,
    perAssistantIds: ids,
    hasLegacy: true,
    folderPin: { cwd: '/work/agent-1015', id: '1015' },
  })
  const sel = resolveCredentialsSelection({ env: {}, defaultPath: DEFAULT_PATH, cwd: '/work/agent-1015', ...host })
  assert.equal(sel.kind, 'ok')
  assert.equal(sel.via, 'folder-pin')
  assert.equal(sel.path, join(AGENT_DIR, 'credentials-1015.json'))
})

test('selection: NO env, a folder pin pointing at a missing file is ignored, not obeyed', () => {
  const host = stubHost({
    agentDir: AGENT_DIR,
    perAssistantIds: [1013, 1017],
    hasLegacy: true,
    folderPin: { cwd: '/work/agent-9999', id: '9999' },
  })
  const sel = resolveCredentialsSelection({ env: {}, defaultPath: DEFAULT_PATH, cwd: '/work/agent-9999', ...host })
  // 9999 has no file, so it falls through to the many-file refusal.
  assert.equal(sel.kind, 'refuse')
})

test('selection: NO env, exactly one per-assistant file and no legacy is ok/sole-per-assistant', () => {
  const host = stubHost({ agentDir: AGENT_DIR, perAssistantIds: [1017], hasLegacy: false })
  const sel = resolveCredentialsSelection({ env: {}, defaultPath: DEFAULT_PATH, cwd: '/work/solo', ...host })
  assert.deepEqual(sel, { kind: 'ok', path: join(AGENT_DIR, 'credentials-1017.json'), via: 'sole-per-assistant' })
})

test('selection: fresh single-agent host (one per-assistant + legacy) does NOT regress: ok/legacy, never refuse', () => {
  const host = stubHost({ agentDir: AGENT_DIR, perAssistantIds: [963], hasLegacy: true })
  const sel = resolveCredentialsSelection({ env: {}, defaultPath: DEFAULT_PATH, cwd: '/work/solo', ...host })
  assert.deepEqual(sel, { kind: 'ok', path: DEFAULT_PATH, via: 'legacy' })
})

test('selection: NO env, no files at all falls back to legacy (unchanged)', () => {
  const host = stubHost({ agentDir: AGENT_DIR, perAssistantIds: [], hasLegacy: false })
  const sel = resolveCredentialsSelection({ env: {}, defaultPath: DEFAULT_PATH, cwd: '/work/empty', ...host })
  assert.deepEqual(sel, { kind: 'ok', path: DEFAULT_PATH, via: 'legacy' })
})

test('formatCredentialsRefusal names the count, the ids, and both pin routes', () => {
  const sel = resolveCredentialsSelection({
    env: {},
    defaultPath: DEFAULT_PATH,
    cwd: '/work/nowhere',
    ...stubHost({ agentDir: AGENT_DIR, perAssistantIds: [1013, 1017, 1019], hasLegacy: true }),
  })
  const msg = formatCredentialsRefusal(sel)
  assert.match(msg, /REFUSING to start/)
  assert.match(msg, /1013, 1017, 1019/)
  // Both pin routes, as placeholders.
  assert.match(msg, /\.bgos-agent-id/)
  assert.match(msg, /BGOS_ASSISTANT_ID=<id>/)
  assert.doesNotMatch(msg, /[–—]/) // no en or em dashes
})

// Found in the field 2026-08-26 on a partner's Mac with six paired agents. The
// message used to end 'set BGOS_ASSISTANT_ID=920', which was simply the FIRST
// candidate id. The code cannot know which agent a folder is meant to be, but
// the sentence reads as an instruction, so a user follows it: a one-in-six shot
// at the right identity, and it would then START, silently satisfying the very
// guard that had just correctly refused. Same class as the deaf-session
// accusation in #95: never state an inferred value as a fact.
test('formatCredentialsRefusal recommends NO specific id, it only lists the candidates', () => {
  const sel = resolveCredentialsSelection({
    env: {},
    defaultPath: DEFAULT_PATH,
    cwd: '/work/nowhere',
    ...stubHost({ agentDir: AGENT_DIR, perAssistantIds: [920, 1013, 1015], hasLegacy: true }),
  })
  const msg = formatCredentialsRefusal(sel)
  // The list is genuinely useful and stays.
  assert.match(msg, /920, 1013, 1015/)
  // The pick does not. No candidate may appear as the value of either pin.
  for (const id of [920, 1013, 1015]) {
    assert.doesNotMatch(
      msg,
      new RegExp(`BGOS_ASSISTANT_ID=${id}\\b`),
      `refusal must not recommend id ${id}; it cannot know which one this folder is`,
    )
    assert.doesNotMatch(
      msg,
      new RegExp(`echo ${id} >`),
      `refusal must not recommend id ${id} as the folder pin either`,
    )
  }
})

// The remedy has to be followable by the person actually hitting this, who may
// well not have a pairing code to hand. The pin is just a file, so say so.
test('formatCredentialsRefusal gives a route that needs no pairing code', () => {
  const sel = resolveCredentialsSelection({
    env: {},
    defaultPath: DEFAULT_PATH,
    cwd: '/work/nowhere',
    ...stubHost({ agentDir: AGENT_DIR, perAssistantIds: [920, 1013], hasLegacy: true }),
  })
  assert.match(formatCredentialsRefusal(sel), /echo <id> > \.bgos-agent-id/)
})

test('resolveCredentialsPath keeps its string contract: the refuse case maps to the legacy path', () => {
  const host = stubHost({ agentDir: AGENT_DIR, perAssistantIds: [1013, 1017, 1019], hasLegacy: true })
  const path = resolveCredentialsPath({ env: {}, defaultPath: DEFAULT_PATH, cwd: '/work/nowhere', ...host })
  assert.equal(path, DEFAULT_PATH)
})

// 2026-08-27. A partner's agent would not start under Claude Code while
// `hoai doctor` succeeded, on a Mac with seven paired agents. Doctor spawns
// through the SAME shim, so the difference had to be the environment or the
// working directory Claude Code hands the server. Neither was recoverable from
// anything we log: the boot line named the credentials FILE and the assistant
// id, which are the OUTPUTS, and nothing about the inputs that chose them.
// Hours of inference followed, most of it wrong.
test('the boot line names WHICH RULE resolved the identity, and from where', () => {
  const auth = resolveAuth({
    env: { BGOS_ASSISTANT_ID: '917' },
    creds: {
      backendUrl: 'https://example/api/v1',
      pairingToken: 'pair_secret',
      userId: 'user_file',
      assistantId: 917,
    },
  })

  const line = formatAuthResolution(auth, '/home/a/.bgos-agent/credentials-917.json', {
    via: 'folder-pin',
    cwd: '/home/a/harness',
  })
  assert.match(line, /assistantId: 917/)
  assert.match(line, /via: folder-pin/)
  assert.match(line, /cwd: \/home\/a\/harness/)
})

test('the boot line stays intact when the route and cwd are unknown', () => {
  // The stderr path (server.ts:361) has no selection to hand it, so the extra
  // fields must be optional rather than printing "undefined" at a user.
  const auth = resolveAuth({
    env: { BGOS_ASSISTANT_ID: '917' },
    creds: {
      backendUrl: 'https://example/api/v1',
      pairingToken: 'pair_secret',
      userId: 'user_file',
      assistantId: 917,
    },
  })

  const line = formatAuthResolution(auth, '/tmp/c.json')
  assert.match(line, /assistantId: 917/)
  assert.doesNotMatch(line, /undefined/)
  assert.doesNotMatch(line, /via:/)
  assert.doesNotMatch(line, /cwd:/)
})

test('boot passes the real route and cwd, not placeholders', () => {
  const call = /log\(\s*formatAuthResolution\(AUTH, CREDENTIALS_PATH, \{[\s\S]*?\}\),?\s*\)/.exec(
    serverSource,
  )
  assert.ok(call, 'the boot log must pass the selection through')
  assert.match(call[0], /CREDENTIALS_SELECTION\.via/)
  assert.match(call[0], /cwd: LAUNCH_CWD/)
})

// 2026-08-27, the bug that cost a partner an evening. bin/bgos-launch.mjs
// relocates cwd to the plugin directory so bun can resolve the server's
// dependencies. Claude Code launches us exactly that way, so process.cwd()
// became the PLUGIN CACHE folder and the pin lookup read
// <plugin>/.bgos-agent-id instead of the user's own directory. The folder pin
// could NEVER be found on a marketplace install, and the refusal then told the
// user to create the very file it had just made unreadable.
test('identity resolves from the LAUNCH directory, not the relocated one', () => {
  const decl = /const LAUNCH_CWD = [^\n]*/.exec(serverSource)
  assert.ok(decl, 'LAUNCH_CWD must exist')
  assert.match(decl[0], /BGOS_LAUNCH_CWD/, 'it must prefer the launcher-supplied directory')
  assert.match(decl[0], /process\.cwd\(\)/, 'and fall back when launched directly')
})

test('every identity call site uses the SAME directory', () => {
  // Call sites that read the pin. If they diverge, one of them silently
  // resolves a different agent, which is exactly the class of bug that made
  // the auth recheck compare against another agent's credentials in #96.
  //
  // 2026-08-29: went from three to four. describeEnvOnlyIdentityRisk is the
  // fourth, and it belongs under this guard more than any of them: it predicts
  // whether boot would refuse WITHOUT the env pin, so if it resolved from a
  // different directory it would confidently answer about another agent.
  //
  // 2026-09-02: four to five. The deaf-session notice now resolves its fix
  // line through resolveChannelSpec, which reads the workspace .mcp.json. That
  // file lives where the agent LAUNCHED, next to the folder pin, so a relocated
  // process.cwd() would miss it and the notice would fall back to the
  // install-method guess this change exists to remove. Same directory, same
  // reason as the identity sites.
  //
  // 2026-09-04: five to six. The home-folder identity binding is the sixth and
  // it is the most literal member of the set: it COMPARES the launch folder
  // against the folder recorded for this agent, so a relocated cwd would not
  // degrade it, it would make it refuse the real agent and admit the stray,
  // inverting the guard. Same directory, same reason.
  //
  // 2026-10-14: six to seven. The plugin's duplicate-copy check reads the launch
  // folder's .mcp.json to find the checkout registered there (lib/duplicate-copy.mjs).
  // That file lives where the agent LAUNCHED, so a relocated cwd would miss it and the
  // copy would keep running as a second daemon.
  //
  // 2026-12-07: eight to nine. The Helper's answer recorder (lib/helper-account-answer.ts,
  // PR #450) decides whether a finished turn is this agent's first answer on its new
  // account; it must resolve the agent from the folder it LAUNCHED in, or a relocated cwd
  // would read another agent's pinned session and report an answer that is not ours.
  const uses = serverSource.match(/cwd: LAUNCH_CWD/g) ?? []
  assert.equal(
    uses.length,
    9,
    `expected boot, recheck, boot-log, the env-only risk check, the deaf-notice route resolver, the home-folder binding, the duplicate-copy lookup, the marketplace preflight and the Helper answer recorder to share LAUNCH_CWD, found ${uses.length}`,
  )
  // Scoped to the identity paths ON PURPOSE. Other call sites still pass
  // process.cwd() and should: the cursor-file path and the health report are
  // describing where this PROCESS actually runs. The supervision probe and the
  // service record used to be on this list, and were wrong there: they compare
  // against a launchd job's WorkingDirectory, which names the folder claude
  // runs in, so they use LAUNCH_CWD under a name of their own
  // (SUPERVISION_WORKDIR, test/always-on-reconcile.test.ts), as the session
  // pin and the always-on reconcile do.
  for (const site of [
    /resolveCredentialsSelection\(\{[\s\S]{0,200}?\}\)/,
    /resolveCredentialsPath\(\{[\s\S]{0,200}?\}\)/,
  ]) {
    const found = site.exec(serverSource)
    assert.ok(found, 'both identity resolvers must exist')
    assert.doesNotMatch(
      found[0],
      /cwd: process\.cwd\(\)/,
      'an identity resolver must never read the relocated cwd',
    )
  }
})

// 2026-08-29. Agent 888 found a 12-agent Windows host where identity rested
// entirely on BGOS_ASSISTANT_ID in each agent's .mcp.json: twelve credential
// files, zero folder pins. It boots perfectly and its log is indistinguishable
// from a robust host's. Strip the env pin and the resolver refuses, and the
// caller exits 1, so twelve agents stop booting rather than degrade.
test('env-only identity on a multi-credential host is WARNED about', () => {
  const warn = describeEnvOnlyIdentityRisk({
    env: { BGOS_ASSISTANT_ID: '888' },
    defaultPath: '/agent/credentials.json',
    cwd: '/agents/mark',
    exists: (p) => p === '/agent/credentials-888.json',
    readText: () => null, // no folder pin anywhere
    listDir: () => ['credentials-888.json', 'credentials-972.json', 'credentials-909.json'],
  })
  assert.ok(warn, 'a host one env var away from refusing to boot must say so')
  assert.match(warn!, /rests ENTIRELY on the environment/)
  assert.match(warn!, /refuse to boot/)
})

test('a folder pin makes the same host safe, and silent', () => {
  const warn = describeEnvOnlyIdentityRisk({
    env: { BGOS_ASSISTANT_ID: '888' },
    // Joined like the real default, so the pinned file the lib joins is the one that exists.
    defaultPath: join('/agent', 'credentials.json'),
    cwd: '/agents/mark',
    exists: (p) => p === join('/agent', 'credentials-888.json'),
    readText: (p) => (p.endsWith(FOLDER_PIN_FILE) ? '888' : null),
    listDir: () => ['credentials-888.json', 'credentials-972.json'],
  })
  assert.equal(warn, null, 'the pin is exactly the remedy, so it must silence the warning')
})

test('a single-credential host is not warned, having nothing to be ambiguous about', () => {
  const warn = describeEnvOnlyIdentityRisk({
    env: { BGOS_ASSISTANT_ID: '888' },
    defaultPath: '/agent/credentials.json',
    cwd: '/agents/mark',
    exists: (p) => p === '/agent/credentials-888.json',
    readText: () => null,
    listDir: () => ['credentials-888.json'],
  })
  assert.equal(warn, null)
})

test('an unpinned host is never warned, since it cannot lose a pin it does not have', () => {
  const warn = describeEnvOnlyIdentityRisk({
    env: {},
    defaultPath: '/agent/credentials.json',
    cwd: '/agents/mark',
    exists: () => false,
    readText: () => null,
    listDir: () => ['credentials-888.json', 'credentials-972.json'],
  })
  assert.equal(warn, null, 'it is already refusing or resolving some other way; not this warning')
})

// -- helperwedge finding 4: an agent never borrows another agent's pairing -------------------------
// Section 5's plant (production test, 2026-11-12) moved credentials-1175.json away. With the id named
// (env or folder pin) the resolver fell back to the shared credentials.json, which was agent 900's
// live pairing: any restart during the plant would have started 1175 as 900. When an id is named,
// only that agent's own file counts; the shared one only when it is that same agent's.

const credsOf = (assistantId: number) => JSON.stringify({ backendUrl: 'https://x', pairingToken: `pair_${assistantId}`, userId: 'u', assistantId })

function hostWith(opts: { perAssistantIds?: number[]; legacyAssistantId?: number | null; folderPin?: { cwd: string; id: string } | null }) {
  const base = stubHost({ agentDir: AGENT_DIR, perAssistantIds: opts.perAssistantIds, hasLegacy: opts.legacyAssistantId != null, folderPin: opts.folderPin ?? null })
  return {
    ...base,
    readText: (p: string) => (p === DEFAULT_PATH && opts.legacyAssistantId != null ? credsOf(opts.legacyAssistantId) : base.readText(p)),
  }
}

test('finding 4: an env pin whose own file is missing never falls back to the shared file of another agent', () => {
  const sel = resolveCredentialsSelection({ env: { BGOS_ASSISTANT_ID: '1175' }, defaultPath: DEFAULT_PATH, ...hostWith({ perAssistantIds: [1081, 1090], legacyAssistantId: 900 }) })
  assert.deepEqual(sel, { kind: 'ok', path: join(AGENT_DIR, 'credentials-1175.json'), via: 'env-assistant' })
})

test('finding 4: an env pin whose own file is missing still uses the shared file when it IS that agent (old layout)', () => {
  const sel = resolveCredentialsSelection({ env: { BGOS_ASSISTANT_ID: '872' }, defaultPath: DEFAULT_PATH, ...hostWith({ legacyAssistantId: 872 }) })
  assert.deepEqual(sel, { kind: 'ok', path: DEFAULT_PATH, via: 'legacy' })
})

test('finding 4: a folder pin whose own file is missing never lands on another agent (its sole file, or the shared one)', () => {
  const pin = { cwd: '/work/agent-1175', id: '1175' }
  const sole = resolveCredentialsSelection({ env: {}, cwd: pin.cwd, defaultPath: DEFAULT_PATH, ...hostWith({ perAssistantIds: [900], legacyAssistantId: null, folderPin: pin }) })
  assert.deepEqual(sole, { kind: 'ok', path: join(AGENT_DIR, 'credentials-1175.json'), via: 'folder-pin' })
  const shared = resolveCredentialsSelection({ env: {}, cwd: pin.cwd, defaultPath: DEFAULT_PATH, ...hostWith({ perAssistantIds: [], legacyAssistantId: 900, folderPin: pin }) })
  assert.deepEqual(shared, { kind: 'ok', path: join(AGENT_DIR, 'credentials-1175.json'), via: 'folder-pin' })
  const same = resolveCredentialsSelection({ env: {}, cwd: pin.cwd, defaultPath: DEFAULT_PATH, ...hostWith({ perAssistantIds: [900], legacyAssistantId: 1175, folderPin: pin }) })
  assert.deepEqual(same, { kind: 'ok', path: DEFAULT_PATH, via: 'legacy' })
})

test('finding 4: the daemon with that selection has no identity at all rather than another agent\'s', () => {
  // The own file is missing: nothing is read, so no pairing; an api key in the env stays this id's.
  const auth = resolveAuth({ env: { BGOS_ASSISTANT_ID: '1175', BGOS_BACKEND_URL: 'https://x', BGOS_USER_ID: 'u' }, creds: null })
  assert.equal(auth.assistantId, '1175')
  assert.equal(auth.complete, false)
  assert.notEqual(auth.pairingToken, 'pair_900')
})
