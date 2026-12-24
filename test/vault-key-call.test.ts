// vault_key_call: one HTTPS request with an API key saved in the owner's vault,
// sent by the owner's desktop app on this computer (docs/vault.md). A fake HOAI
// server issues the ticket and a real http server on 127.0.0.1 stands in for
// the desktop door. The plugin never holds the key, so what is held here is
// what it signs, what it sends where, what it refuses and what it lets out.
import { after, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, createPrivateKey, generateKeyPairSync, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, lutimesSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { spawn, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { confirmHostPin, loadOrCreateHostKey, provisionSigningIdentity, readHostRecord, registerHostKey, testSecurity } from './helpers/vault-host.mjs'
import { checkHostKeyProof, checkSignedRequest } from './fixtures/vault-server-contract.ts'
import {
  buildKeyCallIntent, keyCallDigest, keyCallIntentText, keyCallRequestText, readDesktopDoor, signKeyCallIntent, verifyKeyCallIntent,
} from '../lib/key-call.mjs'
import { VAULT_TOOL_DECLS, handleVaultTool, type VaultToolDeps } from '../lib/vault-tools.ts'

const posix = process.platform !== 'win32'
const ASSISTANT = 42
const OWNER = 'user_fixture_owner'
const PAIRING = 'fixture-pairing-credential-0001'
const API = 'https://api.example.test/api/v1'
const TICKET = 'K'.repeat(43)
const TOKEN = 'ab'.repeat(32)
const VAULT_ID = randomUUID()
const GEMINI = randomUUID()
const OPENAI = randomUUID()
const URL_OK = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?alt=fixture-query'
const TEXT_MAX = 32 * 1024
const BINARY_MAX = 8 * 1024

// ── 1. The golden vector every runtime checks first ────────────────────────

const GOLDEN = {
  publicKey: 'MCowBQYDK2VwAyEA6kpsY-KcUgq-9VB7Ey7F-ZVHdq6-vnuSQh7qaRRG0iw',
  call: {
    method: 'POST',
    url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
    headers: [['content-type', 'application/json']],
    body: '{"contents":[{"parts":[{"text":"Say hello"}]}]}',
  },
  intent: {
    version: 1,
    ownerId: 'user_fixture_owner',
    assistantId: 42,
    vaultAssistantId: 42,
    vaultId: '11111111-2222-4333-8444-555555555555',
    itemId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    revision: 7,
    host: 'generativelanguage.googleapis.com',
    digest: 'iNLUy5of0EAy34Fd8BZ-5VnWDsO0_Ly9DBCKX9IaYaM',
    nonce: '99999999-8888-4777-8666-555555555555',
    expiresAt: 1798761600000,
  },
  signature: 'c2f-VxPlJekyk4QPuF_DpL6pk-Qp80_NAm4xXQjNbvUMBy409AlYKmTBMK4bLMlVuNiYba-dkDhl8ao5OC6jAg',
}
const GOLDEN_NOW = GOLDEN.intent.expiresAt - 60_000

test('golden vector: the request text, digest, intent text and signature are the frozen ones, byte for byte', () => {
  assert.equal(
    keyCallRequestText(GOLDEN.call),
    '["hoai-vault-key-call-request-v1","POST","https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",[["content-type","application/json"]],"{\\"contents\\":[{\\"parts\\":[{\\"text\\":\\"Say hello\\"}]}]}"]',
  )
  assert.equal(keyCallDigest(GOLDEN.call), GOLDEN.intent.digest)
  assert.equal(
    keyCallIntentText(GOLDEN.intent),
    '["hoai-vault-key-call-v1","user_fixture_owner",42,42,"11111111-2222-4333-8444-555555555555","aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",7,"generativelanguage.googleapis.com","iNLUy5of0EAy34Fd8BZ-5VnWDsO0_Ly9DBCKX9IaYaM","99999999-8888-4777-8666-555555555555",1798761600000]',
  )
  // A fixture: 32 bytes of 0x07, the design's golden vector. No real key.
  const fixtureKey = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 7)]), format: 'der', type: 'pkcs8',
  }).export({ format: 'der', type: 'pkcs8' }).toString('base64url')
  assert.equal(signKeyCallIntent(GOLDEN.intent, fixtureKey), GOLDEN.signature)
  assert.equal(verifyKeyCallIntent(GOLDEN.intent, GOLDEN.signature, GOLDEN.publicKey, GOLDEN_NOW), true)
})

test('key call intent: a changed field, another field set, a late or past expiry fails verification', () => {
  const changes: Record<string, unknown> = {
    version: 2, ownerId: 'user_other', assistantId: 43, vaultAssistantId: 43, vaultId: randomUUID(), itemId: randomUUID(), revision: 8,
    host: 'api.openai.com', digest: 'A'.repeat(43), nonce: randomUUID(), expiresAt: GOLDEN.intent.expiresAt - 1,
  }
  assert.deepEqual(Object.keys(changes).sort(), Object.keys(GOLDEN.intent).sort(), 'every field is tried')
  for (const [field, value] of Object.entries(changes)) {
    assert.equal(verifyKeyCallIntent({ ...GOLDEN.intent, [field]: value }, GOLDEN.signature, GOLDEN.publicKey, GOLDEN_NOW), false, field)
  }
  assert.equal(verifyKeyCallIntent({ ...GOLDEN.intent, extra: 1 }, GOLDEN.signature, GOLDEN.publicKey, GOLDEN_NOW), false)
  assert.equal(verifyKeyCallIntent(GOLDEN.intent, GOLDEN.signature, GOLDEN.publicKey, GOLDEN.intent.expiresAt), false, 'expired')
  assert.equal(verifyKeyCallIntent(GOLDEN.intent, GOLDEN.signature, GOLDEN.publicKey, GOLDEN.intent.expiresAt - 65_001), false, 'too far ahead')
  const built = buildKeyCallIntent({ ...GOLDEN.intent, now: 1000 })
  assert.deepEqual(Object.keys(built), Object.keys(GOLDEN.intent))
  assert.notEqual(built.nonce, GOLDEN.intent.nonce, 'a fresh nonce')
})

