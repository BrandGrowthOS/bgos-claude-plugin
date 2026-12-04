/**
 * Subscriptions: this computer's key, in its protected store, and the offer the watcher posts
 * (lib/subscription-computer-key.mjs). Temp homes only; no real credential file is read.
 *
 * Run: npx tsx --test test/subscription-computer-key.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPublicKey, verify } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  COMPUTER_KEY_FILE_NAME,
  COMPUTER_KEY_OFFER_PATH,
  COMPUTER_KEY_PUBLIC_FILE_NAME,
  checkAccountPin,
  computerKeyPublicRecord,
  computerKeyOffer,
  computerKeyProofText,
  loadOrCreateComputerKey,
  machineOwner,
  offerAtStart,
  offerComputerKey,
  readComputerKey,
  subscriptionStoreDir,
  x25519PublicOf,
} from '../lib/subscription-computer-key.mjs'
import { WATCHER_BUNDLE_FILES } from '../lib/watcher-bundle.mjs'

const MACHINE = 'fixture-machine-0001'
const tempHome = (t: any) => {
  const home = mkdtempSync(join(tmpdir(), 'sub-key-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
}

test('the key is made once, in a 0700 folder and a 0600 file, and read back the same', (t) => {
  const home = tempHome(t)
  const made = loadOrCreateComputerKey(home, MACHINE)
  assert.equal(statSync(subscriptionStoreDir(home)).mode & 0o777, 0o700)
  assert.equal(statSync(join(subscriptionStoreDir(home), COMPUTER_KEY_FILE_NAME)).mode & 0o777, 0o600)
  assert.equal(x25519PublicOf(made.secretKey), made.publicKey)
  assert.deepEqual(loadOrCreateComputerKey(home, MACHINE), made, 'the second start reuses it')
  assert.deepEqual(readComputerKey(home, MACHINE), made)
})

test('a loose folder or file, a damaged record, another computer id and Windows are refused', (t) => {
  const home = tempHome(t)
  loadOrCreateComputerKey(home, MACHINE)
  const dir = subscriptionStoreDir(home)
  chmodSync(dir, 0o750)
  assert.throws(() => readComputerKey(home, MACHINE), { code: 'store_exposed' })
  chmodSync(dir, 0o700)
  chmodSync(join(dir, COMPUTER_KEY_FILE_NAME), 0o640)
  assert.throws(() => readComputerKey(home, MACHINE), { code: 'store_exposed' })
  chmodSync(join(dir, COMPUTER_KEY_FILE_NAME), 0o600)
  assert.throws(() => readComputerKey(home, 'fixture-machine-0002'), { code: 'store_other_computer' })
  assert.throws(() => readComputerKey(home, MACHINE, { platform: 'win32' }), { code: 'windows_store_owed' })
  // A record whose public key is not its private key's.
  const record = JSON.parse(readFileSync(join(dir, COMPUTER_KEY_FILE_NAME), 'utf8'))
  writeFileSync(join(dir, COMPUTER_KEY_FILE_NAME), JSON.stringify({ ...record, publicKey: x25519PublicOf(Buffer.alloc(32, 7).toString('base64url')) }), { mode: 0o600 })
  assert.throws(() => readComputerKey(home, MACHINE), { code: 'store_damaged' })
})

test('the offer carries public halves only, and its proof verifies under the offered identity', (t) => {
  const home = tempHome(t)
  const record = loadOrCreateComputerKey(home, MACHINE)
  const offer = computerKeyOffer(record, 'user_fixtureOwner')
  assert.deepEqual(Object.keys(offer).sort(), ['identityPublic', 'keySignature', 'publicKey'])
  const text = JSON.stringify(offer)
  assert.equal(text.includes(record.secretKey), false)
  assert.equal(text.includes(record.identitySeed), false)
  const identity = createPublicKey({ key: Buffer.from(offer.identityPublic, 'base64url'), format: 'der', type: 'spki' })
  assert.equal(
    verify(null, Buffer.from(computerKeyProofText('user_fixtureOwner', MACHINE, record.publicKey)), identity, Buffer.from(offer.keySignature, 'base64url')),
    true,
  )
  assert.equal(computerKeyProofText('o', 'm', 'k'), '["hoai-subscription-computer-key-v1","o","m","k"]')
})

test('offer: a 404 is the switch off and quiet; the watcher posts with its own client at its start', async (t) => {
  const home = tempHome(t)
  const record = loadOrCreateComputerKey(home, MACHINE)
  const posts: any[] = []
  const client = (status: number, json: unknown = null) => ({
    post: async (path: string, body: unknown) => {
      posts.push({ path, body })
      return { ok: status === 200, status, json }
    },
  })
  assert.equal(await offerComputerKey({ client: client(404), record, ownerId: 'user_fixtureOwner' }), 'off')
  assert.equal(await offerComputerKey({ client: client(200, { ok: true, pinned: false }), record, ownerId: 'user_fixtureOwner' }), 'offered')
  assert.equal(await offerComputerKey({ client: client(200, { ok: true, pinned: true }), record, ownerId: 'user_fixtureOwner' }), 'pinned')
  assert.equal(await offerComputerKey({ client: client(500), record, ownerId: 'user_fixtureOwner' }), 'failed')
  assert.equal(posts[0].path, COMPUTER_KEY_OFFER_PATH)

  // At start: the one owner of this computer's agents on this backend; none or two owners, no offer.
  const start = tempHome(t)
  const agentDir = join(start, '.bgos-agent')
  mkdirSync(agentDir, { recursive: true })
  const credentials = { backendUrl: 'http://127.0.0.1:9', machineId: MACHINE, token: 'fixture' }
  posts.length = 0
  assert.equal(await offerAtStart({ home: start, credentials, client: client(200, { ok: true }) }), 'no_owner')
  writeFileSync(join(agentDir, 'credentials-41.json'), JSON.stringify({ assistantId: 41, userId: 'user_fixtureOwner', backendUrl: 'http://127.0.0.1:9' }))
  writeFileSync(join(agentDir, 'credentials-42.json'), JSON.stringify({ assistantId: 42, userId: 'user_fixtureOwner', backendUrl: 'http://other:1' }))
  assert.equal(machineOwner(start, 'http://127.0.0.1:9'), 'user_fixtureOwner')
  assert.equal(await offerAtStart({ home: start, credentials, client: client(200, { ok: true }) }), 'offered')
  assert.equal(posts.length, 1)
  writeFileSync(join(agentDir, 'credentials.json'), JSON.stringify({ assistantId: 43, userId: 'user_another', backendUrl: 'http://127.0.0.1:9' }))
  assert.equal(machineOwner(start, 'http://127.0.0.1:9'), null, 'two owners on one backend: nobody is guessed')
  assert.equal(await offerAtStart({ home: start, credentials, client: client(200), platform: 'win32' }), 'windows_store_owed')
})

test('the account key pin is made once and never replaced', (t) => {
  const home = tempHome(t)
  const a = Buffer.alloc(32, 1).toString('base64url')
  const b = Buffer.alloc(32, 2).toString('base64url')
  assert.equal(checkAccountPin(home, 'user_fixtureOwner', a), true)
  assert.equal(checkAccountPin(home, 'user_fixtureOwner', a), true)
  assert.equal(checkAccountPin(home, 'user_fixtureOwner', b), false)
  assert.equal(checkAccountPin(home, 'user_another', a), false)
})

test('the public copy beside the key holds exactly the four public fields, matches the record, and is remade when missing', (t) => {
  const home = tempHome(t)
  const made = loadOrCreateComputerKey(home, MACHINE)
  const path = join(subscriptionStoreDir(home), COMPUTER_KEY_PUBLIC_FILE_NAME)
  assert.equal(statSync(path).mode & 0o777, 0o600)
  const copy = JSON.parse(readFileSync(path, 'utf8'))
  assert.deepEqual(copy, { version: 1, machineId: MACHINE, identityPublic: made.identityPublic, publicKey: made.publicKey })
  const text = readFileSync(path, 'utf8')
  for (const secret of [made.secretKey, made.identitySeed]) assert.equal(text.includes(secret), false, 'no private half')
  assert.equal(/secretKey|identitySeed/.test(text), false)
  // Gone or edited: the next load writes it again from the private record.
  rmSync(path)
  loadOrCreateComputerKey(home, MACHINE)
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), copy)
  writeFileSync(path, JSON.stringify({ ...copy, publicKey: x25519PublicOf(Buffer.alloc(32, 7).toString('base64url')) }), { mode: 0o600 })
  loadOrCreateComputerKey(home, MACHINE)
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), copy)
  assert.deepEqual(computerKeyPublicRecord(made), copy)
})

test('the watcher bundle carries the module its core imports', () => {
  assert.ok(WATCHER_BUNDLE_FILES.includes('lib/subscription-computer-key.mjs'))
  const core = readFileSync(join(import.meta.dirname, '..', 'lib', 'watcher-core.mjs'), 'utf8')
  assert.match(core, /import \{ offerAtStart \} from '\.\/subscription-computer-key\.mjs'/)
  // Offered with the watcher's own client, and only through a hook when a test injected the fetch.
  assert.match(core, /deps\.offerComputerKey \?\? \(deps\.fetch \? null : offerAtStart\)/)
})
