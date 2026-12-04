/**
 * Subscriptions: one agent's setup token, sealed by the owner's device to exactly the computers the owner
 * allowed, opened on this computer only after it verified everything itself (lib/subscription-token.mjs).
 *
 * The shared vector (test/fixtures/subscription-value-vector.json, byte for byte the app's and the server's
 * copy) holds fake keys and a fake token. Every mutant below is signed again with the vector's own owner
 * device, so it fails on the rule it breaks and never on a broken signature.
 *
 * Run: npx tsx --test test/subscription-token.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
} from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  applySubscriptionToken,
  canonical,
  fetchSubscriptionToken,
  openSetupTokenDelivery,
  keepTellingOwner,
  reportSubscriptionOutcome,
  subscriptionOutcomeBody,
  SUBSCRIPTION_TOKEN_MARK,
  valueContext,
} from '../lib/subscription-token.mjs'
import { LANE_SUBSCRIPTION_TOKEN_MARK, laneChildEnv } from '../lib/lane-core.mjs'
import { STREAM_LANE_SUBSCRIPTION_TOKEN_MARK, laneChildEnv as streamLaneChildEnv } from '../lib/stream-json-child.ts'
import {
  ACCOUNT_PIN_FILE_NAME,
  COMPUTER_KEY_FILE_NAME,
  deliveryCopyName,
  subscriptionStoreDir,
} from '../lib/subscription-computer-key.mjs'

const vector = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'subscription-value-vector.json'), 'utf8'))
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value))
const b64 = (s: string) => Buffer.from(s, 'base64url')
const ED_PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex')
const X_PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex')
const X_SPKI = Buffer.from('302a300506032b656e032100', 'hex')
const edKey = (raw: string) => createPrivateKey({ key: Buffer.concat([ED_PKCS8, b64(raw)]), format: 'der', type: 'pkcs8' })

function resign(body: any, label: string, secret = vector.deviceSecret) {
  const { signature: _drop, ...rest } = body
  return { ...rest, signature: sign(null, Buffer.from(label + canonical(rest)), edKey(secret)).toString('base64url') }
}
const resignState = (state: any, secret?: string) => resign(state, 'hoai-subscription-vault-state-v1\n', secret)
const resignRecord = (record: any, secret?: string) => resign(record, 'hoai-subscription-value-v1\n', secret)

function transport(shared: Buffer, sender: Buffer, recipient: Buffer, aad: string) {
  return Buffer.from(hkdfSync('sha256', shared, Buffer.concat([sender, recipient]), Buffer.from(aad), 32))
}
/** The value key, opened with one listed computer's secret (the same lane the module uses). */
function valueKeyOf(record: any, computer: any) {
  const wrap = record.computers.find((c: any) => c.machineId === computer.machineId)
  const privateKey = createPrivateKey({ key: Buffer.concat([X_PKCS8, b64(computer.secretKey)]), format: 'der', type: 'pkcs8' })
  const sender = b64(wrap.key.ephemeralPublic)
  const shared = diffieHellman({ privateKey, publicKey: createPublicKey({ key: Buffer.concat([X_SPKI, sender]), format: 'der', type: 'spki' }) })
  const aad = valueContext(record, 'computer', computer.machineId)
  const key = transport(shared, sender, b64(computer.publicKey), aad)
  const data = b64(wrap.key.ciphertext)
  const d = createDecipheriv('aes-256-gcm', key, b64(wrap.key.nonce))
  d.setAAD(Buffer.from(aad))
  d.setAuthTag(data.subarray(-16))
  return Buffer.concat([d.update(data.subarray(0, -16)), d.final()])
}
function sealTo(key: Buffer, bytes: Buffer, aad: string) {
  const nonce = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', key, nonce)
  c.setAAD(Buffer.from(aad))
  const body = Buffer.concat([c.update(bytes), c.final(), c.getAuthTag()])
  return { nonce: nonce.toString('base64url'), ciphertext: body.toString('base64url') }
}
function wrapFor(valueKey: Buffer, publicKey: string, aad: string) {
  const eph = generateKeyPairSync('x25519')
  const sender = eph.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)
  const recipient = b64(publicKey)
  const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: createPublicKey({ key: Buffer.concat([X_SPKI, recipient]), format: 'der', type: 'spki' }) })
  return { ephemeralPublic: sender.toString('base64url'), ...sealTo(transport(shared, sender, recipient, aad), valueKey, aad) }
}

const { studio, lab, other } = vector.computers
const keyOf = (c: any) => ({ secretKey: c.secretKey, publicKey: c.publicKey, identityPublic: c.identityPublic })
function delivery(overrides: Record<string, unknown> = {}) {
  return {
    tokenType: 'setup_token',
    subscriptionId: vector.state.subscriptions[0].id,
    state: clone(vector.state),
    accountPublic: vector.accountPublic,
    devices: [clone(vector.device)],
    record: clone(vector.record),
    ...overrides,
  }
}
const opts = (computer = studio, extra: Record<string, unknown> = {}) => ({
  assistantId: 202,
  ownerId: vector.ownerId,
  machineId: computer.machineId,
  computerKey: keyOf(computer),
  ...extra,
})

