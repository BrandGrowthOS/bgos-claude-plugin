import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import * as fsPromises from 'node:fs/promises';
import { mkdtemp, rm, writeFile, chmod, readFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { crc32 } from 'node:zlib';
import { startHolderStandIn } from './helpers/vault-key-holder.mjs';
import { checkPng } from '../lib/vault-key/png-check.mjs';
import { VaultKeyRefusal, refusalText, LOCAL_REFUSALS } from '../lib/vault-key/refusals.mjs';
import { openLease, readHolderDiscovery, requestImage, leaseUsable, dropLease, REQUEST_DEADLINE_MS } from '../lib/vault-key/holder-client.mjs';

const require = createRequire(import.meta.url);
const wire = require('../lib/vault-key-core/wire.cjs');
const { png } = require('./fixtures/vault-key/fake-provider.cjs');
const vectors = require('./fixtures/vault-key/vectors.json');
const policy = vectors.records.find((r: { name: string }) => r.name === 'policyAssign').record;
const identity = () => ({ assistantId: policy.assistantId, pairingId: policy.pairingId,
  seed: Buffer.from(vectors.keys.pluginPairing.seed, 'base64url') });
const isCode = (code: string) => (e: unknown) => e instanceof VaultKeyRefusal && e.code === code;
const platform = process.platform;
const windows = platform === 'win32';

async function setup(t: TestContext, clock = Date.now) {
  const home = await mkdtemp(join(tmpdir(), 'vk-client-'));
  let holder: Awaited<ReturnType<typeof startHolderStandIn>>;
  t.after(async () => {
    try { await holder?.stop(); } finally { await rm(home, { recursive: true, force: true }); }
  });
  holder = await startHolderStandIn({ hoaiHome: home, policy, clock });
  const discover = () => readHolderDiscovery({ hoaiHome: home, platform });
  const discovery = await discover();
  const lease = () => openLease({ discovery, assignment: policy, identity: identity(), now: clock });
  return { home, holder, discover, discovery, lease };
}

type Lease = Awaited<ReturnType<typeof openLease>>;
const op = () => randomBytes(16).toString('base64url');
const send = (lease: Lease) => requestImage({ lease, operationId: op(), prompt: 'a picture' });

async function fixtureLease(t: TestContext, endpoint: ReturnType<typeof createServer>, expiresAtMs: number) {
  endpoint.listen(0, '127.0.0.1');
  await once(endpoint, 'listening');
  t.after(() => new Promise<void>(resolve => endpoint.close(() => resolve())));
  const address = endpoint.address();
  assert.ok(address && typeof address === 'object');
  const fields = vectors.records.find((r: { name: string }) => r.name === 'leaseGrant').record;
  return { ...fields, pass: Buffer.from(fields.pass, 'base64url'), port: address.port, expiresAtMs };
}

test('an interrupted header block after a 200 status line is charged_image_rejected', async t => {
  const replies = [
    ['HTTP/1.1 200 OK\r\n', 'Content-Type: image/'],
    ['HTTP/1.1 2', '00 OK\r', '\nContent-Type: image/'],
    ['HTTP/1.1 100 Continue\r\n\r\n', 'HTTP/1.1 200 OK\r\nContent-Type: image/'],
    ['HTTP/1.1 200 OK'],
    ['HTTP/1.1 403 Forbidden\r\nX-Note: HTTP/1.1 200 OK\r\n'],
  ];
  const endpoint = createServer((req, res) => {
    req.resume();
    const parts = replies.shift()!;
    const socket = res.socket!;
    function writePart() {
      const next = parts.shift();
      if (next === undefined) socket.end();
      else socket.write(next, () => setImmediate(writePart));
    }
    writePart();
  });
  const lease = await fixtureLease(t, endpoint, Date.now() + 60_000);
  for (const code of ['charged_image_rejected', 'charged_image_rejected', 'charged_image_rejected',
    'holder_reply_invalid', 'holder_reply_invalid']) {
    assert.deepEqual(await send(lease), { ok: false, code });
  }
});

test('a successful reply past its deadline loses even before the timer callback runs', async t => {
  let now = 0;
  let elapsed = REQUEST_DEADLINE_MS - 1;
  const endpoint = createServer((req, res) => {
    req.resume();
    now += elapsed;
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store',
      'hvk-receipt': Buffer.alloc(32).toString('base64url') });
    res.end(png(1024, 1024));
  });
  const lease = await fixtureLease(t, endpoint, 1_000_000);
  const run = () => requestImage({ lease, operationId: op(), prompt: 'a picture', now: () => now });
  assert.equal((await run()).ok, true);
  elapsed = REQUEST_DEADLINE_MS + 1;
  const late = await run();
  assert.equal(late.ok, false, 'a late picture must be refused');
  assert.equal(late.code, 'holder_timeout');
});

