import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import crypto, { createHash, createPrivateKey, createPublicKey, verify } from 'node:crypto';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { readIdentity } from '../lib/vault-key/identity.mjs';
import { readAssignment, checkAssignment } from '../lib/vault-key/assignment.mjs';
import { VaultKeyRefusal } from '../lib/vault-key/refusals.mjs';
import { VAULT_HOST_FILE_NAME, hostEncryptionPrivateKey, signFillIntent, fillIntentText } from '../lib/vault-host.mjs';

const require = createRequire(import.meta.url);
const wire = require('../lib/vault-key-core/wire.cjs');
const vectors = require('./fixtures/vault-key/vectors.json');
const rec = (name: string) => vectors.records.find((r: { name: string }) => r.name === name);
const policy = rec('policyAssign').record;
const raw = Buffer.from(rec('policyAssign').hex, 'hex');
const seed = Buffer.from(vectors.keys.pluginPairing.seed, 'base64url');
const pairingPublic = Buffer.from(vectors.keys.pluginPairing.public, 'base64url');
const wrap = (prefix: string, bytes: Buffer) => Buffer.concat([Buffer.from(prefix, 'hex'), bytes]).toString('base64url');
const signingSecret = wrap('302e020100300506032b657004220420', seed);
const identityPublic = wrap('302a300506032b6570032100', pairingPublic);
const fixture = { v: 1, policy: raw.toString('base64url') };
const expected = { assistantId: policy.assistantId, pairingId: policy.pairingId, pairingPublic, nowMs: policy.issuedAtMs };
const isCode = (code: string) => (e: unknown) => e instanceof VaultKeyRefusal && e.code === code;
const policyWith = (fields: Record<string, unknown>) => wire.signRecord('policy', { ...policy, ...fields },
  wire.b64uDecode(vectors.keys.ownerPhone.seed), wire.nodeCrypto());

test('the golden policy checks', () => {
  assert.deepEqual(checkAssignment(raw, expected), Object.fromEntries(
    ['keyRef', 'assistantId', 'pairingId', 'pairingPublic', 'holderEnrollmentId', 'holderSigningPublic', 'holderSealPublic', 'mode', 'expiresAtMs']
      .map(k => [k, policy[k]])));
  for (const action of ['change', 'resume']) assert.equal(checkAssignment(policyWith({ action }), expected).keyRef, policy.keyRef);
});

for (const [name, changes, binding] of [
  ['another agent', {}, { assistantId: policy.assistantId + 1 }],
  ['another pairing id', {}, { pairingId: policy.pairingId + 'x' }],
  ['another pairing key', {}, { pairingPublic: Buffer.from(vectors.keys.otherPairing.public, 'base64url') }],
  ['an issue time far in the future', { issuedAtMs: policy.issuedAtMs + 300_001 }, {}],
] as const) {
  test(name + ' is assignment_invalid', () => {
    const bytes = policyWith(changes);
    assert.throws(() => checkAssignment(bytes, { ...expected, ...binding }), isCode('assignment_invalid'));
  });
}

// An assignment that ended or was withdrawn leaves the agent with no assigned key; a stopped one says the owner
// stopped it. A stop still wins over an ended one, and a binding to another agent is still assignment_invalid.
for (const [name, changes, binding, code] of [
  ['a stop action', { action: 'stop' }, {}, 'policy_stopped'],
  ['a stopped flag', { action: 'change', stopped: true, stopGeneration: 1 }, {}, 'policy_stopped'],
  ['a stopped and expired policy', { action: 'stop' }, { nowMs: policy.expiresAtMs }, 'policy_stopped'],
  ['an unassign', { action: 'unassign' }, {}, 'no_assigned_key'],
  ['an expired policy', {}, { nowMs: policy.expiresAtMs }, 'no_assigned_key'],
  ['an expired policy for another agent', {}, { nowMs: policy.expiresAtMs, assistantId: policy.assistantId + 1 }, 'assignment_invalid'],
  ['a stop for another pairing', { action: 'stop' }, { pairingId: policy.pairingId + 'x' }, 'assignment_invalid'],
] as const) {
  test(name + ' is ' + code, () => {
    const bytes = policyWith(changes);
    assert.throws(() => checkAssignment(bytes, { ...expected, ...binding }), isCode(code));
  });
}

const route = { apiBase: 'https://fixture.invalid/api/v1', assistantId: policy.assistantId, signingSecret, pairingToken: 'fixture-pairing' };
const reply = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status });