test('the shared vector opens to its token on each computer the state allowed', () => {
  const a = openSetupTokenDelivery(delivery(), opts(studio))
  assert.equal(a.ok, true)
  assert.equal((a as any).token, vector.token)
  const b = openSetupTokenDelivery(delivery(), opts(lab))
  assert.equal((b as any).token, vector.token)
})

test('mutant: a record sealed to an extra computer the state does not allow is refused', () => {
  const record = clone(vector.record)
  const key = valueKeyOf(record, studio)
  record.computers.push({ machineId: other.machineId, publicKey: other.publicKey, key: wrapFor(key, other.publicKey, valueContext(record, 'computer', other.machineId)) })
  record.computers.sort((x: any, y: any) => (x.machineId < y.machineId ? -1 : 1))
  const r = openSetupTokenDelivery(delivery({ record: resignRecord(record) }), opts(studio))
  assert.deepEqual(r, { ok: false, reason: 'not_sealed_to_listed' })
})

test('mutant: a record missing a listed computer is refused, even on the computer it does hold', () => {
  const record = clone(vector.record)
  record.computers = record.computers.filter((c: any) => c.machineId !== lab.machineId)
  const r = openSetupTokenDelivery(delivery({ record: resignRecord(record) }), opts(studio))
  assert.deepEqual(r, { ok: false, reason: 'not_sealed_to_listed' })
})

test('mutant: a record whose wrap names another public key than the state pinned is refused', () => {
  const record = clone(vector.record)
  const key = valueKeyOf(record, studio)
  const i = record.computers.findIndex((c: any) => c.machineId === lab.machineId)
  record.computers[i] = { machineId: lab.machineId, publicKey: other.publicKey, key: wrapFor(key, other.publicKey, valueContext(record, 'computer', lab.machineId)) }
  const r = openSetupTokenDelivery(delivery({ record: resignRecord(record) }), opts(studio))
  assert.deepEqual(r, { ok: false, reason: 'not_sealed_to_listed' })
})

test('mutant: an agent the state does not list, or lists on the sign in token, never gets it', () => {
  assert.deepEqual(openSetupTokenDelivery(delivery(), opts(studio, { assistantId: 303 })), { ok: false, reason: 'agent_not_listed' })
  assert.deepEqual(openSetupTokenDelivery(delivery(), opts(studio, { assistantId: 101 })), { ok: false, reason: 'agent_not_on_setup_token' })
  // The same agent on a second subscription too: the state is not one this computer acts on.
  const state = clone(vector.state)
  state.subscriptions.push({ ...clone(state.subscriptions[0]), id: '55555555-5555-4555-8555-555555555555', label: 'Second' })
  assert.deepEqual(openSetupTokenDelivery(delivery({ state: resignState(state) }), opts(studio)), { ok: false, reason: 'agent_not_listed' })
})

test('mutant: a computer the state does not list, or lists with another key, gets nothing', () => {
  // The other computer is named in the state with no key: not allowed.
  assert.deepEqual(openSetupTokenDelivery(delivery(), opts(other)), { ok: false, reason: 'computer_not_listed' })
  // This computer's own id, but the state pinned someone else's key for it.
  const state = clone(vector.state)
  const studioEntry = state.subscriptions[0].computers.find((c: any) => c.machineId === studio.machineId)
  studioEntry.key = { identityPublic: other.identityPublic, publicKey: other.publicKey }
  assert.deepEqual(openSetupTokenDelivery(delivery({ state: resignState(state) }), opts(studio)), { ok: false, reason: 'computer_not_listed' })
  // Another machine's key presented under this machine id.
  assert.deepEqual(
    openSetupTokenDelivery(delivery(), { ...opts(studio), computerKey: keyOf(lab) }),
    { ok: false, reason: 'computer_not_listed' },
  )
})

test('mutant: a state or record signed by a device the account key did not certify is refused', () => {
  const rogue = generateKeyPairSync('ed25519')
  const rogueSeed = rogue.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('base64url')
  const rogueDevice = {
    ...clone(vector.device),
    id: '66666666-6666-4666-8666-666666666666',
    signingPublic: rogue.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url'),
  }
  const state = resignState({ ...clone(vector.state), signerDeviceId: rogueDevice.id }, rogueSeed)
  assert.deepEqual(
    openSetupTokenDelivery(delivery({ state, devices: [clone(vector.device), rogueDevice] }), opts(studio)),
    { ok: false, reason: 'state_signature' },
  )
  const record = resignRecord({ ...clone(vector.record), signerDeviceId: rogueDevice.id }, rogueSeed)
  assert.deepEqual(
    openSetupTokenDelivery(delivery({ record, devices: [clone(vector.device), rogueDevice] }), opts(studio)),
    { ok: false, reason: 'record_signature' },
  )
  // The certified device itself, revoked or acting as an agent device, signs nothing here.
  assert.deepEqual(
    openSetupTokenDelivery(delivery({ devices: [{ ...clone(vector.device), revokedAt: '2026-01-01T00:00:00.000Z' }] }), opts(studio)),
    { ok: false, reason: 'state_signature' },
  )
  // A changed field with the old signature.
  const tampered = clone(vector.state)
  tampered.subscriptions[0].agents[0].tokenType = 'setup_token'
  assert.deepEqual(openSetupTokenDelivery(delivery({ state: tampered }), opts(studio)), { ok: false, reason: 'state_signature' })
})