test('checkPng accepts the provider PNG and refuses 512, animated, tEXt, bytes after IEND and a bad CRC', () => {
  const ok = png(1024, 1024);
  checkPng(ok);
  const text = Buffer.from('00000007744558746c6162656c007800000000','hex');
  text.writeUInt32BE(crc32(text.subarray(4,-4)), text.length - 4);
  const corrupt = Buffer.from(ok);
  corrupt[corrupt.length - 1] ^= 1;
  for (const bytes of [png(512,512), png(1024,1024,{ animated: true }), Buffer.concat([ok.subarray(0,-12),text,ok.subarray(-12)]),
    Buffer.concat([ok, Buffer.from([0])]), corrupt, ok.subarray(0,-12), Buffer.concat([ok.subarray(0,33),ok.subarray(-12)])])
    assert.throws(() => checkPng(bytes), isCode('charged_image_rejected'));
});

test('discovery: exact record read; extra key, spaces, a host name, another host or a remote pipe refused', async t => {
  const { discovery, discover, holder } = await setup(t);
  const original = (await readFile(holder.discoveryPath)).toString();
  assert.equal(discovery.channel, holder.channel);
  assert.equal(discovery.host, '127.0.0.1');
  for (const candidate of [original.replace('{','{ '), original.replace('}',',"extra":0}'),
    original.replace('127.0.0.1','localhost'), original.replace('127.0.0.1','127.0.0.2'),
    JSON.stringify({ ...discovery, channel: 'pipe:\\\\other\\pipe\\holder' })]) {
    await writeFile(holder.discoveryPath, candidate);
    await assert.rejects(discover(), isCode('holder_discovery_invalid'));
  }
});

test('discovery: a world readable file is holder_discovery_exposed', { skip: windows }, async t => {
  const { holder, discover } = await setup(t);
  await chmod(holder.discoveryPath, 0o644);
  await assert.rejects(discover(), isCode('holder_discovery_exposed'));
});

test('discovery refuses a file with an unknown device or inode', async t => {
  const { home, holder } = await setup(t);
  const fs = { ...fsPromises };
  const stat = await fs.lstat(holder.discoveryPath, { bigint: true });
  t.mock.method(fs, 'lstat', (path: string) => path === holder.discoveryPath ? stat : fsPromises.lstat(path));
  t.mock.method(fs, 'open', async (...args: Parameters<typeof fsPromises.open>) => {
    const handle = await fsPromises.open(...args);
    t.mock.method(handle, 'stat', () => stat);
    return handle;
  });
  for (const field of ['dev', 'ino'] as const) {
    const original = stat[field];
    for (const unknown of [undefined, 0n]) {
      Object.assign(stat, { [field]: unknown });
      await assert.rejects(readHolderDiscovery({ hoaiHome: home, platform, fs }), isCode('holder_discovery_exposed'));
    }
    stat[field] = original;
  }
});

test('an ACL granting Everyone is holder_discovery_exposed', { skip: !windows }, async t => {
  const { holder, discover } = await setup(t);
  execFileSync('icacls.exe', [holder.discoveryPath, '/grant', '*S-1-1-0:(R)'], { windowsHide: true });
  await assert.rejects(discover(), isCode('holder_discovery_exposed'));
});