test('a fresh intent verifies on a server up to 10 seconds behind this computer, as a fill does', () => {
  const pair = generateKeyPairSync('ed25519')
  const signingKey = pair.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url')
  const identityPublic = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url')
  const at = 1_800_000_000_000
  const intent = buildKeyCallIntent({ ...GOLDEN.intent, now: at })
  const signature = signKeyCallIntent(intent, signingKey)
  const accepted = (serverNow: number) => verifyKeyCallIntent(intent, signature, identityPublic, serverNow)
  assert.equal(intent.expiresAt - at, 55_000)
  assert.deepEqual([accepted(at - 10_001), accepted(at - 10_000), accepted(at + 54_999), accepted(at + 55_000)], [false, true, true, false])
})

// ── The stand-ins ──────────────────────────────────────────────────────────

const row = (id: string, name: string, envName: string | null, extra: Record<string, unknown> = {}) => ({
  id, name, kind: 'api_key', labels: [], website: null, username: null, envName, reference: null,
  ownerId: OWNER, vaultId: VAULT_ID, vaultAssistantId: ASSISTANT, revision: 7, ...extra,
})
const ROWS = [
  row(GEMINI, 'Gemini', 'GEMINI_API_KEY'),
  row(OPENAI, 'OpenAI', 'OPENAI_API_KEY'),
  row(randomUUID(), 'Bank', null, { kind: 'login', website: 'https://bank.example.test' }),
]

interface Seen { method: string; path: string; body: string }
interface DoorSeen { method: string; url: string; headers: IncomingHttpHeaders; body: string }
type Reply = { status?: number; body?: unknown; raw?: string } | ((res: ServerResponse) => void)

/** What every answer and log line of this file said, held against what may never be in one. */
const said: string[] = []
const neverSaid = new Set([PAIRING, TICKET, TOKEN])
after(() => {
  assert.ok(said.length > 50, 'the sweep saw the answers and log lines')
  const all = said.join('\n')
  for (const secret of neverSaid) assert.ok(!all.includes(secret), `an answer or log line carries ${secret.slice(0, 4)}...`)
})

const temp = (t: TestContext, name: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), name)))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeRecord(home: string, record: unknown, mode = 0o600) {
  mkdirSync(join(home, '.hoai'), { recursive: true, mode: 0o700 })
  const file = join(home, '.hoai', 'agent-browser.json')
  writeFileSync(file, typeof record === 'string' ? record : JSON.stringify(record), { mode })
  chmodSync(file, mode)
  return file
}

/** A pinned agent, a fake HOAI server and a real desktop door, in fresh folders. */
async function rig(t: TestContext, opts: { rows?: Record<string, unknown>[]; pinned?: boolean } = {}) {
  const root = temp(t, 'key-call-')
  const stateDir = join(root, 'vault'), home = join(root, 'home'), workspace = join(root, 'workspace')
  mkdirSync(home)
  mkdirSync(workspace)
  const pair = generateKeyPairSync('ed25519')
  const secret = pair.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url')
  const identityPublic = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url')

  const server = { calls: [] as Seen[], refuse: null as { status: number; body: unknown } | null, answer: { ticket: TICKET, expiresIn: 60 } as unknown }
  const fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input)), method = String(init.method), body = typeof init.body === 'string' ? init.body : ''
    const reply = (status: number, value: unknown) => new Response(JSON.stringify(value), { status })
    assert.equal(checkSignedRequest({ method, path: url.pathname, assistantId: ASSISTANT, identityPublic, pairingToken: PAIRING, headers: init.headers as Record<string, string>, body }), null)
    const path = url.pathname.replace(`/api/v1/vault/agent/${ASSISTANT}/`, '')
    if (path === 'host-key') {
      const sent = JSON.parse(body)
      return checkHostKeyProof({ ownerId: OWNER, assistantId: ASSISTANT, identityPublic, ...sent }) ? reply(201, { registered: true, publicKey: sent.publicKey }) : reply(403, {})
    }
    server.calls.push({ method, path, body })
    if (method === 'GET' && path === 'items') return reply(200, { items: opts.rows ?? ROWS })
    if (method === 'POST' && /^items\/[0-9a-f-]{36}\/key-call$/.test(path)) return server.refuse ? reply(server.refuse.status, server.refuse.body) : reply(201, server.answer)
    return reply(404, {})
  }) as unknown as typeof globalThis.fetch

  await loadOrCreateHostKey(stateDir, ASSISTANT)
  await provisionSigningIdentity(stateDir, ASSISTANT, secret)
  if (opts.pinned !== false) {
    await registerHostKey({ stateDir, assistantId: ASSISTANT, ownerId: OWNER, apiBase: API, pairingToken: PAIRING, fetch })
    await confirmHostPin(stateDir)
  }
  const record = (await readHostRecord(stateDir))!
  neverSaid.add(record.signingSecret).add(record.hostSeed)

  const door = { seen: [] as DoorSeen[], reply: { body: { ok: true, status: 200, contentType: 'application/json', body: '{"hello":1}', encoding: 'utf8' } } as Reply }
  const http = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      door.seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') })
      const { reply } = door
      if (typeof reply === 'function') return reply(res)
      res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json' })
      res.end(reply.raw ?? (reply.body === undefined ? '' : JSON.stringify(reply.body)))
    })
  })
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  t.after(() => { http.closeAllConnections(); http.close() })
  const port = (http.address() as AddressInfo).port
  const doorRecord = { version: 1, url: `http://127.0.0.1:${port}/mcp`, token: TOKEN, port }
  writeRecord(home, doorRecord)

  const logs: string[] = []
  const deps: VaultToolDeps = {
    security: testSecurity, assistantId: ASSISTANT, ownerId: OWNER, actingUserId: OWNER, apiBase: API, pairingToken: PAIRING, stateDir, fetch,
    hoaiHome: home, workspace, basis: null, log: (line) => { logs.push(line); said.push(line) },
  }
  const call = async (args: Record<string, unknown> = {}, over: Partial<VaultToolDeps> = {}) => {
    const result = await handleVaultTool('vault_key_call', { key: 'Gemini', url: URL_OK, ...args }, { ...deps, ...over })
    said.push(JSON.stringify(result))
    assert.equal(result.content.length, 1)
    const out = JSON.parse(result.content[0]!.text)
    assert.equal(result.isError === true, out.ok === false, 'a refusal is an error result, an answer is not')
    return out
  }
  const refused = async (code: string, args: Record<string, unknown> = {}, over: Partial<VaultToolDeps> = {}) => {
    const out = await call(args, over)
    assert.deepEqual(Object.keys(out), ['ok', 'code', 'message'], JSON.stringify(out).slice(0, 200))
    assert.equal(out.code, code, out.message)
    assert.ok(out.message.length > 10)
    return out.message as string
  }
  return { root, home, workspace, stateDir, identityPublic, record, server, door, doorRecord, port, logs, deps, call, refused }
}