test('mutant: an account key other than the pinned one is refused before anything is opened', () => {
  const other32 = randomBytes(32).toString('base64url')
  assert.deepEqual(
    openSetupTokenDelivery(delivery(), opts(studio, { pinnedAccountPublic: other32 })),
    { ok: false, reason: 'account_key_changed' },
  )
  assert.deepEqual(openSetupTokenDelivery(delivery(), opts(studio, { ownerId: 'user_someoneElse' })), { ok: false, reason: 'state_not_owner' })
})

test('mutant: a value that is not sealed (a plain field) is never accepted as a token', () => {
  const record = clone(vector.record)
  record.sealed = { nonce: record.sealed.nonce, ciphertext: Buffer.from(vector.token).toString('base64url') }
  const r = openSetupTokenDelivery(delivery({ record: resignRecord(record) }), opts(studio))
  assert.deepEqual(r, { ok: false, reason: 'open_failed' })
  // A plain value beside the sealed one, signed: the record's keys are exact, so it is refused whole.
  const plain = { ...clone(vector.record), value: vector.token }
  assert.deepEqual(openSetupTokenDelivery(delivery({ record: resignRecord(plain) }), opts(studio)), { ok: false, reason: 'record_shape' })
})

test('applySubscriptionToken: the token replaces every other login variable in the child env and leaves the config folder', () => {
  const env: Record<string, string> = {
    PATH: '/usr/bin',
    CLAUDE_CONFIG_DIR: '/agents/a/.claude-a',
    ANTHROPIC_API_KEY: 'fixture-metered',
    ANTHROPIC_AUTH_TOKEN: 'fixture-auth',
    CLAUDE_CODE_OAUTH_TOKEN: 'fixture-older-token',
  }
  applySubscriptionToken(env, vector.token, 'darwin')
  assert.deepEqual(env, {
    PATH: '/usr/bin',
    CLAUDE_CONFIG_DIR: '/agents/a/.claude-a',
    CLAUDE_CODE_OAUTH_TOKEN: vector.token,
    [SUBSCRIPTION_TOKEN_MARK]: '1',
  })
  const untouched = { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'fixture-metered' }
  assert.deepEqual(applySubscriptionToken({ ...untouched }, null, 'darwin'), untouched)
  assert.deepEqual(applySubscriptionToken({ ...untouched }, 'short', 'darwin'), untouched, 'a value of the wrong shape is never set')
  const win: Record<string, string> = { Anthropic_Api_Key: 'x', Path: 'C:\\x' }
  applySubscriptionToken(win, vector.token, 'win32')
  assert.deepEqual(win, { Path: 'C:\\x', CLAUDE_CODE_OAUTH_TOKEN: vector.token, [SUBSCRIPTION_TOKEN_MARK]: '1' })
})

test("a person's lane that inherits the agent's login never carries the owner's subscription setup token", () => {
  assert.equal(SUBSCRIPTION_TOKEN_MARK, LANE_SUBSCRIPTION_TOKEN_MARK, 'the launcher and the lane read one mark')
  const lane = (ownerEnv: Record<string, string>) =>
    laneChildEnv({
      ownerEnv,
      login: { mode: 'inherit' },
      assistantId: '202',
      userId: 'user_made_up',
      workDir: '/tmp/w',
      laneDir: '/tmp/l',
      stateDir: '/tmp/s',
      backendUrl: 'http://127.0.0.1:9/api/v1',
    })
  const agentEnv = applySubscriptionToken({ PATH: '/usr/bin', CLAUDE_CONFIG_DIR: '/agents/a/.claude-a' }, vector.token, 'darwin')
  const shared = lane(agentEnv)
  assert.equal(shared.CLAUDE_CODE_OAUTH_TOKEN, undefined)
  assert.equal(shared.CLAUDE_CONFIG_DIR, '/agents/a/.claude-a', 'the lane keeps the config folder and signs in there')
  assert.ok(!JSON.stringify(shared).includes(vector.token))
  // Control: a token the owner set up himself (no mark) is inherited byte for byte, as before.
  assert.equal(lane({ PATH: '/usr/bin', CLAUDE_CODE_OAUTH_TOKEN: vector.token }).CLAUDE_CODE_OAUTH_TOKEN, vector.token)
})

// -- The fetch, the store and the pin, on a temp home ----------------------------------------------------

function homeFor(computer: any, { assistantId = 202 } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'sub-token-'))
  const write = (file: string, text: string, mode = 0o600) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text, { mode })
  }
  write(join(home, '.bgos-agent', 'watcher', 'credentials.json'), JSON.stringify({
    pairingId: 7, token: ['fixture', 'watcher', 'pairing'].join('-'), backendUrl: 'http://127.0.0.1:9', machineId: computer.machineId,
  }))
  write(join(home, '.bgos-agent', `credentials-${assistantId}.json`), JSON.stringify({
    assistantId, userId: vector.ownerId, pairingId: 8, backendUrl: 'http://127.0.0.1:9',
  }))
  const store = subscriptionStoreDir(home)
  mkdirSync(store, { recursive: true, mode: 0o700 })
  chmodSync(store, 0o700)
  write(join(store, COMPUTER_KEY_FILE_NAME), JSON.stringify({
    version: 1,
    machineId: computer.machineId,
    identitySeed: Buffer.concat([ED_PKCS8, b64(computer.identitySecret)]).toString('base64url'),
    identityPublic: computer.identityPublic,
    secretKey: computer.secretKey,
    publicKey: computer.publicKey,
    createdAt: '2026-01-01T00:00:00.000Z',
  }))
  return home
}
const answer = (status: number, body: unknown) => async () => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) })

