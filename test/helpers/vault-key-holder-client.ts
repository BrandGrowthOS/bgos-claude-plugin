import { createServer as createSocketServer, Socket, type Server } from 'node:net';

type TestContext = {
  after(fn: () => void | Promise<void>): void;
  watchTimeouts(): () => number[];
};
type Register = (name: string, run: (t: TestContext) => void | Promise<void>, skip?: boolean) => void;
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { channel } from 'node:diagnostics_channel';
import { execFile, execFileSync } from 'node:child_process';
import * as fsPromises from 'node:fs/promises';
import { mkdtemp, rm, writeFile, chmod, readFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Module, { createRequire } from 'node:module';
import { crc32 } from 'node:zlib';
import { startHolderStandIn } from './vault-key-holder.mjs';
import { checkPng } from '../../lib/vault-key/png-check.mjs';
import { sendLoopback } from '../../lib/vault-key/loopback.mjs';
import { VaultKeyRefusal, refusalText, LOCAL_REFUSALS } from '../../lib/vault-key/refusals.mjs';
import { openLease, readHolderDiscovery, requestImage, leaseUsable, dropLease, REQUEST_DEADLINE_MS } from '../../lib/vault-key/holder-client.mjs';

const require = createRequire(import.meta.url);
const wire = require('../../lib/vault-key-core/wire.cjs');
const { png } = require('../fixtures/vault-key/fake-provider.cjs');
const vectors = require('../fixtures/vault-key/vectors.json');
const policy = vectors.records.find((r: { name: string }) => r.name === 'policyAssign').record;
const identity = () => ({ assistantId: policy.assistantId, pairingId: policy.pairingId,
  seed: Buffer.from(vectors.keys.pluginPairing.seed, 'base64url') });
const isCode = (code: string) => (e: unknown) => e instanceof VaultKeyRefusal && e.code === code;
const platform = process.platform;
const windows = platform === 'win32';

export async function setup(t: Pick<TestContext, 'after'>, clock = Date.now, imageServer?: Server) {
  const home = await mkdtemp(join(tmpdir(), 'vk-client-'));
  let holder: Awaited<ReturnType<typeof startHolderStandIn>>;
  t.after(async () => {
    try { await holder?.stop(); } finally { await rm(home, { recursive: true, force: true }); }
  });
  holder = await startHolderStandIn({ hoaiHome: home, policy, clock }, imageServer);
  const discover = () => readHolderDiscovery({ hoaiHome: home, platform });
  const discovery = await discover();
  const lease = () => openLease({ discovery, assignment: policy, identity: identity(), now: clock });
  return { home, holder, discover, discovery, lease };
}

type Lease = Awaited<ReturnType<typeof openLease>>;
const op = () => randomBytes(16).toString('base64url');
const send = (lease: Lease) => requestImage({ lease, operationId: op(), prompt: 'a picture' });

// A parser class whose instances are real parsers with instance overrides, since a
// native parser may ignore a subclass prototype when it is constructed.
function parserWith(overrides: (close: () => void) => Record<string, unknown>) {
  const { HTTPParser } = require('node:_http_common');
  function Parser() {
    const parser = new HTTPParser();
    const close = parser.close;
    return Object.assign(parser, overrides(() => close.call(parser)));
  }
  Object.setPrototypeOf(Parser, HTTPParser);
  Parser.prototype = HTTPParser.prototype;
  return Parser;
}

// Serve a stand-in parser class to the loopback module for the duration of run.
function withParser<T>(Parser: unknown, run: () => T): T {
  const original = Module.prototype.require;
  Module.prototype.require = function (id) {
    return id === 'node:_http_common' ? { HTTPParser: Parser } : original.call(this, id);
  };
  let restore = true;
  try {
    const result = run();
    if (result instanceof Promise) {
      restore = false;
      return result.finally(() => { Module.prototype.require = original; }) as T;
    }
    return result;
  } finally {
    if (restore) Module.prototype.require = original;
  }
}

async function fixtureLease(t: TestContext, endpoint: Server, clock = Date.now) {
  const { lease } = await setup(t, clock, endpoint);
  return lease();
}

export async function useHolder(home: string) {
  let httpClientRequests = 0;
  channel('http.client.request.start').subscribe(() => { httpClientRequests++; });
  const discovery = await readHolderDiscovery({ hoaiHome: home, platform });
  const grant = await openLease({ discovery, assignment: policy, identity: identity() });
  try {
    const result = await send(grant);
    assert.equal(result.ok, true, 'loopback image requests require a compatible node:_http_common.HTTPParser');
    assert.deepEqual(result.png, png(1024, 1024));
    const { HTTPParser } = require('node:_http_common');
    const original = Module.prototype.require;
    const originalConnect = Socket.prototype.connect;
    for (const fault of ['module', 'kOnBody', 'execute', 'RESPONSE', 'kLenientNone']) {
      let loads = 0;
      let constructions = 0;
      let connects = 0;
      Socket.prototype.connect = function (this: Socket, ...args: unknown[]) {
        connects++;
        return (originalConnect as (...rest: unknown[]) => Socket).apply(this, args);
      } as typeof originalConnect;
      Module.prototype.require = function (id) {
        if (id !== 'node:_http_common') return original.call(this, id);
        loads++;
        if (fault === 'module') throw Error('parser module unavailable');
        class IncompatibleParser extends HTTPParser {}
        Object.defineProperty(fault === 'execute' ? IncompatibleParser.prototype : IncompatibleParser,
          fault, { value: undefined });
        // An invalid shape must be refused before any native parser is constructed.
        return { HTTPParser: new Proxy(IncompatibleParser, { construct() {
          constructions++;
          throw Error('incompatible parser constructed');
        } }) };
      };
      try {
        const refusal = await send(grant);
        assert.equal(constructions, 0, fault);
        assert.deepEqual(refusal, { ok: false, code: 'holder_parser_unavailable' }, fault);
        assert.ok(loads > 0, fault);
        assert.equal(connects, 0, fault + ': a failed parser setup must not connect to the holder');
      } finally {
        Module.prototype.require = original;
        Socket.prototype.connect = originalConnect;
      }
    }
    assert.equal(httpClientRequests, 0, 'the image must use the direct socket transport');
  } finally {
    dropLease(grant);
  }
}

export function registerHolderClientTests(test: Register) {
  test('a fresh runtime sends directly with both proxies set and refuses a missing or incompatible parser', async t => {
    const { home, holder } = await setup(t);
    let connections = 0;
    const trap = createSocketServer(socket => { connections++; socket.destroy(); });
    trap.listen(0, '127.0.0.1');
    await once(trap, 'listening');
    t.after(() => new Promise<void>(resolve => trap.close(() => resolve())));
    const address = trap.address();
    assert.ok(address && typeof address === 'object');
    const proxy = 'http://127.0.0.1:' + address.port;
    const env = { ...process.env, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy,
      https_proxy: proxy, ALL_PROXY: proxy, all_proxy: proxy, NO_PROXY: '', no_proxy: '', NODE_USE_ENV_PROXY: '1' };
    try {
      const loader = process.versions.bun ? [] : ['--import', 'tsx', '--input-type=module'];
      await promisify(execFile)(process.execPath, [...loader, '-e',
        "import { useHolder } from './vault-key-holder-client.ts'; await useHolder(process.argv[1]);",
        home], { cwd: import.meta.dirname, env, timeout: 30_000 });
    } finally {
      assert.equal(connections, 0, 'the proxy received a connection');
    }
    assert.equal(holder.claimCount, 1);
    assert.equal(holder.remoteAddresses.length, 1, 'only the request with a working parser may reach the holder');
    assert.equal(holder.imageConnections, 1, 'a failed parser setup must not connect to the holder');
  });

  test('a parser that fails to initialize is closed and nothing connects', async t => {
    const { holder, lease } = await setup(t);
    const grant = await lease();
    t.after(() => dropLease(grant));
    let closes = 0;
    const FailingParser = parserWith(close => ({
      initialize() { throw Error('initialize failed'); },
      close() { closes++; close(); },
    }));
    const refusal = await withParser(FailingParser, () => send(grant));
    assert.deepEqual(refusal, { ok: false, code: 'holder_parser_unavailable' });
    assert.equal(closes, 1, 'the parser built before initialize failed must be closed');
    assert.equal(holder.imageConnections, 0);
    assert.equal(holder.claimCount, 0);
  });

  test('a failure after the socket opens closes the parser and the socket', async () => {
    let closes = 0;
    const CountingParser = parserWith(close => ({ close() { closes++; close(); } }));
    let opened: Socket | undefined;
    const failure = Error('observe failed');
    withParser(CountingParser, () => assert.throws(() => sendLoopback(1, { Host: '127.0.0.1:1' }, Buffer.alloc(0),
      () => assert.fail('no reply expected'), (socket: Socket) => { opened = socket; throw failure; },
      () => assert.fail('no invalid callback expected')), error => error === failure));
    assert.ok(opened, 'the socket was opened before the failure');
    assert.equal(opened.destroyed, true, 'the socket must be destroyed');
    assert.equal(closes, 1, 'the parser must be closed');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(closes, 1, 'the parser is closed once');
  });

  test('an interrupted header block after a 200 status line is charged_image_rejected', async t => {
    const replies = [
      ['HTTP/1.1 200 OK\r\n', 'Content-Type: image/'],
      ['HTTP/1.1 2', '00 OK\r', '\nContent-Type: image/'],
      ['HTTP/1.1 100 Continue\r\n\r\n', 'HTTP/1.1 200 OK\r\nContent-Type: image/'],
      ['HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nCache-Control: no-store\r\n',
        'hvk-receipt: ' + Buffer.alloc(32).toString('base64url') + '\r\nContent-Length: 4\r\n\r\nx'],
      ['HTTP/1.1 200 OK'],
      ['HTTP/1.1 403 Forbidden\r\nX-Note: HTTP/1.1 200 OK\r\n'],
    ];
    const endpoint = createSocketServer(socket => {
      socket.resume();
      const parts = replies.shift()!;
      function writePart() {
        const next = parts.shift();
        if (next === undefined) socket.end();
        else socket.write(next, () => setImmediate(writePart));
      }
      socket.once('data', writePart);
    });
    const lease = await fixtureLease(t, endpoint);
    for (const code of ['charged_image_rejected', 'charged_image_rejected', 'charged_image_rejected',
      'charged_image_rejected', 'holder_reply_invalid', 'holder_reply_invalid']) {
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
    const lease = await fixtureLease(t, endpoint, () => now);
    const run = () => requestImage({ lease, operationId: op(), prompt: 'a picture', now: () => now });
    assert.equal((await run()).ok, true);
    elapsed = REQUEST_DEADLINE_MS + 1;
    const late = await run();
    assert.equal(late.ok, false, 'a late picture must be refused');
    assert.equal(late.code, 'holder_timeout');
  });

  test('a longer caller deadline still expires at the maximum', async t => {
    let now = 0;
    const endpoint = createServer((req, res) => {
      req.resume();
      now += 120_000;
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store',
        'hvk-receipt': Buffer.alloc(32).toString('base64url') });
      res.end(png(1024, 1024));
    });
    const lease = await fixtureLease(t, endpoint, () => now);
    const delays = t.watchTimeouts();
    const result = await requestImage({ lease, operationId: op(), prompt: 'a picture',
      now: () => now, deadlineMs: 240_000 });
    assert.ok(delays().includes(120_000), 'the image timer must be capped at two minutes');
    assert.ok(!delays().includes(240_000));
    assert.equal(result.code, 'holder_timeout');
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

  test('an injected file reader must return a valid local discovery record', async t => {
    const { home, holder } = await setup(t);
    const record = JSON.parse(await readFile(holder.discoveryPath, 'utf8'));
    const forged = Buffer.from(JSON.stringify({ ...record, host: 'localhost' }));
    const fs = { ...fsPromises, async open(...args: Parameters<typeof fsPromises.open>) {
      const handle = await fsPromises.open(...args);
      return Object.assign(handle, {
        async read(buffer: Buffer, offset: number, length: number, position: number) {
          const bytesRead = forged.copy(buffer, offset, position, position + length);
          return { buffer, bytesRead };
        },
      });
    } };
    await assert.rejects(readHolderDiscovery({ hoaiHome: home, platform, fs }), isCode('holder_discovery_invalid'));
    assert.equal(holder.connections, 0);
  });

  test('discovery: a world readable file is holder_discovery_exposed', async t => {
    const { holder, discover } = await setup(t);
    await chmod(holder.discoveryPath, 0o644);
    await assert.rejects(discover(), isCode('holder_discovery_exposed'));
  }, windows);

  test('discovery refuses a file with an unknown device or inode', async t => {
    const { home, holder } = await setup(t);
    const stat = await fsPromises.lstat(holder.discoveryPath, { bigint: true });
    const fs = { ...fsPromises };
    Object.assign(fs, {
      lstat: (path: string) => path === holder.discoveryPath ? stat : fsPromises.lstat(path),
      open: async (...args: Parameters<typeof fsPromises.open>) => {
        const handle = await fsPromises.open(...args);
        return Object.assign(handle, { stat: async () => stat });
      },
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

  test('an ACL granting Everyone is holder_discovery_exposed', async t => {
    const { holder, discover } = await setup(t);
    execFileSync('icacls.exe', [holder.discoveryPath, '/grant', '*S-1-1-0:(R)'], { windowsHide: true });
    await assert.rejects(discover(), isCode('holder_discovery_exposed'));
  }, !windows);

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

  test('a copied discovery record is refused before connecting', async t => {
    const { discovery, holder } = await setup(t);
    await assert.rejects(openLease({ discovery: { ...discovery }, assignment: policy, identity: identity() }),
      isCode('holder_discovery_invalid'));
    assert.equal(holder.connections, 0);
  });

  test('a stale discovery record reaches no stranger', async t => {
    const { holder, discover } = await setup(t);
    const original = JSON.parse(await readFile(holder.discoveryPath, 'utf8'));
    let hits = 0;
    const stranger = createServer((_req, res) => { hits++; res.end(); });
    stranger.listen(0, '127.0.0.1');
    await once(stranger, 'listening');
    t.after(() => new Promise<void>(resolve => stranger.close(() => resolve())));
    const address = stranger.address();
    assert.ok(address && typeof address === 'object');
    await writeFile(holder.discoveryPath, JSON.stringify({ ...original, port: address.port }));
    const stale = await discover();
    await holder.stop();
    await assert.rejects(openLease({ discovery: stale, assignment: policy, identity: identity() }), isCode('holder_not_here'));
    assert.equal(hits, 0);
  });

  test('an image request to a holder that quit after its grant is holder_not_here: no byte was sent', async t => {
    const { lease, holder } = await setup(t);
    const grant = await lease();
    await holder.stop();
    assert.deepEqual(await send(grant), { ok: false, code: 'holder_not_here' });
    assert.equal(holder.claimCount, 0);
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
    for (const mode of ['receipt_with_key', 'png_text_chunk_key', 'png_after_iend', 'png_512', 'png_animated']) {
      holder.setMode(mode);
      assert.deepEqual(await send(grant), { ok: false, code: 'charged_image_rejected' }, mode);
    }
  });

  test('refusal text distinguishes parser setup from failures after the send', () => {
    assert.equal(LOCAL_REFUSALS.length, 21);
    for (const code of ['key_use_off', 'no_assigned_key', 'unverified_wake']) assert.ok(LOCAL_REFUSALS.includes(code), code);
    // Nothing reached the holder, or the holder refused before any claim: each says so and none says charged.
    for (const code of ['key_use_off', 'no_assigned_key', 'holder_not_here', 'limit_reached', 'outside_limit_reached',
      'person_limit_reached', 'policy_stopped']) {
      assert.match(refusalText(code), /no picture was made and nothing was charged/i, code);
      assert.doesNotMatch(refusalText(code), /may have been charged/, code);
    }
    assert.ok(LOCAL_REFUSALS.includes('holder_parser_unavailable'));
    assert.match(refusalText('holder_parser_unavailable'), /parser.*no image request was sent/i);
    assert.doesNotMatch(refusalText('holder_parser_unavailable'), /charged/i);
    for (const code of ['holder_timeout','holder_reply_invalid','charged_image_rejected'])
      assert.match(refusalText(code), /may have been charged/);
    for (const [code] of wire.REFUSALS) assert.ok(refusalText(code).length > 0);
  });

  test('every holder refusal code has its own text and keeps its code', () => {
    const fallback = refusalText('holder_reply_invalid');
    const texts = new Set<string>();
    for (const [code] of wire.REFUSALS) {
      assert.notEqual(refusalText(code), fallback, code + ' falls back to the invalid reply text');
      assert.equal(new VaultKeyRefusal(code).code, code);
      texts.add(refusalText(code));
    }
    assert.equal(texts.size, wire.REFUSALS.length, 'two holder codes share one text');
    for (const code of ['grant_invalid', 'proof_invalid', 'proof_expired', 'person_limit_reached'])
      assert.ok(wire.REFUSALS.some(([known]: [string]) => known === code), code + ' is a holder code');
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

  test('image requests check the lease port against discovery before sending', async t => {
    const { lease, holder, discovery } = await setup(t);
    const grant = await lease();
    const delays = t.watchTimeouts();
    for (const port of [0, 65536, 1.5, String(discovery.port), undefined]) {
      Object.assign(grant, { port });
      assert.deepEqual(await send(grant), { ok: false, code: 'holder_lease_invalid' });
    }
    const other = await setup(t);
    grant.port = other.discovery.port;
    assert.deepEqual(await send(grant), { ok: false, code: 'holder_lease_invalid' });
    assert.match(refusalText('holder_lease_invalid'), /no image request was sent/i);
    assert.doesNotMatch(refusalText('holder_lease_invalid'), /charged/i);
    assert.deepEqual(other.holder.remoteAddresses, []);
    assert.deepEqual(holder.remoteAddresses, []);
    assert.ok(!delays().includes(REQUEST_DEADLINE_MS));
    grant.port = discovery.port;
    assert.equal((await send(grant)).ok, true);
  });

  test('a lease near expiry does not cut a normal call short', async t => {
    let now = Date.now();
    let elapsed = () => 0;
    const clock = () => now + elapsed();
    const { lease, holder } = await setup(t, clock);
    const grant = await lease();
    now = grant.expiresAtMs - 31_000;
    assert.equal(leaseUsable(grant, now), true);
    const delays = t.watchTimeouts();
    elapsed = () => holder.claimCount ? 60_000 : 0;
    const result = await requestImage({ lease: grant, operationId: op(), prompt: 'a picture', now: clock });
    assert.ok(delays().includes(REQUEST_DEADLINE_MS), 'the request gets its full timer');
    assert.ok(clock() > grant.expiresAtMs);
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
    const lease = await fixtureLease(t, endpoint);
    assert.equal((await send(lease)).ok, true);
    for (mode of ['count', 'header bytes', 'body bytes']) {
      assert.deepEqual(await send(lease), { ok: false, code: 'charged_image_rejected' }, mode);
    }
    for (const names of headerSets) assert.deepEqual(names, ['authorization', 'content-length', 'content-type', 'host']);
  });
}