const keyCalls = (calls: Seen[]) => calls.filter((c) => c.path.endsWith('/key-call'))

// ── 2. The declaration ─────────────────────────────────────────────────────

test('vault_key_call is declared with a strict schema and says what a refusal is for', () => {
  const decl = VAULT_TOOL_DECLS.find((d) => d.name === 'vault_key_call')!
  assert.deepEqual(Object.keys(decl.inputSchema.properties), ['key', 'url', 'method', 'headers', 'body'])
  assert.deepEqual((decl.inputSchema as { required?: string[] }).required, ['key', 'url'])
  assert.equal(decl.inputSchema.additionalProperties, false)
  assert.deepEqual((decl.inputSchema.properties.method as { enum: string[] }).enum, ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])
  assert.match(decl.description, /you never see the key/)
  assert.match(decl.description, /tell your owner what the message says/)
  assert.ok(decl.description.length <= 2048, 'Claude Code cuts a longer tool description')
})

// ── 3. One call, end to end ────────────────────────────────────────────────

test('one call: the server gets the host and a signed digest, the door gets the ticket and the call, the agent gets the answer', async (t) => {
  const r = await rig(t)
  const body = '{"contents":[]}'
  const out = await r.call({ headers: { 'X-Trace': 'one', 'Content-Type': 'application/json' }, body }, { basis: { kind: 'owner_message', id: '77' } })
  assert.deepEqual(out, { ok: true, status: 200, contentType: 'application/json', body: '{"hello":1}' })

  const headers = [['content-type', 'application/json'], ['x-trace', 'one']]
  const [sent] = keyCalls(r.server.calls)
  assert.equal(sent!.path, `items/${GEMINI}/key-call`)
  const asked = JSON.parse(sent!.body)
  assert.deepEqual(Object.keys(asked), ['host', 'intent', 'signature', 'basis'])
  assert.equal(asked.host, 'generativelanguage.googleapis.com')
  assert.deepEqual(asked.basis, { kind: 'owner_message', id: '77' })
  const { intent } = asked
  assert.deepEqual({ ...intent, nonce: '', expiresAt: 0 }, {
    version: 1, ownerId: OWNER, assistantId: ASSISTANT, vaultAssistantId: ASSISTANT, vaultId: VAULT_ID, itemId: GEMINI, revision: 7, host: asked.host,
    digest: createHash('sha256').update(JSON.stringify(['hoai-vault-key-call-request-v1', 'POST', URL_OK, headers, body])).digest('base64url'), nonce: '', expiresAt: 0,
  })
  assert.equal(verifyKeyCallIntent(intent, asked.signature, r.identityPublic), true)
  for (const hidden of ['generateContent', 'fixture-query', 'x-trace', 'contents']) assert.ok(!sent!.body.includes(hidden), `the server never sees ${hidden}`)

  assert.equal(r.door.seen.length, 1)
  const at = r.door.seen[0]!
  assert.deepEqual([at.method, at.url], ['POST', '/key-call'])
  assert.equal(at.headers.authorization, `Bearer ${TOKEN}`)
  assert.equal(at.headers['content-type'], 'application/json')
  assert.equal(at.headers.host, `127.0.0.1:${r.port}`)
  assert.ok(!('origin' in at.headers))
  assert.ok(!at.body.includes(TOKEN) && !at.url.includes(TOKEN), 'the token goes in its header only')
  assert.deepEqual(JSON.parse(at.body), { ticket: TICKET, request: { intent, signature: asked.signature }, call: { method: 'POST', url: URL_OK, headers, body } })

  const log = r.logs.join('\n')
  for (const hidden of ['generateContent', 'fixture-query', 'one', 'contents', 'hello', asked.signature]) assert.ok(!log.includes(hidden), `the log carries ${hidden}`)
  assert.ok(log.includes(GEMINI) && log.includes('HTTP 200') && log.includes('11 bytes'), log)
})

test('the method defaults to POST, a call without headers and body signs [] and "", and a service error status is an answer', async (t) => {
  const r = await rig(t)
  r.door.reply = { body: { ok: true, status: 429, contentType: 'x'.repeat(201), body: 'slow down', encoding: 'utf8' } }
  assert.deepEqual(await r.call(), { ok: true, status: 429, contentType: '', body: 'slow down' })
  assert.deepEqual(JSON.parse(r.door.seen[0]!.body).call, { method: 'POST', url: URL_OK, headers: [], body: '' })
  await r.call({ method: 'GET' })
  assert.equal(JSON.parse(r.door.seen[1]!.body).call.method, 'GET')
})

test('the basis follows the fill rule: a tap names nothing past its window or without one', async (t) => {
  const r = await rig(t)
  const basisOf = async (basis: unknown) => {
    await r.call({}, { basis: basis as VaultToolDeps['basis'] })
    return JSON.parse(keyCalls(r.server.calls).at(-1)!.body).basis
  }
  const tap = { kind: 'owner_tap', id: '5' }
  assert.equal(await basisOf(null), null)
  assert.equal(await basisOf(undefined), null)
  assert.deepEqual(await basisOf({ kind: 'owner_task', id: '9' }), { kind: 'owner_task', id: '9' })
  assert.deepEqual(await basisOf({ ...tap, until: Date.now() + 60_000 }), tap)
  assert.equal(await basisOf({ ...tap, until: Date.now() - 1 }), null)
  assert.equal(await basisOf(tap), null)
})

// ── 4. Which key ───────────────────────────────────────────────────────────

test('a key is found by its id, by its name in any case and by its exact env name', async (t) => {
  const r = await rig(t)
  for (const [key, id] of [[OPENAI, OPENAI], ['  oPeNaI ', OPENAI], ['OPENAI_API_KEY', OPENAI], ['gemini', GEMINI]] as const) {
    assert.equal((await r.call({ key })).ok, true, key)
    assert.equal(keyCalls(r.server.calls).at(-1)!.path, `items/${id}/key-call`, key)
  }
  await r.refused('VAULT_KEY_NOT_FOUND', { key: 'openai_api_key' })
  await r.refused('VAULT_KEY_NOT_FOUND', { key: 'Bank' })
  await r.refused('VAULT_KEY_NOT_FOUND', { key: randomUUID() })
  assert.equal(keyCalls(r.server.calls).length, 4)
})