test('fetch: a verified delivery gives the token and pins the account key on first use only', async (t) => {
  const home = homeFor(studio)
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const seen: any[] = []
  const fetchImpl = async (url: string, init: any) => {
    seen.push({ url, pairing: init.headers['X-BGOS-Pairing'] })
    return answer(200, delivery())()
  }
  const r = await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl })
  assert.deepEqual(r, { ok: true, token: vector.token, source: 'fresh' })
  assert.equal(seen[0].url, 'http://127.0.0.1:9/api/v1/vault/subscriptions/delivery/202')
  assert.equal(seen[0].pairing, 'fixture-watcher-pairing', 'the watcher pairing, never the agent own')
  const pin = JSON.parse(readFileSync(join(subscriptionStoreDir(home), ACCOUNT_PIN_FILE_NAME), 'utf8'))
  assert.equal(pin.accountPublic, vector.accountPublic)
  assert.equal(statSync(join(subscriptionStoreDir(home), ACCOUNT_PIN_FILE_NAME)).mode & 0o777, 0o600)
  // The pin is never replaced: another account key pinned first refuses the same, valid delivery.
  writeFileSync(join(subscriptionStoreDir(home), ACCOUNT_PIN_FILE_NAME), JSON.stringify({ version: 1, ownerId: vector.ownerId, accountPublic: randomBytes(32).toString('base64url') }), { mode: 0o600 })
  assert.deepEqual(await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl }), { ok: false, reason: 'account_key_changed' })
})

test('fetch: off (404), unreachable, a server refusal and the sign in type all leave no token', async (t) => {
  const home = homeFor(studio)
  t.after(() => rmSync(home, { recursive: true, force: true }))
  assert.deepEqual(await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl: answer(404, { message: 'Not Found' }) }), { ok: false, reason: 'off' })
  assert.deepEqual(await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl: async () => { throw new Error('ECONNREFUSED') } }), { ok: false, reason: 'unreachable' })
  for (const code of ['value_stale', 'no_setup_token', 'computer_not_allowed', 'not_signed_in'])
    assert.deepEqual(await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl: answer(409, { code }) }), { ok: false, reason: code })
  assert.deepEqual(await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl: answer(409, { code: 'made_up' }) }), { ok: false, reason: 'refused' })
  assert.deepEqual(await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl: answer(200, { tokenType: 'sign_in', subscriptionId: 'x', accountId: null }) }), { ok: false, reason: 'sign_in' })
  assert.deepEqual(await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl: answer(200, { tokenType: null }) }), { ok: false, reason: 'none' })
})

test('fetch: no computer key means no request at all; an exposed store is refused before any key is read', async (t) => {
  const home = homeFor(studio)
  t.after(() => rmSync(home, { recursive: true, force: true }))
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return answer(200, delivery())()
  }
  chmodSync(subscriptionStoreDir(home), 0o755)
  assert.deepEqual(await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl }), { ok: false, reason: 'store_exposed' })
  chmodSync(subscriptionStoreDir(home), 0o700)
  chmodSync(join(subscriptionStoreDir(home), COMPUTER_KEY_FILE_NAME), 0o644)
  assert.deepEqual(await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl }), { ok: false, reason: 'store_exposed' })
  rmSync(join(subscriptionStoreDir(home), COMPUTER_KEY_FILE_NAME))
  assert.deepEqual(await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl }), { ok: false, reason: 'no_computer_key' })
  assert.deepEqual(await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl, platform: 'win32' }), { ok: false, reason: 'windows_store_owed' })
  assert.equal(calls, 0)
})

test('fetch: the key file of another computer id is refused', async (t) => {
  const home = homeFor(studio)
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const creds = join(home, '.bgos-agent', 'watcher', 'credentials.json')
  writeFileSync(creds, JSON.stringify({ ...JSON.parse(readFileSync(creds, 'utf8')), machineId: lab.machineId }))
  assert.deepEqual(await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl: answer(200, delivery()) }), { ok: false, reason: 'store_other_computer' })
})

/** Every file under a folder, as text. */
function allText(dir: string): string {
  let out = ''
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, name.name)
    if (name.isDirectory()) out += allText(path)
    else if (name.isFile()) out += `\n${path}\n` + readFileSync(path).toString('utf8')
  }
  return out
}
/** Every form the masks look for, so a file scan cannot miss an encoded copy. */
function forms(token: string) {
  const bytes = Buffer.from(token)
  return [token, bytes.toString('base64'), bytes.toString('base64url'), encodeURIComponent(token), bytes.toString('hex')]
}