test('only 404 VAULT_KEY_NOT_ASSIGNED is no_assigned_key; any other 404 or failed status is assignment_unavailable', async () => {
  await assert.rejects(readAssignment({ ...route, fetch: reply({ code: 'VAULT_KEY_NOT_ASSIGNED' }, 404) }), isCode('no_assigned_key'));
  // A server without the route (Nest's own 404), an older server or a wrong API base says nothing about the owner.
  for (const body of [{ message: 'Not Found' }, { message: 'Cannot GET /api/v1/vault/agent/900/key-assignment', error: 'Not Found', statusCode: 404 },
    { code: 'VAULT_KEY_NOT_ASSIGNED_X' }, { message: 'VAULT_KEY_NOT_ASSIGNED' }, { code: 'VAULT_KEY_NOT_ASSIGNED', pad: 'x'.repeat(600) }])
    await assert.rejects(readAssignment({ ...route, fetch: reply(body, 404) }), isCode('assignment_unavailable'), JSON.stringify(body).slice(0, 60));
  await assert.rejects(readAssignment({ ...route, fetch: async () => new Response('VAULT_KEY_NOT_ASSIGNED', { status: 404 }) }),
    isCode('assignment_unavailable'));
  for (const status of [401, 403, 503, 201]) {
    await assert.rejects(readAssignment({ ...route, fetch: reply(fixture, status) }), isCode('assignment_unavailable'));
    await assert.rejects(readAssignment({ ...route, fetch: reply({ code: 'VAULT_KEY_NOT_ASSIGNED' }, status) }), isCode('assignment_unavailable'));
  }
});

test("the server's switched off answer (403 VAULT_KEY_USE_OFF) is key_use_off, read from a small body only", async () => {
  await assert.rejects(readAssignment({ ...route, fetch: reply({ code: 'VAULT_KEY_USE_OFF' }, 403) }), isCode('key_use_off'));
  for (const body of [{ code: 'VAULT_KEY_USE_OFF_X' }, { code: 'request_refused' }, { message: 'VAULT_KEY_USE_OFF' },
    { code: 'VAULT_KEY_USE_OFF', pad: 'x'.repeat(600) }])
    await assert.rejects(readAssignment({ ...route, fetch: reply(body, 403) }), isCode('assignment_unavailable'), JSON.stringify(body).slice(0, 60));
  await assert.rejects(readAssignment({ ...route, fetch: async () => new Response('VAULT_KEY_USE_OFF', { status: 403 }) }),
    isCode('assignment_unavailable'));
  // The same code on any other status is not the switch.
  await assert.rejects(readAssignment({ ...route, fetch: reply({ code: 'VAULT_KEY_USE_OFF' }, 404) }), isCode('assignment_unavailable'));
});
test('an extra field or bad base64 is assignment_invalid', async () => {
  for (const body of [null, { ...fixture, extra: true }, { v: 2, policy: fixture.policy },
    { v: 1, policy: '' }, { v: 1, policy: 'bad*' }, { v: 1, policy: fixture.policy + '=' }])
    await assert.rejects(readAssignment({ ...route, fetch: reply(body) }), isCode('assignment_invalid'));
  await assert.rejects(readAssignment({ ...route, fetch: async () => new Response('invalid') }), isCode('assignment_invalid'));
});

test('duplicate assignment members are refused before object parsing merges them', async () => {
  const value = JSON.stringify(fixture.policy);
  const read = (body: string) => readAssignment({ ...route, fetch: async () => new Response(body) });
  for (const body of [
    '{"v":1,"v":1,"policy":' + value + '}',
    '{"v":1,"\\u0076":1,"policy":' + value + '}',
    '{"policy":' + value + ',"v":1,"policy":' + value + '}',
  ]) await assert.rejects(read(body), isCode('assignment_invalid'));
  const result = await read('{ "policy" : ' + value + ', "\\u0076" : 1 }');
  assert.deepEqual(Buffer.from(result.policyBytes), raw);
});

async function signedRead() {
  let headers = new Headers(), input = Buffer.alloc(0);
  const result = await readAssignment({ ...route, fetch: async (url: RequestInfo | URL, options?: RequestInit) => {
    assert.equal(String(url), route.apiBase + '/vault/agent/' + route.assistantId + '/key-assignment');
    assert.equal(options?.method, 'GET');
    assert.equal(options?.redirect, 'error');
    headers = new Headers(options?.headers);
    assert.equal(headers.get('x-bgos-pairing'), route.pairingToken);
    assert.equal(headers.has('authorization'), false);
    const fields = ['BGOS-A2A-V1', 'GET', new URL(String(url)).pathname, route.assistantId, route.assistantId, '',
      createHash('sha256').update('').digest('hex'), '', headers.get('x-bgos-a2a-timestamp'), headers.get('x-bgos-a2a-nonce')];
    input = Buffer.from(fields.join('\n'));
    return new Response(JSON.stringify(fixture));
  } });
  const signature = Buffer.from(headers.get('x-bgos-a2a-signature')!.replace(/^v1=/,''), 'base64url');
  return { result, input, signature, nonce: headers.get('x-bgos-a2a-nonce')! };
}

const publicKey = createPublicKey({ key: Buffer.from(identityPublic, 'base64url'), type: 'spki', format: 'der' });
test('the request is signed as every vault call is', async () => {
  const { result, input, signature } = await signedRead();
  assert.deepEqual(Buffer.from(result.policyBytes), raw);
  assert.equal(verify(null, input, publicKey, signature), true);
});