test('two keys of one name are ambiguous, and the id still picks one', async (t) => {
  const twin = randomUUID()
  const r = await rig(t, { rows: [...ROWS, row(twin, 'GEMINI', null)] })
  assert.match(await r.refused('VAULT_KEY_AMBIGUOUS'), /Use the id from vault_items/)
  assert.equal(r.door.seen.length + keyCalls(r.server.calls).length, 0)
  assert.equal((await r.call({ key: twin })).ok, true)
})

test('a key row without the owner, vault or revision is not used', async (t) => {
  for (const broken of [{ ownerId: 'user_other' }, { vaultId: null }, { vaultAssistantId: 0 }, { revision: '7' }]) {
    const r = await rig(t, { rows: [row(GEMINI, 'Gemini', null, broken)] })
    await r.refused('VAULT_UNAVAILABLE')
    assert.equal(keyCalls(r.server.calls).length + r.door.seen.length, 0)
  }
})

// ── 5. Refused here: nothing is sent anywhere ──────────────────────────────

test('a key or connection header is refused in any case and nothing is sent anywhere', async (t) => {
  const r = await rig(t)
  for (const name of ['authorization', 'proxy-authorization', 'x-goog-api-key', 'x-api-key', 'xi-api-key', 'api-key', 'cookie', 'host', 'content-length',
    'transfer-encoding', 'connection', 'upgrade', 'te', 'trailer', 'expect', 'accept-encoding', 'Authorization', 'X-Goog-Api-Key']) {
    assert.equal(await r.refused('VAULT_KEY_HEADER_REFUSED', { headers: { accept: '*/*', [name]: 'x' } }),
      "Leave out the key's own header and connection headers. HOAI adds the key itself. Nothing was sent.")
  }
  assert.deepEqual([r.server.calls.length, r.door.seen.length], [0, 0])
})

test('a request that is not in the signed shape is refused and nothing is sent anywhere', async (t) => {
  const r = await rig(t)
  const bad: Record<string, unknown>[] = [
    { url: 'http://api.openai.com/v1' }, { url: 'https://user:pw@api.openai.com/v1' }, { url: 'https://api.openai.com/v1#part' }, { url: 'https://api.openai.com/v1#' },
    { url: 'https://api.openai.com:8443/v1' }, { url: 'https://api.openai.com' }, { url: 'https://API.openai.com/v1' }, { url: 'nonsense' },
    { url: `https://api.openai.com/${'a'.repeat(2048)}` },
    { headers: { 'bad name': 'x' } }, { headers: { 'X-One': 'a', 'x-one': 'b' } }, { headers: { 'x-one': 'a\r\nb: c' } }, { headers: { 'x-one': 'caf\u00e9' } },
    { headers: { 'x-one': 'v'.repeat(2049) } }, { headers: Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`x-${i}`, 'v'])) }, { headers: { 'x-one': 1 } },
    { method: 'TRACE' }, { method: 'post' }, { key: '' }, { key: 'k'.repeat(121) }, { body: { a: 1 } }, { body: '\ud800' }, { extra: true },
  ]
  for (const args of bad) await r.refused('VAULT_INPUT_INVALID', args)
  await r.refused('VAULT_KEY_TOO_LARGE', { body: '\u00e9'.repeat(4 * 1024 * 1024 + 1) })
  assert.deepEqual([r.server.calls.length, r.door.seen.length], [0, 0])
})

test('a host that is not a plain DNS name is refused with the address sentence and nothing is sent anywhere', async (t) => {
  const r = await rig(t)
  for (const host of ['api.openai.com.', '10.0.0.1', '1.2.3.4', '[::1]', '[2001:db8::1]', 'localhost', 'api_x.openai.com', '-a.openai.com', 'a-.openai.com', 'a..com', 'example.123x.', `${'a'.repeat(64)}.com`, `${'a.'.repeat(126)}com`]) {
    assert.match(await r.refused('VAULT_INPUT_INVALID', { url: `https://${host}/v1` }), /^Give the full HTTPS address .* Nothing was sent\.$/, host)
  }
  assert.deepEqual([r.server.calls.length, r.door.seen.length], [0, 0])
  for (const host of ['openrouter.ai', 'api.x.ai', 'xn--bcher-kva.example']) assert.equal((await r.call({ url: `https://${host}/v1` })).ok, true, host)
})

test('a request the door would not take once escaped is refused before a ticket is asked for', async (t) => {
  const r = await rig(t)
  const sentence = 'The request is larger than HOAI allows for a key call. Nothing was sent.'
  const room = 12 * 1024 * 1024 - 64 * 1024
  const empty = Buffer.byteLength(JSON.stringify({ method: 'POST', url: URL_OK, headers: [], body: '' }))
  // Each quote is two bytes in JSON, so this body is under 8 MiB and its JSON is over the door's 12.
  const quotes = Math.floor((room - empty) / 2)
  assert.ok(quotes < 8 * 1024 * 1024)
  assert.equal(await r.refused('VAULT_KEY_TOO_LARGE', { body: '"'.repeat(quotes + 1) }), sentence)
  assert.deepEqual([r.server.calls.length, r.door.seen.length], [0, 0])
  assert.equal((await r.call({ body: '"'.repeat(quotes) })).ok, true, 'the largest that fits')
  assert.ok(Buffer.byteLength(r.door.seen[0]!.body) <= 12 * 1024 * 1024)
})

test('a refused request reaches nobody on a computer that is not set up: no offer is made and no key is created', async (t) => {
  const root = temp(t, 'key-call-new-')
  let offers = 0, sent = 0
  const deps: VaultToolDeps = {
    security: testSecurity, assistantId: ASSISTANT, ownerId: OWNER, actingUserId: OWNER, apiBase: API, pairingToken: PAIRING, stateDir: join(root, 'vault'),
    hoaiHome: root, fetch: (async () => { sent++; return new Response('{}') }) as unknown as typeof globalThis.fetch, autoHost: async () => { offers++; return { status: 'offered' } },
  }
  const code = async (args: Record<string, unknown>) => {
    const { text } = (await handleVaultTool('vault_key_call', { key: 'Gemini', url: URL_OK, ...args }, deps)).content[0]!
    said.push(text)
    return JSON.parse(text).code
  }
  assert.equal(await code({ url: 'https://10.0.0.1/v1' }), 'VAULT_INPUT_INVALID')
  assert.equal(await code({ headers: { authorization: 'x' } }), 'VAULT_KEY_HEADER_REFUSED')
  assert.deepEqual([offers, sent, existsSync(join(root, 'vault'))], [0, 0, false])
  assert.equal(await code({}), 'VAULT_HOST_SETUP_PENDING')
  assert.equal(offers, 1, 'a good request does set the computer up')
})