async function supervise(home: string, fetchImpl: any, env: Record<string, string>) {
  const cwd = join(home, 'work')
  mkdirSync(cwd, { recursive: true })
  writeFileSync(join(cwd, '.bgos-agent-id'), '202')
  mkdirSync(join(home, '.bgos-agent', '202'), { recursive: true })
  const launches: any[] = []
  const printed: string[] = []
  const { superviseClaude } = await import('../bin/hoai-core.mjs')
  const { EventEmitter } = await import('node:events')
  const exit = await superviseClaude(['--dangerously-skip-permissions'], {
    platform: 'darwin',
    home,
    cwd,
    scriptDir: join(home, 'plugin', 'bin'),
    env,
    hasExpect: false,
    probeIdentityFlag: () => null,
    pidAlive: () => false,
    pidProcess: () => null,
    listProcesses: () => [],
    fetchImpl,
    print: (line: string) => printed.push(line),
    writeErr: (line: string) => printed.push(line),
    spawnImpl: (file: string, args: string[], spawnOpts: any) => {
      launches.push({ file, args, env: { ...spawnOpts.env } })
      const fake = new EventEmitter()
      setImmediate(() => fake.emit('exit', 0, null))
      return fake
    },
  } as never)
  return { exit, launches, printed, cwd }
}

test('launcher: the child env holds the token (positive control) and nothing the launcher writes, prints or keeps does', async (t) => {
  const home = homeFor(studio)
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const fetchImpl = async (url: string, init: any) => {
    if (String(url).endsWith('/vault/subscriptions/delivery/202')) return answer(200, delivery())()
    throw new Error('no other network in this fixture')
  }
  const env: Record<string, string> = { BGOS_ASSISTANT_ID: '202', PATH: '/usr/bin', CLAUDE_CONFIG_DIR: join(home, 'own-config'), ANTHROPIC_API_KEY: 'fixture-metered' }
  const before = { ...env }
  const run = await supervise(home, fetchImpl, env)
  assert.equal(run.exit, 0)
  assert.equal(run.launches.length, 1)
  const child = run.launches[0].env
  assert.equal(child.CLAUDE_CODE_OAUTH_TOKEN, vector.token, 'positive control: the one child gets the token')
  assert.equal(child.CLAUDE_CONFIG_DIR, join(home, 'own-config'), 'the agent keeps its own config folder')
  assert.equal('ANTHROPIC_API_KEY' in child, false, 'no metered key beside the subscription token')
  assert.deepEqual(env, before, "the launcher's own env never holds it, so launchEnv, the recipe and the status never can")
  assert.ok(run.printed.some((l) => l.includes("subscription's setup token")))
  const said = run.printed.join('\n') + run.launches.map((l: any) => l.args.join(' ')).join('\n')
  const written = allText(home)
  for (const form of forms(vector.token)) {
    assert.equal(said.includes(form), false, 'no printed line and no argv holds it')
    assert.equal(written.includes(form), false, 'no file under the home (launch.json, the recipe, the status, the store) holds it')
  }
  // The scan reads the files the launcher keeps: they exist, so the negative above looked at something.
  assert.match(written, /launch/)
})

test('launcher: a 404 (switch off) or no network leaves the launch exactly as before', async (t) => {
  for (const fetchImpl of [answer(404, { message: 'Not Found' }), async () => { throw new Error('offline') }]) {
    const home = homeFor(studio)
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const env: Record<string, string> = { BGOS_ASSISTANT_ID: '202', PATH: '/usr/bin', ANTHROPIC_API_KEY: 'fixture-metered' }
    const run = await supervise(home, fetchImpl, env)
    const child = run.launches[0].env
    assert.equal('CLAUDE_CODE_OAUTH_TOKEN' in child, false)
    assert.equal(child.ANTHROPIC_API_KEY, 'fixture-metered', 'the agent own login as today')
  }
})

test('launcher: a delivery that fails a check starts the agent on its own login and names only the reason', async (t) => {
  const home = homeFor(studio)
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const record = clone(vector.record)
  record.computers = record.computers.filter((c: any) => c.machineId !== lab.machineId)
  const run = await supervise(home, answer(200, delivery({ record: resignRecord(record) })), { BGOS_ASSISTANT_ID: '202', PATH: '/usr/bin' })
  assert.equal('CLAUDE_CODE_OAUTH_TOKEN' in run.launches[0].env, false)
  assert.ok(run.printed.some((l) => l.includes('not_sealed_to_listed')))
})

// -- This computer's OWN keys: both halves must match the state's pin ----------------------------------

test("mutant: the state pins this machine id with this computer's X25519 key but another identity, or the reverse", () => {
  const withKey = (key: { identityPublic: string; publicKey: string }) => {
    const state = clone(vector.state)
    state.subscriptions[0].computers.find((c: any) => c.machineId === studio.machineId).key = key
    return delivery({ state: resignState(state) })
  }
  // Control: the state's own pin for this computer opens.
  assert.equal(openSetupTokenDelivery(withKey({ identityPublic: studio.identityPublic, publicKey: studio.publicKey }), opts(studio)).ok, true)
  assert.deepEqual(
    openSetupTokenDelivery(withKey({ identityPublic: other.identityPublic, publicKey: studio.publicKey }), opts(studio)),
    { ok: false, reason: 'computer_not_listed' },
    'another identity beside this computer key',
  )
  assert.deepEqual(
    openSetupTokenDelivery(withKey({ identityPublic: studio.identityPublic, publicKey: other.publicKey }), opts(studio)),
    { ok: false, reason: 'computer_not_listed' },
    "this computer's identity beside another key",
  )
})

