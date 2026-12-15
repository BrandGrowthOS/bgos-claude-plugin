import { createHash, randomBytes } from 'node:crypto';
import { createServer as httpServer } from 'node:http';
import { createServer as channelServer } from 'node:net';
import { once } from 'node:events';
import { mkdir, writeFile, chmod, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { createWindowsVaultSecurity } from '../../lib/vault-host.mjs';

const require = createRequire(import.meta.url);
const wire = require('../../lib/vault-key-core/wire.cjs');
const vectors = require('../fixtures/vault-key/vectors.json');
const { png, FIXTURE_KEY } = require('../fixtures/vault-key/fake-provider.cjs');
const crypto = wire.nodeCrypto();
const seed = name => wire.b64uDecode(vectors.keys[name].seed);

export function signGrant(fields, holderKey) {
  return wire.signRecord('leaseGrant', fields, seed(holderKey), crypto);
}

async function* frames(socket) {
  let pending = Buffer.alloc(0);
  for await (const data of socket) {
    pending = Buffer.concat([pending, data]);
    while (pending.length >= 4) {
      const size = pending.readUInt32BE();
      if (!size || size > 65_536) throw Error('invalid frame');
      if (pending.length < size + 4) break;
      yield wire.unframe(pending.subarray(0, size + 4));
      pending = pending.subarray(size + 4);
    }
  }
}

function fixturePng(mode) {
  if (mode === 'png_512') return png(512, 512);
  const bytes = png(1024, 1024, { animated: mode === 'png_animated' });
  if (mode === 'png_after_iend') return Buffer.concat([bytes, Buffer.from([0])]);
  if (mode !== 'png_text_chunk_key') return bytes;
  const text = Buffer.from('fixture\0' + FIXTURE_KEY);
  const chunk = Buffer.alloc(text.length + 12);
  chunk.writeUInt32BE(text.length);
  chunk.write('tEXt', 4);
  text.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return Buffer.concat([bytes.subarray(0, -12), chunk, bytes.subarray(-12)]);
}

function refuse(res, code, extra = false) {
  const reply = wire.refusalReply(code);
  res.writeHead(reply.status, Object.fromEntries(reply.headers));
  res.end(extra ? Buffer.concat([reply.body, Buffer.from(' extra')]) : reply.body);
}

export async function startHolderStandIn({ hoaiHome, policy, holderKey = 'holderSigning',
  enrollmentId = policy.holderEnrollmentId, mode = 'ok', clock = Date.now, random = randomBytes },
  /** @type {import('node:net').Server | undefined} */ imageServer = undefined) {
  const folder = join(hoaiHome, '.hoai');
  // The desktop holder names its discovery record holder.json (its DISCOVERY_FILE).
  const discoveryPath = join(folder, 'holder.json');
  const windows = process.platform === 'win32';
  const endpoint = windows ? '\\\\.\\pipe\\hoai-vk-test-' + randomBytes(12).toString('hex') : join(folder, 'holder.sock');
  const channel = (windows ? 'pipe:' : 'unix:') + endpoint;
  const leases = new Map(), claims = new Map(), outcomes = new Map();
  const remoteAddresses = [], sockets = new Set();
  let connections = 0, imageConnections = 0, port, ownsDiscovery = false;
  const cancellation = new AbortController();
  const track = socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {});
  };

  async function handshake(socket) {
    let challenge, hello;
    for await (const bytes of frames(socket)) {
      if (!challenge) {
        hello = wire.decodeRecord('hello', bytes);
        challenge = { challenge: wire.b64uEncode(random(32)), clientNonce: hello.clientNonce,
          holderDeviceId: policy.holderDeviceId, holderEnrollmentId: enrollmentId, issuedAtMs: clock() };
        const signer = mode === 'challenge_by_other' ? 'otherDesktop' : holderKey;
        socket.write(wire.frame(wire.signRecord('challenge', challenge, seed(signer), crypto)));
        continue;
      }
      const at = clock();
      const checked = wire.checkLeaseRequest(bytes, { policy, challenge: challenge.challenge,
        challengeIssuedAtMs: challenge.issuedAtMs, challengeUsed: false, atMs: at }, crypto);
      let response;
      if (!checked.ok) {
        response = wire.encodeRecord('localRefusal', { code: checked.code });
      } else if (mode.startsWith('refuse:')) {
        response = wire.encodeRecord('localRefusal', { code: mode.slice(7) });
      } else {
        const leaseId = wire.b64uEncode(random(16));
        const pass = Buffer.from(random(32));
        const expiresAtMs = at + 300_000;
        leases.set(leaseId, { pass, expiresAtMs, keyRef: policy.keyRef });
        response = signGrant({ leaseId, clientNonce: mode === 'grant_other_nonce' ? wire.b64uEncode(random(32)) : hello.clientNonce,
          keyRef: policy.keyRef, purpose: 'image', port: mode === 'grant_other_port' ? (port === 65535 ? port - 1 : port + 1) : port,
          issuedAtMs: at, expiresAtMs, pass: wire.b64uEncode(pass) }, holderKey);
      }
      await new Promise((resolve, reject) => socket.end(wire.frame(response), error => error ? reject(error) : resolve()));
      return;
    }
  }

  async function handle(req, res) {
    remoteAddresses.push(req.socket.remoteAddress);
    const arrival = clock();
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 8192) return refuse(res, 'request_invalid');
      chunks.push(chunk);
    }
    const headers = [];
    for (let i = 0; i < req.rawHeaders.length; i += 2) headers.push(req.rawHeaders.slice(i, i + 2));
    const checked = wire.checkLoopbackRequest({ method: req.method, target: req.url, headers, body: Buffer.concat(chunks) }, { port });
    if (!checked.ok) return refuse(res, checked.code);
    const { op, lease, keyRef, prompt } = checked.request;
    const entry = leases.get(lease);
    if (!entry) return refuse(res, 'lease_unknown');
    if (entry.expiresAtMs <= arrival) return refuse(res, 'lease_expired');
    if (!wire.passEquals(checked.pass, wire.b64uEncode(entry.pass))) return refuse(res, 'pass_invalid');
    if (keyRef !== entry.keyRef) return refuse(res, 'key_unknown');
    const digest = createHash('sha256').update(prompt).digest('hex');
    const previous = claims.get(op);
    if (previous && previous.digest !== digest) return refuse(res, 'operation_reused');
    if (!previous) {
      if (mode.startsWith('refuse:')) return refuse(res, mode.slice(7));
      if (mode === 'refusal_with_extra_text') return refuse(res, 'request_invalid', true);
      claims.set(op, { digest, status: mode === 'redirect' ? 302 : 200 });
      outcomes.set(op, { mode, receipt: randomBytes(32).toString('base64url') });
    }
    const outcome = outcomes.get(op);
    if (outcome.mode === 'close_before_status') return res.destroy();
    if (outcome.mode === 'redirect') { res.writeHead(302, { Location: '/elsewhere' }); return res.end(); }
    if (outcome.mode.startsWith('slow:')) await delay(Number(outcome.mode.slice(5)), undefined, { signal: cancellation.signal });
    const body = fixturePng(outcome.mode);
    const reply = wire.imageReply(body, outcome.receipt);
    const head = Object.fromEntries(reply.headers);
    if (outcome.mode === 'receipt_with_key') head['hvk-receipt'] = FIXTURE_KEY;
    res.writeHead(200, { ...head, 'Content-Length': body.length });
    if (outcome.mode === 'close_mid_reply') {
      return res.write(body.subarray(0, 8), () => res.destroy());
    }
    res.end(body);
  }

  const local = channelServer(socket => {
    connections++;
    track(socket);
    socket.setTimeout(10_000, () => socket.destroy());
    handshake(socket).catch(() => socket.destroy());
  });
  const http = imageServer ?? httpServer((req, res) => handle(req, res).catch(() => res.destroy()));
  http.on('connection', socket => { imageConnections++; track(socket); });
  async function stop() {
    cancellation.abort();
    for (const socket of sockets) socket.destroy();
    for (const lease of leases.values()) lease.pass.fill(0);
    leases.clear();
    await Promise.all([local, http].filter(s => s.listening).map(s => new Promise(resolve => s.close(resolve))));
    if (ownsDiscovery) { await unlink(discoveryPath); ownsDiscovery = false; }
  }
  try {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const security = windows && createWindowsVaultSecurity();
    if (security) await security.restrictWindowsAcl(folder);
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    port = http.address().port;
    local.listen(endpoint);
    await once(local, 'listening');
    if (!windows) await chmod(endpoint, 0o600);
    const bytes = wire.encodeDiscovery({ v: 1, kind: 'hoai-vault-key-holder', host: '127.0.0.1',
      port, channel, holderEnrollmentId: enrollmentId, pid: process.pid });
    await writeFile(discoveryPath, bytes, { flag: 'wx', mode: 0o600 });
    ownsDiscovery = true;
    if (security) await security.restrictWindowsAcl(discoveryPath);
    return { discoveryPath, port, channel, claims, remoteAddresses,
      get claimCount() { return claims.size; }, get connections() { return connections; },
      get imageConnections() { return imageConnections; },
      setMode(next) { mode = next; },
      // The desktop holder closes every lease on a lock, sleep or update.
      forgetLeases() { for (const lease of leases.values()) lease.pass.fill(0); leases.clear(); },
      stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
