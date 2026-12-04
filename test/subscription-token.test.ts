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
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  applySubscriptionToken,
  canonical,
  fetchSubscriptionToken,
  openSetupTokenDelivery,
  SUBSCRIPTION_TOKEN_MARK,
  valueContext,
} from '../lib/subscription-token.mjs'
import { LANE_SUBSCRIPTION_TOKEN_MARK, laneChildEnv } from '../lib/lane-core.mjs'
import { ACCOUNT_PIN_FILE_NAME, COMPUTER_KEY_FILE_NAME, subscriptionStoreDir } from '../lib/subscription-computer-key.mjs'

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
  assert.deepEqual(r, { ok: true, token: vector.token })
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