// -- Group, thread and aside lanes: never the owner's subscription token ------------------------------

test('a group, thread or aside lane never carries the owner subscription setup token', () => {
  assert.equal(STREAM_LANE_SUBSCRIPTION_TOKEN_MARK, SUBSCRIPTION_TOKEN_MARK, 'the launcher and the stream lanes read one mark')
  const agentEnv = applySubscriptionToken({ PATH: '/usr/bin', CLAUDE_CONFIG_DIR: '/agents/a/.claude-a' }, vector.token, 'darwin')
  const lane = streamLaneChildEnv(agentEnv)
  assert.equal(lane.CLAUDE_CODE_OAUTH_TOKEN, undefined)
  assert.equal(lane.CLAUDE_CONFIG_DIR, '/agents/a/.claude-a', 'the lane keeps the config folder')
  assert.ok(!JSON.stringify(lane).includes(vector.token))
  // Control: a token the owner exported himself (no mark) is passed as before.
  assert.equal(streamLaneChildEnv({ CLAUDE_CODE_OAUTH_TOKEN: vector.token }).CLAUDE_CODE_OAUTH_TOKEN, vector.token)
})

// -- The offline copy -----------------------------------------------------------------------------------

test('offline: the last verified delivery is kept sealed and used when the server cannot be reached', async (t) => {
  const home = homeFor(studio)
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const copyPath = join(subscriptionStoreDir(home), deliveryCopyName(202))
  // Before any verified delivery there is no copy: offline is the agent's own login.
  assert.deepEqual(await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl: async () => { throw new Error('offline') } }), { ok: false, reason: 'unreachable' })
  assert.deepEqual(await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl: answer(200, delivery()) }), { ok: true, token: vector.token, source: 'fresh' })
  assert.equal(statSync(copyPath).mode & 0o777, 0o600)
  const kept = readFileSync(copyPath, 'utf8')
  for (const form of forms(vector.token)) assert.equal(kept.includes(form), false, 'the copy is sealed, never the token')
  assert.match(kept, /"ciphertext"/, 'positive control: the copy holds the sealed record')
  for (const down of [async () => { throw new Error('ECONNREFUSED') }, answer(503, { message: 'down' }), answer(500, {})])
    assert.deepEqual(await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl: down }), { ok: true, token: vector.token, source: 'offline_copy' })
})

test('offline: a tampered copy is refused and forgotten; a 409 or a 404 forgets the copy', async (t) => {
  const offline = async () => { throw new Error('offline') }
  for (const forget of [answer(409, { code: 'value_stale' }), answer(404, { message: 'Not Found' }), answer(200, { tokenType: 'sign_in', subscriptionId: 'x', accountId: null })]) {
    const home = homeFor(studio)
    t.after(() => rmSync(home, { recursive: true, force: true }))
    await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl: answer(200, delivery()) })
    assert.equal(existsSync(join(subscriptionStoreDir(home), deliveryCopyName(202))), true, 'positive control: a copy was kept')
    assert.equal((await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl: forget })).ok, false)
    assert.equal(existsSync(join(subscriptionStoreDir(home), deliveryCopyName(202))), false)
    assert.deepEqual(await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl: offline }), { ok: false, reason: 'unreachable' })
  }
  const home = homeFor(studio)
  t.after(() => rmSync(home, { recursive: true, force: true }))
  await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl: answer(200, delivery()) })
  const copyPath = join(subscriptionStoreDir(home), deliveryCopyName(202))
  const copy = JSON.parse(readFileSync(copyPath, 'utf8'))
  // Tamper: put agent 202 on the sign in token in the kept state, keeping its old signature.
  copy.state.subscriptions[0].agents = [{ assistantId: 101, tokenType: 'sign_in' }, { assistantId: 202, tokenType: 'sign_in' }]
  writeFileSync(copyPath, JSON.stringify(copy), { mode: 0o600 })
  assert.deepEqual(await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl: offline }), { ok: false, reason: 'unreachable' })
  assert.equal(existsSync(copyPath), false, 'a copy that fails a check is forgotten')
})

test('offline: the copy is checked under the account key pinned when it was kept, never pinned anew', async (t) => {
  const home = homeFor(studio)
  t.after(() => rmSync(home, { recursive: true, force: true }))
  await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl: answer(200, delivery()) })
  rmSync(join(subscriptionStoreDir(home), ACCOUNT_PIN_FILE_NAME))
  assert.deepEqual(await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl: async () => { throw new Error('offline') } }), { ok: false, reason: 'unreachable' })
  assert.equal(existsSync(join(subscriptionStoreDir(home), ACCOUNT_PIN_FILE_NAME)), false)
})