test('a turn not admitted for the owner is refused before any request, and so is a host the owner has not pinned', async (t) => {
  const r = await rig(t)
  await r.refused('VAULT_OWNER_ONLY', {}, { actingUserId: 'user_shared_person' })
  const loose = await rig(t, { pinned: false })
  await loose.refused('VAULT_HOST_NOT_PINNED')
  for (const one of [r, loose]) assert.deepEqual([one.server.calls.length, one.door.seen.length], [0, 0])
})

// ── 6. The server's refusals ───────────────────────────────────────────────

test("a server refusal reaches the agent in the server's own words, unless they carry a secret", async (t) => {
  const r = await rig(t)
  for (const status of [400, 409, 422]) {
    r.server.refuse = { status, body: { message: 'This key changed. Ask again.' } }
    assert.equal(await r.refused('VAULT_REQUEST_REFUSED'), 'This key changed. Ask again.')
  }
  for (const message of [`no ${PAIRING}`, `no ${r.record.signingSecret}`, 'compare 0a1b 2c3d 4e5f 6a7b 8c9d', 'two\nlines', 'x'.repeat(501)]) {
    r.server.refuse = { status: 400, body: { message } }
    assert.match(await r.refused('VAULT_REQUEST_REFUSED'), /^HOAI refused this key call\./)
  }
  assert.equal(r.door.seen.length, 0)
  assert.ok(!r.logs.join('\n').includes('This key changed'))
})

test('a server without the route is told from an item that is not available', async (t) => {
  const r = await rig(t)
  r.server.refuse = { status: 404, body: { statusCode: 404, message: `Cannot POST /api/v1/vault/agent/${ASSISTANT}/items/${GEMINI}/key-call` } }
  assert.equal(await r.refused('VAULT_KEY_SERVER_OLD'), "HOAI's server does not offer key calls yet. Try again later.")
  for (const refuse of [{ status: 404, body: { message: 'Vault item not available.' } }, { status: 404, body: null }, { status: 403, body: { message: 'Cannot POST /x' } }, { status: 500, body: {} }]) {
    r.server.refuse = refuse
    await r.refused('VAULT_UNAVAILABLE')
  }
  r.server.refuse = null
  for (const answer of [{}, { ticket: 'short' }, { ticket: `${TICKET}=` }, []]) {
    r.server.answer = answer
    await r.refused('VAULT_UNAVAILABLE')
  }
  assert.equal(r.door.seen.length, 0)
})

// ── 7. The desktop's record ────────────────────────────────────────────────

test('no record, or a record whose port no longer answers: the desktop app is not here', async (t) => {
  const r = await rig(t)
  const file = join(r.home, '.hoai', 'agent-browser.json')
  rmSync(file)
  assert.equal(await r.refused('VAULT_KEY_DESKTOP_NOT_HERE'),
    "Your owner's HOAI desktop app is not open on this computer. Ask your owner to open it and sign in, then try again.")
  rmSync(join(r.home, '.hoai'), { recursive: true })
  await r.refused('VAULT_KEY_DESKTOP_NOT_HERE')
  const gone = createServer()
  await new Promise<void>((resolve) => gone.listen(0, '127.0.0.1', resolve))
  const port = (gone.address() as AddressInfo).port
  await new Promise((resolve) => gone.close(resolve))
  writeRecord(r.home, { ...r.doorRecord, url: `http://127.0.0.1:${port}/mcp` })
  await r.refused('VAULT_KEY_DESKTOP_NOT_HERE')
})

test('a record other users can read, or one behind a link, is refused and its door is never called', { skip: !posix }, async (t) => {
  const r = await rig(t)
  const folder = join(r.home, '.hoai'), file = join(folder, 'agent-browser.json')
  for (const mode of [0o644, 0o640, 0o400, 0o700]) {
    chmodSync(file, mode)
    assert.match(await r.refused('VAULT_KEY_DOOR_EXPOSED'), /not private to this user/)
  }
  chmodSync(file, 0o600)
  renameSync(file, join(r.home, 'elsewhere.json'))
  symlinkSync(join(r.home, 'elsewhere.json'), file)
  await r.refused('VAULT_KEY_DOOR_EXPOSED')
  rmSync(file)
  mkdirSync(file)
  await r.refused('VAULT_KEY_DOOR_EXPOSED')
  rmSync(file, { recursive: true })
  renameSync(join(r.home, 'elsewhere.json'), file)
  renameSync(folder, join(r.home, 'real'))
  symlinkSync(join(r.home, 'real'), folder)
  await r.refused('VAULT_KEY_DOOR_EXPOSED')
  assert.equal(r.door.seen.length, 0)
  rmSync(folder)
  renameSync(join(r.home, 'real'), folder)
  assert.equal((await r.call()).ok, true, 'the same record, private and in place, is used')
})

test('on Windows the record is used without an access list read, and every other check stays', { skip: !posix }, async (t) => {
  const r = await rig(t)
  const read = () => readDesktopDoor({ home: r.home, platform: 'win32' })
  // The mode means nothing there, and there is no access list to read on the computer this runs on.
  writeRecord(r.home, r.doorRecord, 0o644)
  assert.deepEqual(await read(), { port: r.port, token: TOKEN })
  await assert.rejects(readDesktopDoor({ home: r.home, platform: 'linux' }), { code: 'VAULT_KEY_DOOR_EXPOSED' }, 'the same record is refused elsewhere')
  for (const record of [{ ...r.doorRecord, url: `http://localhost:${r.port}/` }, { ...r.doorRecord, token: 'short' }, { ...r.doorRecord, pad: 'p'.repeat(4096) }]) {
    writeRecord(r.home, record)
    await assert.rejects(read(), { code: 'VAULT_UNAVAILABLE' })
  }
  const folder = join(r.home, '.hoai')
  const file = writeRecord(r.home, r.doorRecord)
  renameSync(file, join(r.home, 'elsewhere.json'))
  symlinkSync(join(r.home, 'elsewhere.json'), file)
  await assert.rejects(read(), { code: 'VAULT_KEY_DOOR_EXPOSED' }, 'a linked file')
  rmSync(file)
  mkdirSync(file)
  await assert.rejects(read(), { code: 'VAULT_KEY_DOOR_EXPOSED' }, 'a folder in its place')
  rmSync(file, { recursive: true })
  renameSync(join(r.home, 'elsewhere.json'), file)
  renameSync(folder, join(r.home, 'real'))
  symlinkSync(join(r.home, 'real'), folder)
  await assert.rejects(read(), { code: 'VAULT_KEY_DOOR_EXPOSED' }, 'a linked folder')
})

