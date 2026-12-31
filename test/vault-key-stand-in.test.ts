import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, type Socket } from 'node:net';
import { request } from 'node:http';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startHolderStandIn, signGrant } from './helpers/vault-key-holder.mjs';

const require = createRequire(import.meta.url);
const wire = require('../lib/vault-key-core/wire.cjs');
const vectors = require('./fixtures/vault-key/vectors.json');
const rec = (name: string) => vectors.records.find((r: { name: string }) => r.name === name);
const raw = (name: string) => Buffer.from(rec(name).hex, 'hex');
const policy = rec('policyAssign').record;
const challenge = rec('challenge').record;
const grant = rec('leaseGrant').record;

async function start(t: TestContext, mode = 'ok') {
  const home = await mkdtemp(join(tmpdir(), 'vk-'));
  let running: Awaited<ReturnType<typeof startHolderStandIn>> | undefined;
  t.after(async () => {
    try { await running?.stop(); } finally { await rm(home, { recursive: true, force: true }); }
  });
  const randoms = [challenge.challenge, grant.leaseId, grant.pass];
  let time = challenge.issuedAtMs;
  const holder = await startHolderStandIn({
    hoaiHome: home, policy, enrollmentId: policy.holderEnrollmentId, mode,
    clock: () => time,
    random: (size: number) => {
      const value = Buffer.from(randoms.shift()!, 'base64url');
      assert.equal(value.length, size);
      return value;
    },
  });
  running = holder;
  const discovery = wire.decodeDiscovery(await readFile(holder.discoveryPath));
  assert.equal(discovery.port, holder.port);
  assert.equal(discovery.channel, holder.channel);
  const socket = connect(discovery.channel.slice(5));
  t.after(() => { socket.destroy(); });
  await once(socket, 'connect');
  return { holder, socket, advance: () => { time = grant.issuedAtMs; } };
}

async function exchange(socket: Socket, record: string) {
  let bytes = Buffer.alloc(0);
  socket.write(wire.frame(raw(record)));
  while (bytes.length < 4 || bytes.length < 4 + bytes.readUInt32BE(0)) {
    const [chunk] = await once(socket, 'data');
    bytes = Buffer.concat([bytes, chunk]);
  }
  return Buffer.from(wire.unframe(bytes));
}

for (const [mode, name] of [['ok', 'challenge'], ['challenge_by_other', 'challengeByOther']]) {
  test(mode === 'ok' ? 'the stand-in signs the golden challenge' : 'the other signer matches its golden challenge', async t => {
    const { socket } = await start(t, mode);
    assert.deepEqual(await exchange(socket, 'hello'), raw(name));
  });
}

for (const [title, input, code] of [
  ['it refuses a lease request signed by another key', 'leaseRequestOtherKey', 'pairing_invalid'],
  ['another agent is refused', 'leaseRequestOtherAgent', 'pairing_invalid'],
  ['another key reference is refused', 'leaseRequestOtherRef', 'key_unknown'],
]) {
  test(title, async t => {
    const { socket, advance } = await start(t);
    await exchange(socket, 'hello');
    advance();
    const reply = await exchange(socket, input);
    assert.deepEqual(wire.decodeRecord('localRefusal', reply), { code });
    const golden = rec('localRefusal_' + code);
    if (golden) assert.equal(reply.toString('hex'), golden.hex);
  });
}

test('its grant decodes as the golden leaseGrant for fixed inputs', async t => {
  const { holder, socket, advance } = await start(t);
  await exchange(socket, 'hello');
  advance();
  const response = await exchange(socket, 'leaseRequest');
  const decoded = wire.openSigned('leaseGrant', response, policy.holderSigningPublic, wire.nodeCrypto());
  assert.deepEqual(decoded, { ...grant, port: holder.port });
  assert.deepEqual(Buffer.from(signGrant({ ...decoded, port: grant.port }, 'holderSigning')), raw('leaseGrant'));
});

test('holder refusals match the golden local records', async t => {
  for (const code of ['holder_locked', 'policy_stopped', 'busy']) {
    const { socket, advance } = await start(t, 'refuse:' + code);
    await exchange(socket, 'hello');
    advance();
    assert.deepEqual(await exchange(socket, 'leaseRequest'), raw('localRefusal_' + code));
  }
});

function post(port: number, headers: Record<string, string>, body: Buffer) {
  return new Promise<{ status?: number, bytes: Buffer }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/v1/image', method: 'POST', agent: false, headers }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, bytes: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('a non loopback Host is host_invalid and an Origin header is origin_refused', async t => {
  const { holder } = await start(t);
  for (const [headers, code] of [
    [{ Host: 'localhost' }, 'host_invalid'],
    [{ Host: '127.0.0.1:' + holder.port, Origin: 'https://example.invalid' }, 'origin_refused'],
  ] as const) {
    const response = await post(holder.port, headers as Record<string,string>, Buffer.alloc(0));
    const expected = wire.refusalReply(code);
    assert.equal(response.status, expected.status);
    assert.deepEqual(response.bytes, Buffer.from(expected.body));
  }
  assert.equal(holder.claimCount, 0);
});

test('every request came from 127.0.0.1', async t => {
  const { holder, socket, advance } = await start(t);
  await exchange(socket, 'hello');
  advance();
  await exchange(socket, 'leaseRequest');
  const original = vectors.loopback[0].expect.request;
  const invoke = (prompt: string) => {
    const body = Buffer.from(wire.encodeImageRequest({ ...original, prompt }));
    return post(holder.port, { Host: '127.0.0.1:' + holder.port, Authorization: 'HVK1 ' + grant.pass,
      'Content-Type': 'application/json', 'Content-Length': String(body.length) }, body);
  };
  const first = await invoke(original.prompt);
  assert.equal(first.status, 200);
  assert.deepEqual(await invoke(original.prompt), first);
  assert.equal((await invoke('different')).bytes.toString(), '{"v":1,"refused":"operation_reused"}');
  assert.equal(holder.claimCount, 1);
  assert.deepEqual(holder.remoteAddresses, Array(3).fill('127.0.0.1'));
});