test('offline: a refusal from a reached server (401, 403, 400, any 4xx) forgets the copy; only 408 and 429 keep and use it', async (t) => {
  const offline = async () => { throw new Error('offline') }
  for (const status of [401, 403, 400, 410]) {
    const home = homeFor(studio)
    t.after(() => rmSync(home, { recursive: true, force: true }))
    await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl: answer(200, delivery()) })
    const copyPath = join(subscriptionStoreDir(home), deliveryCopyName(202))
    assert.equal(existsSync(copyPath), true, 'positive control: a copy was kept')
    assert.deepEqual(await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl: answer(status, { message: 'no' }) }), { ok: false, reason: 'refused' })
    assert.equal(existsSync(copyPath), false, `${status} forgets the copy`)
    // A revoked pairing never opens the token offline afterwards.
    assert.deepEqual(await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl: offline }), { ok: false, reason: 'unreachable' })
  }
  for (const status of [408, 429]) {
    const home = homeFor(studio)
    t.after(() => rmSync(home, { recursive: true, force: true }))
    await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl: answer(200, delivery()) })
    assert.deepEqual(await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl: answer(status, {}) }), { ok: true, token: vector.token, source: 'offline_copy' })
    assert.equal(existsSync(join(subscriptionStoreDir(home), deliveryCopyName(202))), true, `${status} keeps the copy`)
  }
})

test('offline: a copy re-signed whole under ANOTHER account key is refused under the pinned key', async (t) => {
  const home = homeFor(studio)
  t.after(() => rmSync(home, { recursive: true, force: true }))
  await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl: answer(200, delivery()) })
  const copyPath = join(subscriptionStoreDir(home), deliveryCopyName(202))
  // A complete, self consistent chain under a new account: a new account key
  // certifies a new device, which signs the state and the record again.
  const account = generateKeyPairSync('ed25519')
  const deviceKeys = generateKeyPairSync('ed25519')
  const raw = (k: any) => k.export({ format: 'der', type: 'spki' }).subarray(-32)
  const seed = (k: any) => k.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('base64url')
  const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
  const framed = (...fields: (string | Buffer)[]) => Buffer.concat(fields.flatMap((f) => { const b = Buffer.from(f); return [u32(b.length), b] }))
  const device = {
    id: '99999999-9999-4999-8999-999999999999',
    signingPublic: raw(deviceKeys.publicKey).toString('base64url'),
    platform: 'electron',
    role: 'desktop',
    createdAt: '2026-12-01T11:00:00.000Z',
    revokedAt: null,
  } as any
  device.certificate = sign(null, framed('bgos-device-cert-v1', device.id, raw(deviceKeys.publicKey), device.platform, device.role, device.createdAt), account.privateKey).toString('base64url')
  const copy = JSON.parse(readFileSync(copyPath, 'utf8'))
  copy.accountPublic = raw(account.publicKey).toString('base64url')
  copy.devices = [device]
  copy.state = resignState({ ...copy.state, signerDeviceId: device.id }, seed(deviceKeys.privateKey))
  copy.record = resignRecord(
    { ...copy.record, signerDeviceId: device.id, devices: [{ deviceId: device.id, key: copy.record.devices[0].key }] },
    seed(deviceKeys.privateKey),
  )
  // Control: the forged chain is whole: it opens when no account key is pinned.
  assert.equal(
    openSetupTokenDelivery(copy, { ...opts(studio), pinnedAccountPublic: null }).ok,
    true,
    'positive control: the chain under the other account is valid on its own',
  )
  writeFileSync(copyPath, JSON.stringify(copy), { mode: 0o600 })
  assert.deepEqual(await fetchSubscriptionToken({ home, assistantId: 202, fetchImpl: async () => { throw new Error('offline') } }), { ok: false, reason: 'unreachable' })
  assert.equal(existsSync(copyPath), false, 'the forged copy is forgotten')
})

// -- The owner is told ----------------------------------------------------------------------------------

test('outcome: what the owner is told for each start, exact keys, never the token', () => {
  assert.deepEqual(subscriptionOutcomeBody({ ok: true, source: 'fresh' }), { outcome: 'opened' })
  assert.deepEqual(subscriptionOutcomeBody({ ok: true, source: 'offline_copy' }), { outcome: 'offline_copy', code: 'unreachable' })
  for (const code of ['not_signed_in', 'computer_not_allowed', 'no_setup_token', 'value_stale', 'unreachable', 'refused'])
    assert.deepEqual(subscriptionOutcomeBody({ ok: false, reason: code }), { outcome: 'own_login', code })
  for (const reason of ['computer_not_listed', 'record_signature', 'account_key_changed', 'store_exposed', 'open_failed', 'failed'])
    assert.deepEqual(subscriptionOutcomeBody({ ok: false, reason }), { outcome: 'own_login', code: 'check_failed' })
  for (const reason of ['off', 'none', 'sign_in', 'no_watcher', 'no_computer_key', 'windows_store_owed'])
    assert.equal(subscriptionOutcomeBody({ ok: false, reason }), null, `${reason} is quiet`)
})