test('a record that names another address, a bad token or no JSON is not used', async (t) => {
  const r = await rig(t)
  const { url, token } = r.doorRecord
  for (const record of [
    { url: url.replace('127.0.0.1', 'localhost'), token }, { url: url.replace('http:', 'https:'), token }, { url: `http://127.0.0.1:${r.port}@evil.example.test/`, token },
    { url: 'http://127.0.0.1/mcp', token }, { url: 'http://127.0.0.1:70000/', token }, { url, token: token.slice(1) }, { url, token: `${token}\r\nx: y` }, { url }, [],
    '{"url":', JSON.stringify({ url, token, pad: 'p'.repeat(4096) }),
  ]) {
    writeRecord(r.home, record)
    await r.refused('VAULT_UNAVAILABLE')
  }
  assert.equal(r.door.seen.length, 0)
})

test('HOAI_HOME names the home the record is read from, as it does for the browser shim', async (t) => {
  const r = await rig(t)
  const before = process.env.HOAI_HOME
  t.after(() => { if (before === undefined) delete process.env.HOAI_HOME; else process.env.HOAI_HOME = before })
  process.env.HOAI_HOME = r.home
  assert.equal((await r.call({}, { hoaiHome: undefined })).ok, true)
  process.env.HOAI_HOME = join(r.root, 'nobody')
  await r.refused('VAULT_KEY_DESKTOP_NOT_HERE', {}, { hoaiHome: undefined })
})

// ── 8. The desktop's answers ───────────────────────────────────────────────

test('the door statuses each have their own refusal, even behind a large body', async (t) => {
  const r = await rig(t)
  const body = 'b'.repeat(2 * 1024 * 1024)
  for (const [status, code, words] of [
    [404, 'VAULT_KEY_DESKTOP_OLD', /too old for key calls/], [401, 'VAULT_KEY_DESKTOP_REFUSED', /restart the desktop app/],
    [403, 'VAULT_KEY_DESKTOP_REFUSED', /restart the desktop app/], [500, 'VAULT_UNAVAILABLE', /may have reached the service/], [302, 'VAULT_UNAVAILABLE', /./],
    [413, 'VAULT_KEY_TOO_LARGE', /larger than HOAI allows for a key call\. Nothing was sent\.$/], [400, 'VAULT_KEY_DESKTOP_REFUSED', /restart the desktop app/],
    [405, 'VAULT_KEY_DESKTOP_REFUSED', /restart the desktop app/], [503, 'VAULT_KEY_DESKTOP_NOT_HERE', /not open on this computer/],
  ] as const) {
    r.door.reply = { status }
    assert.match(await r.refused(code, { body }), words, String(status))
  }
})

test('a door that answers before it reads the body is still understood (the desktop before key calls)', async (t) => {
  const r = await rig(t)
  const old = createServer((_req, res) => { res.statusCode = 404; res.end() })
  await new Promise<void>((resolve) => old.listen(0, '127.0.0.1', resolve))
  t.after(() => { old.closeAllConnections(); old.close() })
  writeRecord(r.home, { url: `http://127.0.0.1:${(old.address() as AddressInfo).port}/mcp`, token: TOKEN })
  await r.refused('VAULT_KEY_DESKTOP_OLD', { body: 'b'.repeat(7 * 1024 * 1024) })
})

test('every reason the desktop gives has one fixed sentence here; only the two that name a service may pass their own on', async (t) => {
  const r = await rig(t)
  const sentences: Record<string, string> = {
    bad_request: 'The key call was not in the right shape, so nothing was sent.',
    digest_mismatch: 'The request does not match what was signed, so nothing was sent.',
    app_not_ready: 'The HOAI desktop app on this computer is not signed in or did not answer. Ask your owner to open it.',
    not_allowed: "HOAI could not confirm this agent may use this key. Ask your owner to check that the key is in this agent's Vault.",
    service_unknown: 'HOAI does not know which service this key is for, so it was not sent. HOAI sends a key only to its own service: Gemini, OpenAI, Anthropic, OpenRouter, xAI, Groq, Mistral, DeepSeek, Perplexity or ElevenLabs. Ask your owner to name the key after its service.',
    service_unclear: 'HOAI could not tell for sure which service this key is for, so it was not sent. A key from another provider, a gateway or a proxy cannot be used yet. If the key is from a service HOAI knows, ask your owner to name it after that service only.',
    header_refused: "Leave out the key's own header and connection headers. HOAI adds the key itself. Nothing was sent.",
    too_large: 'The request is larger than HOAI allows for a key call. Nothing was sent.',
    answer_too_large: 'The service answered, but its answer is larger than HOAI allows for a key call. The request ran, so do not repeat it without asking your owner.',
    timed_out: 'No usable answer came back from the service. The request may have reached it, so do not repeat it without asking your owner.',
    send_failed: 'The request could not be sent to the service.',
    busy: 'Too many key calls are running. Try again in a moment.',
  }
  for (const [reason, sentence] of Object.entries(sentences)) {
    r.door.reply = { body: { ok: false, reason, says: 'words of the desktop' } }
    assert.equal(await r.refused(`VAULT_KEY_${reason.toUpperCase()}`), sentence)
  }
  for (const reason of ['something_new', 'constructor', '__proto__', 7, undefined]) {
    r.door.reply = { body: { ok: false, reason, says: 'words of the desktop' } }
    assert.equal(await r.refused('VAULT_KEY_NOT_ALLOWED'), sentences.not_allowed)
  }
  for (const [reason, code, says, fallback] of [
    ['wrong_host', 'VAULT_KEY_WRONG_HOST', 'This key is for Gemini and only goes to generativelanguage.googleapis.com. Nothing was sent.',
      'This key belongs to another service than this address. Nothing was sent.'],
    ['shape_mismatch', 'VAULT_KEY_SHAPE_MISMATCH',
      'This key is named for ElevenLabs, but it does not look like a ElevenLabs key, so it was not sent. If it really is one, HOAI does not know its format yet. Ask your owner to report that to HOAI.',
      'This key does not look like a key of the service it is named for, so it was not sent.'],
  ] as const) {
    for (const good of [says, 'x'.repeat(300)]) {
      r.door.reply = { body: { ok: false, reason, says: good } }
      assert.equal(await r.refused(code), good)
    }
    for (const bad of ['a\nb', 'a\u001b[2Jb', 'a\u202eb', 'a\u2028b', '', ' ', 'x'.repeat(301), `see ${PAIRING}`, `see ${r.record.hostSeed}`, `see ${TICKET}`, `see ${TOKEN}`, 5, undefined]) {
      r.door.reply = { body: { ok: false, reason, says: bad } }
      assert.equal(await r.refused(code), fallback)
    }
  }
})