test('a missing file is holder_not_here', async t => {
  const home = await mkdtemp(join(tmpdir(), 'vk-missing-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, '.hoai'));
  await assert.rejects(readHolderDiscovery({ hoaiHome: home, platform }), isCode('holder_not_here'));
});

test('a lease against the stand-in: grant checked, pass held in memory', async t => {
  const { lease, holder } = await setup(t);
  const grant = await lease();
  assert.equal(grant.port, holder.port);
  assert.equal(grant.keyRef, policy.keyRef);
  assert.equal(grant.pass.length, 32);
  const result = await send(grant);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.deepEqual(result.png, png(1024, 1024));
    assert.match(result.receipt, /^[A-Za-z0-9_-]{43}$/);
  }
  assert.equal(holder.claimCount, 1);
  dropLease(grant);
  assert.deepEqual(grant.pass, Buffer.alloc(32));
  assert.equal(leaseUsable(grant, Date.now()), false);
});

test('a stale discovery record reaches no stranger', async t => {
  const { holder, discovery } = await setup(t);
  await holder.stop();
  let hits = 0;
  const stranger = createServer((_req, res) => { hits++; res.end(); });
  stranger.listen(0, '127.0.0.1');
  await once(stranger, 'listening');
  t.after(() => new Promise<void>(resolve => stranger.close(() => resolve())));
  const address = stranger.address();
  assert.ok(address && typeof address === 'object');
  await assert.rejects(openLease({ discovery: { ...discovery, port: address.port }, assignment: policy, identity: identity() }), isCode('holder_not_here'));
  assert.equal(hits, 0);
});

test('refusals pass through by code only', async t => {
  const { lease, holder } = await setup(t);
  const grant = await lease();
  for (const [code] of wire.REFUSALS) {
    holder.setMode('refuse:' + code);
    assert.deepEqual(await send(grant), { ok: false, code });
  }
});

test('a reply that is not the contract is holder_reply_invalid', async t => {
  const { lease, holder } = await setup(t);
  const grant = await lease();
  for (const mode of ['refusal_with_extra_text', 'redirect', 'close_before_status']) {
    holder.setMode(mode);
    assert.deepEqual(await send(grant), { ok: false, code: 'holder_reply_invalid' }, mode);
  }
});

test('a 200 that fails a check is charged_image_rejected', async t => {
  const { lease, holder } = await setup(t);
  const grant = await lease();
  for (const mode of ['receipt_with_key', 'close_mid_reply', 'png_text_chunk_key', 'png_after_iend', 'png_512', 'png_animated']) {
    holder.setMode(mode);
    assert.deepEqual(await send(grant), { ok: false, code: 'charged_image_rejected' }, mode);
  }
});

test('every outcome after the send says may have been charged', () => {
  assert.equal(LOCAL_REFUSALS.length, 15);
  for (const code of ['holder_timeout','holder_reply_invalid','charged_image_rejected'])
    assert.match(refusalText(code), /may have been charged/);
  for (const [code] of wire.REFUSALS) assert.ok(refusalText(code).length > 0);
});

test('grant naming another port or nonce is refused before any HTTP request', async t => {
  const { lease, holder, discovery } = await setup(t);
  for (const mode of ['grant_other_port', 'grant_other_nonce']) {
    holder.setMode(mode);
    await assert.rejects(lease(), isCode('holder_reply_invalid'));
  }
  holder.setMode('challenge_by_other');
  await assert.rejects(lease(), isCode('challenge_invalid'));
  await assert.rejects(openLease({ discovery, assignment: { ...policy, holderEnrollmentId: 'another' }, identity: identity() }), isCode('holder_mismatch'));
  assert.deepEqual(holder.remoteAddresses, []);
});

test('a lease near expiry does not cut a normal call short', async t => {
  let now = Date.now();
  const clock = () => now;
  const { lease, holder } = await setup(t, clock);
  const grant = await lease();
  now = grant.expiresAtMs - 31_000;
  assert.equal(leaseUsable(grant, now), true);
  assert.equal(REQUEST_DEADLINE_MS, 180_000);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  syncBuiltinESMExports();
  t.after(() => { t.mock.timers.reset(); syncBuiltinESMExports(); });
  holder.setMode('slow:60000');
  const pending = requestImage({ lease: grant, operationId: op(), prompt: 'a picture', now: clock });
  const waitUntil = Date.now() + 5000;
  while (!holder.claimCount && Date.now() < waitUntil) await new Promise(resolve => setImmediate(resolve));
  assert.equal(holder.claimCount, 1, 'holder must accept the request before time advances');
  now += 60_000;
  t.mock.timers.tick(60_000);
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(holder.claimCount, 1);
});

test('a lease with 29 seconds left is not used for a new request', async t => {
  const { holder, lease } = await setup(t);
  const grant = await lease();
  const now = () => grant.expiresAtMs - 29_000;
  assert.equal(leaseUsable(grant, now()), false);
  assert.deepEqual(await requestImage({ lease: grant, operationId: op(), prompt: 'a picture', now }),
    { ok: false, code: 'lease_expired' });
  assert.equal(holder.remoteAddresses.length, 0);
});

test('the image request has exactly four headers and a bounded response', async t => {
  let mode = 'ok';
  const headerSets: string[][] = [];
  const endpoint = createServer((req, res) => {
    headerSets.push(req.rawHeaders.filter((_, i) => i % 2 === 0).map(s => s.toLowerCase()).sort());
    req.resume();
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('hvk-receipt', Buffer.alloc(32).toString('base64url'));
    if (mode === 'count') for (let i = 0; i < 33; i++) res.setHeader('x-' + i, 'x');
    if (mode === 'header bytes') res.setHeader('x-big', 'a'.repeat(8193));
    if (mode === 'body bytes') res.setHeader('Content-Length', 8 * 1024 * 1024 + 1);
    res.end(png(1024, 1024));
  });
  endpoint.listen(0, '127.0.0.1');
  await once(endpoint, 'listening');
  t.after(() => new Promise<void>(resolve => endpoint.close(() => resolve())));
  const address = endpoint.address();
  assert.ok(address && typeof address === 'object');
  const fields = vectors.records.find((r: { name: string }) => r.name === 'leaseGrant').record;
  const lease = { ...fields, pass: Buffer.from(fields.pass, 'base64url'), port: address.port, expiresAtMs: Date.now() + 60_000 };
  assert.equal((await send(lease)).ok, true);
  for (mode of ['count', 'header bytes', 'body bytes']) {
    assert.deepEqual(await send(lease), { ok: false, code: 'charged_image_rejected' }, mode);
  }
  for (const names of headerSets) assert.deepEqual(names, ['authorization', 'content-length', 'content-type', 'host']);
});