test('outcome: posted with the watcher pairing to the delivery route; any failure is swallowed', async (t) => {
  const home = homeFor(studio)
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const seen: any[] = []
  const ok = async (url: string, init: any) => {
    seen.push({ url, init })
    return { ok: true, status: 201, text: async () => '{}' }
  }
  assert.equal(await reportSubscriptionOutcome({ home, assistantId: 202, result: { ok: false, reason: 'value_stale' }, fetchImpl: ok }), true)
  assert.equal(seen[0].url, 'http://127.0.0.1:9/api/v1/vault/subscriptions/delivery/202/outcome')
  assert.equal(seen[0].init.method, 'POST')
  assert.equal(seen[0].init.headers['X-BGOS-Pairing'], 'fixture-watcher-pairing')
  assert.deepEqual(JSON.parse(seen[0].init.body), { outcome: 'own_login', code: 'value_stale' })
  // A token never rides it, even when the caller hands one in.
  await reportSubscriptionOutcome({ home, assistantId: 202, result: { ok: true, token: vector.token, source: 'fresh' } as any, fetchImpl: ok })
  assert.deepEqual(JSON.parse(seen[1].init.body), { outcome: 'opened' })
  for (const form of forms(vector.token)) assert.equal(seen.map((s) => s.init.body).join('\n').includes(form), false)
  // Quiet: nothing is asked.
  assert.equal(await reportSubscriptionOutcome({ home, assistantId: 202, result: { ok: false, reason: 'off' }, fetchImpl: ok }), false)
  assert.equal(seen.length, 2)
  // A 404 (switch off) and a failure are swallowed, never thrown.
  assert.equal(await reportSubscriptionOutcome({ home, assistantId: 202, result: { ok: false, reason: 'refused' }, fetchImpl: answer(404, {}) }), false)
  assert.equal(await reportSubscriptionOutcome({ home, assistantId: 202, result: { ok: false, reason: 'refused' }, fetchImpl: async () => { throw new Error('down') } }), false)
})

test('launcher: each start tells the owner what it used, without holding the launch', async (t) => {
  const home = homeFor(studio)
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const outcomes: any[] = []
  const fetchImpl = async (url: string, init: any) => {
    if (String(url).endsWith('/outcome')) {
      outcomes.push(JSON.parse(init.body))
      return { ok: true, status: 201, text: async () => '{}' }
    }
    if (String(url).endsWith('/vault/subscriptions/delivery/202')) return answer(409, { code: 'computer_not_allowed' })()
    throw new Error('no other network in this fixture')
  }
  const run = await supervise(home, fetchImpl, { BGOS_ASSISTANT_ID: '202', PATH: '/usr/bin' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal('CLAUDE_CODE_OAUTH_TOKEN' in run.launches[0].env, false)
  assert.deepEqual(outcomes, [{ outcome: 'own_login', code: 'computer_not_allowed' }])
})

test('outcome: a start that could not reach the server keeps telling the owner until it can; a 404 or a newer start stops it', async (t) => {
  const home = homeFor(studio)
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const timers: (() => void)[] = []
  const setTimer = ((fn: () => void) => {
    timers.push(fn)
    return { unref() {} }
  }) as any
  const flush = async () => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
  }
  // The server is down twice, then answers: the words arrive on the third try.
  let calls = 0
  const downThenUp = async () => {
    calls += 1
    if (calls < 3) throw new Error('down')
    return { ok: true, status: 201, text: async () => '{}' }
  }
  keepTellingOwner({
    params: { home, assistantId: 202, result: { ok: true, source: 'offline_copy' } as any, fetchImpl: downThenUp },
    setTimer,
    clearTimer: () => {},
  })
  await flush()
  assert.equal(calls, 1)
  timers.shift()!()
  await flush()
  timers.shift()!()
  await flush()
  assert.equal(calls, 3)
  assert.equal(timers.length, 0, 'sent: no more tries')
  // A 5xx keeps trying; a 404 (the switch off) stops at once.
  let fiveCalls = 0
  keepTellingOwner({
    params: {
      home,
      assistantId: 202,
      result: { ok: false, reason: 'value_stale' },
      fetchImpl: async () => (fiveCalls++, { ok: false, status: 503, text: async () => '' }),
    },
    setTimer,
    clearTimer: () => {},
  })
  await flush()
  assert.equal(timers.length, 1)
  timers.length = 0
  keepTellingOwner({
    params: { home, assistantId: 202, result: { ok: false, reason: 'value_stale' }, fetchImpl: answer(404, {}) },
    setTimer,
    clearTimer: () => {},
  })
  await flush()
  assert.equal(timers.length, 0)
  // A newer start stops the old one's retries.
  let stale = 0
  const stop = keepTellingOwner({
    params: { home, assistantId: 202, result: { ok: false, reason: 'refused' }, fetchImpl: async () => (stale++, Promise.reject(new Error('down'))) },
    setTimer,
    clearTimer: () => {},
  })
  await flush()
  stop()
  for (const fn of timers.splice(0)) fn()
  await flush()
  assert.equal(stale, 1)
  // A quiet launch asks nothing.
  let quiet = 0
  keepTellingOwner({
    params: { home, assistantId: 202, result: { ok: false, reason: 'off' }, fetchImpl: async () => (quiet++, { ok: true, status: 201 }) },
    setTimer,
  })
  await flush()
  assert.equal(quiet, 0)
})