test('an answer that is not the agreed shape is refused, and says the request may have gone out', async (t) => {
  const r = await rig(t)
  const good = { ok: true, status: 200, contentType: '', body: 'x', encoding: 'utf8' }
  const replies: Reply[] = [
    { raw: 'not json' }, { raw: '' }, { body: [] }, { body: { ...good, ok: 'yes' } }, { body: { ...good, status: 99 } }, { body: { ...good, status: 600 } }, { body: { ...good, status: '200' } },
    { body: { ...good, body: null } }, { body: { ...good, encoding: 'hex' } }, { body: { ...good, body: 'not base64!', encoding: 'base64' } },
    (res) => { res.writeHead(200, { 'Content-Length': 100 }); res.write('{"ok":'); setTimeout(() => res.destroy(), 20) },
    (res) => { res.destroy() },
  ]
  for (const reply of replies) {
    r.door.reply = reply
    assert.match(await r.refused('VAULT_UNAVAILABLE'), /may have reached the service/)
  }
})

test('an answer over the cap is too large, and a silent desktop times out', async (t) => {
  const r = await rig(t)
  r.door.reply = (res) => {
    res.writeHead(200)
    const chunk = Buffer.alloc(1024 * 1024, 0x20)
    let sent = 0
    const more = () => { while (!res.destroyed && sent++ < 30) if (!res.write(chunk)) return res.once('drain', more); res.end() }
    more()
  }
  assert.match(await r.refused('VAULT_KEY_ANSWER_TOO_LARGE'), /The request ran, so do not repeat it/)
  r.door.reply = () => {}
  assert.equal(await r.refused('VAULT_KEY_TIMED_OUT', {}, { keyCallDeadlineMs: 150 }), 'The request took too long. It may have reached the service.')
  r.door.reply = (res) => { res.writeHead(200); res.write('{') }
  await r.refused('VAULT_KEY_TIMED_OUT', {}, { keyCallDeadlineMs: 150 })
})

test("an answer that carries one of this process's own secrets is never passed on or saved", async (t) => {
  const r = await rig(t)
  const secrets = [PAIRING, r.record.signingSecret, r.record.hostSeed, TICKET, TOKEN]
  for (const secret of secrets) {
    for (const pad of ['', 'p'.repeat(TEXT_MAX)]) {
      const text = `${pad} ${secret}`
      r.door.reply = { body: { ok: true, status: 200, contentType: 'text/plain', body: text, encoding: 'utf8' } }
      await r.refused('VAULT_UNAVAILABLE')
      r.door.reply = { body: { ok: true, status: 200, contentType: 'text/plain', body: Buffer.from(text).toString('base64'), encoding: 'base64' } }
      await r.refused('VAULT_UNAVAILABLE')
    }
    r.door.reply = { body: { ok: true, status: 200, contentType: `text/${secret}`, body: '', encoding: 'utf8' } }
    await r.refused('VAULT_UNAVAILABLE')
  }
  assert.equal(existsSync(join(r.workspace, '.hoai')), false)
})

// ── 9. Large and binary answers ────────────────────────────────────────────

test('text up to 32 KiB and other answers up to 8 KiB are given in place, and more is saved private to the user in the agent folder', async (t) => {
  const r = await rig(t)
  const answer = (body: string | Buffer, contentType: string) => {
    r.door.reply = { body: { ok: true, status: 200, contentType, body: Buffer.isBuffer(body) ? body.toString('base64') : body, encoding: Buffer.isBuffer(body) ? 'base64' : 'utf8' } }
  }
  const small = Buffer.from([0, 255, 1])
  answer(small, 'image/png')
  assert.deepEqual(await r.call(), { ok: true, status: 200, contentType: 'image/png', bodyBase64: small.toString('base64') })
  answer('e'.repeat(TEXT_MAX), 'text/plain')
  assert.equal((await r.call()).body.length, TEXT_MAX, 'exactly the text limit')
  answer(Buffer.alloc(BINARY_MAX, 200), 'audio/mpeg')
  assert.equal(Buffer.from((await r.call()).bodyBase64, 'base64').length, BINARY_MAX, 'exactly the limit for anything else')
  assert.equal(existsSync(join(r.workspace, '.hoai')), false)
  for (const [body, type, ext] of [
    ['\u00e9'.repeat(TEXT_MAX / 2 + 1), 'text/plain', 'txt'], [`"${'j'.repeat(TEXT_MAX)}"`, 'application/json; charset=utf-8', 'json'],
    ['{}'.padEnd(TEXT_MAX + 1), 'application/problem+json', 'json'], [Buffer.alloc(BINARY_MAX + 1, 200), 'audio/mpeg', 'bin'],
  ] as const) {
    answer(body, type)
    const out = await r.call()
    const bytes = Buffer.from(body as string)
    assert.deepEqual(Object.keys(out), ['ok', 'status', 'contentType', 'path', 'bytes'])
    assert.equal(out.bytes, bytes.length)
    assert.match(out.path.slice(join(r.workspace, '.hoai', 'key-calls').length + 1), new RegExp(`^call-[0-9a-f]{16}\\.${ext}$`))
    assert.ok(readFileSync(out.path).equals(bytes))
    if (posix) {
      assert.equal(statSync(out.path).mode & 0o777, 0o600)
      assert.equal(statSync(join(r.workspace, '.hoai', 'key-calls')).mode & 0o777, 0o700)
    }
  }
})