const host = {
  version: 1, assistantId: policy.assistantId, hostSeed: signingSecret, signingSecret, identityPublic,
  publicKey: createPublicKey(hostEncryptionPrivateKey(signingSecret)).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url'),
};
function storage(t: TestContext, record?: Record<string, unknown>) {
  const stateDir = fs.mkdtempSync(join(tmpdir(), 'vk-id-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  if (record) fs.writeFileSync(join(stateDir, VAULT_HOST_FILE_NAME), JSON.stringify(record), { mode: 0o600 });
  const sid = 'S-1-5-21-1';
  const security = { platform: 'win32', readWindowsAcl: () => ({ userSid: sid, ownerSid: sid, protected: true,
    entries: [{ sid, type: 'Allow', rights: 1 }] }), restrictWindowsAcl: () => { throw Error('unexpected ACL write'); } };
  return { stateDir, assistantId: policy.assistantId, pairingId: 7, security };
}

test('the stored forms give the golden seed and key', async t => {
  const id = await readIdentity(storage(t, host));
  assert.deepEqual(Buffer.from(id.seed), seed);
  assert.deepEqual(Buffer.from(id.pairingPublic), pairingPublic);
  assert.equal(id.signingSecret, signingSecret);
  assert.equal(id.pairingId, '7');
  const bound = checkAssignment(policyWith({ pairingId: id.pairingId }), { ...id, nowMs: expected.nowMs });
  assert.equal(bound.assistantId, policy.assistantId);
});
test('no host record is identity_missing', async t => {
  await assert.rejects(readIdentity(storage(t)), isCode('identity_missing'));
});
test('a record without signingSecret is identity_missing', async t => {
  await assert.rejects(readIdentity(storage(t, { ...host, signingSecret: undefined })), isCode('identity_missing'));
});
test('another curve or a wrong prefix is identity_missing', async t => {
  for (const changed of [
    { signingSecret: wrap('302e020100300506032b656e04220420', seed) },
    { identityPublic: wrap('302a300506032b656e032100', pairingPublic) },
    { signingSecret: signingSecret + 'A' }, { assistantId: host.assistantId + 1 },
  ]) await assert.rejects(readIdentity(storage(t, { ...host, ...changed })), isCode('identity_missing'));
});
test('a public key that does not match the seed is identity_missing', async t => {
  const other = wrap('302a300506032b6570032100', Buffer.from(vectors.keys.otherPairing.public, 'base64url'));
  await assert.rejects(readIdentity(storage(t, { ...host, identityPublic: other })), isCode('identity_missing'));
});

test('readIdentity never creates a key', async t => {
  const opts = storage(t);
  const privateKey = createPrivateKey({ key: Buffer.from(signingSecret, 'base64url'), type: 'pkcs8', format: 'der' });
  const generate = t.mock.method(crypto, 'generateKeyPairSync', () => ({ privateKey, publicKey }));
  const writes = ['mkdirSync','openSync','writeFileSync','renameSync'].map(name =>
    t.mock.method(fs, name as 'mkdirSync', () => { throw Error('unexpected write'); }));
  syncBuiltinESMExports();
  try {
    await assert.rejects(readIdentity(opts), isCode('identity_missing'));
    assert.equal(generate.mock.callCount(), 0, 'identity creation attempted');
    assert.deepEqual(writes.map(s => s.mock.callCount()), [0,0,0,0]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('lease request, vault call and fill intent signatures never cross verify', async () => {
  const call = await signedRead();
  const lease = rec('leaseRequest').record;
  const signed = wire.signRecord('leaseRequest', lease, seed, wire.nodeCrypto());
  const decoded = wire.decodeSigned('leaseRequest', signed);
  const body = Buffer.from(decoded.body);
  const domain = Buffer.from('hoai-vault-key/local/lease-request/v1');
  assert.equal(body[0], domain.length, 'lease signing domain length');
  assert.deepEqual(body.subarray(1, 1 + domain.length), domain);
  const intent = { ownerId: policy.ownerId, assistantId: lease.assistantId, vaultAssistantId: lease.assistantId,
    vaultId: policy.vaultId, itemId: policy.itemId, revision: 1, sessionId: lease.pairingId, tabId: lease.keyRef,
    origin: new URL(route.apiBase).origin, nonce: call.nonce, expiresAt: lease.requestedAtMs };
  const inputs = [body, call.input, Buffer.from(fillIntentText(intent))];
  const signatures = [decoded.signature, call.signature, Buffer.from(signFillIntent(intent, signingSecret), 'base64url')];
  for (const [i, input] of inputs.entries()) {
    for (const [j, signature] of signatures.entries()) {
      assert.equal(verify(null, input, publicKey, signature), i === j);
      if (i !== j) assert.equal(input.subarray(0, inputs[j].length).equals(inputs[j]), false);
    }
  }
});