test('a large answer is never saved through a link, and without a folder it is not returned', { skip: !posix }, async (t) => {
  const r = await rig(t)
  r.door.reply = { body: { ok: true, status: 200, contentType: '', body: 'x'.repeat(TEXT_MAX + 1), encoding: 'utf8' } }
  const outside = join(r.root, 'outside')
  mkdirSync(outside)
  symlinkSync(outside, join(r.workspace, '.hoai'))
  assert.match(await r.refused('VAULT_KEY_SAVE_FAILED'), /reached the service/)
  rmSync(join(r.workspace, '.hoai'))
  mkdirSync(join(r.workspace, '.hoai'))
  symlinkSync(outside, join(r.workspace, '.hoai', 'key-calls'))
  await r.refused('VAULT_KEY_SAVE_FAILED')
  assert.deepEqual(readdirSync(outside), [])
  assert.match(await r.refused('VAULT_KEY_TOO_LARGE_TO_RETURN', {}, { workspace: undefined }), /too large to return/)
})

test("a save first removes this tool's own files older than 7 days, and nothing else", { skip: !posix }, async (t) => {
  const r = await rig(t)
  const folder = join(r.workspace, '.hoai', 'key-calls'), day = 86_400_000
  mkdirSync(folder, { recursive: true })
  const outside = join(r.root, 'outside.txt')
  const put = (path: string, ageDays: number) => {
    writeFileSync(path, 'x')
    const at = new Date(Date.now() - ageDays * day)
    utimesSync(path, at, at)
  }
  const id = (n: number) => String(n).repeat(16)
  for (const ext of ['json', 'txt', 'bin']) put(join(folder, `call-${id(1)}.${ext}`), 7.01)
  const kept = [`call-${id(2)}.json`, 'notes.txt', `call-${id(3)}.pdf`, `call-${id(3)}.json.bak`, 'call-abc.json', `call-${'A'.repeat(16)}.json`]
  put(join(folder, kept[0]!), 6.9)
  for (const name of kept.slice(1)) put(join(folder, name), 30)
  put(outside, 30)
  const link = `call-${id(4)}.txt`
  symlinkSync(outside, join(folder, link))
  lutimesSync(join(folder, link), new Date(0), new Date(0))
  const taken = `call-${id(5)}.json`
  mkdirSync(join(folder, taken))
  utimesSync(join(folder, taken), new Date(0), new Date(0))
  const before = readdirSync(folder)

  assert.equal((await r.call()).ok, true)
  assert.deepEqual(readdirSync(folder), before, 'a call that saves nothing removes nothing')
  r.door.reply = { body: { ok: true, status: 200, contentType: '', body: 'x'.repeat(TEXT_MAX + 1), encoding: 'utf8' } }
  const saved = (await r.call()).path.slice(folder.length + 1)
  assert.deepEqual(readdirSync(folder).sort(), [...kept, link, taken, saved, '.gitignore'].sort())
  assert.equal(readFileSync(outside, 'utf8'), 'x', 'the file behind the link stands')
})

test("the folder of saved answers ignores itself in git, and a .gitignore that is there is left alone", { skip: !posix }, async (t) => {
  const r = await rig(t)
  const folder = join(r.workspace, '.hoai', 'key-calls'), ignore = join(folder, '.gitignore')
  r.door.reply = { body: { ok: true, status: 200, contentType: '', body: 'x'.repeat(TEXT_MAX + 1), encoding: 'utf8' } }
  const git = (...args: string[]) => {
    // No GIT_DIR of a hook that runs this suite, and no settings of the person who does.
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))), HOME: r.root, XDG_CONFIG_HOME: r.root }
    const run = spawnSync('git', ['-C', r.workspace, ...args], { encoding: 'utf8', env })
    assert.equal(run.status, 0, run.stderr)
    return run.stdout
  }
  git('init', '-q')
  writeFileSync(join(r.workspace, 'mine.txt'), 'x')
  await r.call()
  assert.equal(readFileSync(ignore, 'utf8'), '*\n')
  git('add', '-A')
  assert.equal(git('ls-files', '--cached'), 'mine.txt\n')
  utimesSync(ignore, new Date(0), new Date(0))
  await r.call()
  assert.ok(existsSync(ignore), 'the sweep leaves it alone however old')

  writeFileSync(ignore, 'my own\n')
  await r.call()
  assert.equal(readFileSync(ignore, 'utf8'), 'my own\n')
  rmSync(ignore)
  const outside = join(r.root, 'not-there')
  symlinkSync(outside, ignore)
  assert.equal((await r.call()).ok, true)
  assert.equal(existsSync(outside), false, 'nothing is written through a link')
})

// ── 10. The door is never asked through a proxy ────────────────────────────

test('proxy settings never carry the door request away, under node and under bun', async (t) => {
  const r = await rig(t)
  let proxied = 0
  const proxy = createServer((_req, res) => { proxied++; res.end('{}') })
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  t.after(() => { proxy.closeAllConnections(); proxy.close() })
  const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
  const script = `const { postKeyCall } = await import(${JSON.stringify(new URL('../lib/key-call.mjs', import.meta.url).href)});
    const answer = await postKeyCall({ door: { port: ${r.port}, token: ${JSON.stringify(TOKEN)} }, payload: { pad: 'p'.repeat(3000000) } });
    console.log(answer.status);`
  for (const [command, args] of [[process.execPath, ['--input-type=module', '-e', script]], ['bun', ['-e', script]]] as const) {
    const out = await new Promise<string>((resolve, reject) => {
      const child = spawn(command, args, {
        env: { ...process.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: url, http_proxy: url, ALL_PROXY: url, NO_PROXY: '', no_proxy: '' }, stdio: ['ignore', 'pipe', 'inherit'],
      })
      let text = ''
      child.stdout.on('data', (d) => { text += d })
      child.on('error', reject)
      child.on('close', () => resolve(text.trim()))
    })
    assert.equal(out, '200', command)
  }
  assert.equal(proxied, 0)
  assert.equal(r.door.seen.length, 2)
})

// ── 11. Wiring ─────────────────────────────────────────────────────────────

test('wiring: the daemon hands the tool the folder claude runs in, and the docs and guide name it', () => {
  const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  const server = read('server.ts')
  assert.match(server, /const KEY_CALL_WORKDIR = LAUNCH_CWD\n/)
  assert.match(server.split('return handleVaultTool(')[1]!.split('})')[0]!, /workspace: KEY_CALL_WORKDIR,/)
  for (const path of ['docs/vault.md', 'README.md', 'bin/bgos-agent', 'lib/capabilities.ts', 'server.ts']) assert.ok(read(path).includes('vault_key_call'), path)
})
