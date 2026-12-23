import * as fsPromises from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { connect as netConnect } from 'node:net';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import wire from '../vault-key-core/wire.cjs';
import { fileIdentityFromStat, sameKnownFile } from '../helper-account-launch.mjs';
import { createWindowsVaultSecurity } from '../vault-host.mjs';
import { sendLoopback } from './loopback.mjs';
import { checkPng, PNG_MAX } from './png-check.mjs';
import { VaultKeyRefusal } from './refusals.mjs';

export const REQUEST_DEADLINE_MS = 120_000;
const verifiedDiscoveries = new WeakSet();
const discoveryPorts = new WeakMap();
const crypto = wire.nodeCrypto();
const refuse = code => { throw new VaultKeyRefusal(code); };
const failed = code => ({ ok: false, code });
const refusals = wire.REFUSALS.map(([code]) => ({ code, ...wire.refusalReply(code) }));

function privateAcl(acl) {
  return acl && /^S-1-[0-9-]+$/.test(acl.userSid) && acl.ownerSid === acl.userSid && acl.protected === true &&
    Array.isArray(acl.entries) && acl.entries.some(e => e?.type === 'Allow' && e.sid === acl.userSid) &&
    acl.entries.every(e => e && Number.isInteger(e.rights) && e.rights > 0 &&
      (e.type === 'Deny' || (e.type === 'Allow' && e.sid === acl.userSid)));
}

/** The desktop holder's own name for its discovery record (its DISCOVERY_FILE). */
export const HOLDER_DISCOVERY_FILE = 'holder.json';

// Tests can supply a home and substitute I/O. Validate every record before marking it verified.
export async function readHolderDiscovery({ hoaiHome, platform = process.platform, fs = fsPromises, security = createWindowsVaultSecurity() }) {
  const folder = join(hoaiHome, '.hoai');
  const path = join(folder, HOLDER_DISCOVERY_FILE);
  let handle;
  try {
    if ((await fs.lstat(folder)).isSymbolicLink()) refuse('holder_discovery_exposed');
    const stat = await fs.lstat(path, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink()) refuse('holder_discovery_exposed');
    if (platform === 'win32') {
      let acl;
      try { acl = await security.readWindowsAcl(path); } catch {}
      if (!privateAcl(acl)) refuse('holder_discovery_exposed');
    } else if (stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o777n) !== 0o600n) {
      refuse('holder_discovery_exposed');
    }
    handle = await fs.open(path, constants.O_RDONLY | (platform === 'win32' ? 0 : constants.O_NOFOLLOW));
    const opened = await handle.stat({ bigint: true });
    if (!sameKnownFile(fileIdentityFromStat(opened), fileIdentityFromStat(stat)) || opened.ctimeNs !== stat.ctimeNs) {
      refuse('holder_discovery_exposed');
    }
    if (opened.size > 4096n) refuse('holder_discovery_invalid');
    const bytes = Buffer.alloc(4097);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const discovery = wire.decodeDiscovery(bytes.subarray(0, length));
    if (!discovery.channel.startsWith(platform === 'win32' ? 'pipe:' : 'unix:')) refuse('holder_discovery_invalid');
    verifiedDiscoveries.add(Object.freeze(discovery));
    return discovery;
  } catch (e) {
    if (e instanceof VaultKeyRefusal) throw e;
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') refuse('holder_not_here');
    if (['EACCES', 'EPERM', 'ELOOP'].includes(e?.code)) refuse('holder_discovery_exposed');
    refuse('holder_discovery_invalid');
  } finally {
    await handle?.close();
  }
}

async function* channelFrames(socket) {
  let bytes = Buffer.alloc(0);
  for await (const chunk of socket) {
    bytes = Buffer.concat([bytes, chunk]);
    while (bytes.length >= 4) {
      const size = bytes.readUInt32BE(0);
      if (!size || size > 65_536) refuse('holder_reply_invalid');
      if (bytes.length < size + 4) break;
      yield wire.unframe(bytes.subarray(0, size + 4));
      bytes = bytes.subarray(size + 4);
    }
  }
}

export async function openLease({ discovery, assignment, identity, now = Date.now, random = randomBytes, connect = netConnect }) {
  if (!verifiedDiscoveries.has(discovery)) refuse('holder_discovery_invalid');
  if (discovery.holderEnrollmentId !== assignment.holderEnrollmentId) refuse('holder_mismatch');
  let connected = false, socket, timer;
  try {
    socket = connect(discovery.channel.slice(5));
    timer = setTimeout(() => socket.destroy(new VaultKeyRefusal(connected ? 'holder_reply_invalid' : 'holder_not_here')), 10_000);
    await once(socket, 'connect');
    connected = true;
    const source = channelFrames(socket);
    async function receive() {
      const { done, value } = await source.next();
      if (done) refuse('holder_reply_invalid');
      let local;
      try { local = wire.decodeRecord('localRefusal', value); } catch {}
      if (local) refuse(local.code);
      return value;
    }
    const clientNonce = wire.b64uEncode(random(32));
    const { assistantId, pairingId } = identity;
    socket.write(wire.frame(wire.encodeRecord('hello', { clientNonce, assistantId, pairingId })));
    const verified = wire.checkChallenge(await receive(), { holderSigningPublic: assignment.holderSigningPublic,
      holderEnrollmentId: assignment.holderEnrollmentId, clientNonce, atMs: now() }, crypto);
    if (!verified.ok) refuse('challenge_invalid');
    const seed = Buffer.from(identity.seed);
    try {
      const request = wire.signRecord('leaseRequest', { challenge: verified.challenge.challenge, assistantId, pairingId,
        purpose: 'image', keyRef: assignment.keyRef, requestedAtMs: now() }, seed, crypto);
      socket.write(wire.frame(request));
    } finally { seed.fill(0); }
    const grant = wire.openSigned('leaseGrant', await receive(), assignment.holderSigningPublic, crypto);
    const at = now();
    if (grant.clientNonce !== clientNonce || grant.port !== discovery.port || grant.purpose !== 'image' ||
        grant.keyRef !== assignment.keyRef || grant.expiresAtMs <= at || grant.issuedAtMs > at + 300_000 ||
        grant.expiresAtMs - grant.issuedAtMs > wire.LEASE_MAX_MS) refuse('holder_reply_invalid');
    const lease = { leaseId: grant.leaseId, pass: Buffer.from(wire.b64uDecode(grant.pass, 32)),
      port: grant.port, keyRef: grant.keyRef, expiresAtMs: grant.expiresAtMs };
    discoveryPorts.set(lease, discovery.port);
    return lease;
  } catch (e) {
    if (e instanceof VaultKeyRefusal) throw e;
    throw new VaultKeyRefusal(connected ? 'holder_reply_invalid' : 'holder_not_here');
  } finally {
    clearTimeout(timer);
    socket?.destroy();
  }
}

export function dropLease(lease) {
  if (lease) { lease.pass.fill(0); lease.expiresAtMs = 0; }
}

export function leaseUsable(lease, nowMs) {
  return Boolean(lease && lease.expiresAtMs > 0 && lease.expiresAtMs - nowMs >= 30_000);
}

function imageReceipt(res) {
  const receipt = res.headers['hvk-receipt'];
  if (res.headers['content-type'] !== 'image/png' || res.headers['cache-control'] !== 'no-store' ||
      typeof receipt !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(receipt)) refuse('charged_image_rejected');
  wire.b64uDecode(receipt, 32);
  return receipt;
}

// The HTTP response event requires complete headers. Observe the status line
// separately so a disconnect during headers retains the holder's charge state.
function observeStatus(socket, onSuccess) {
  let line = '', readingStatus = true, blockBytes = 0;
  const stop = () => socket.off('data', inspect);
  function inspect(chunk) {
    let start = 0;
    while (start < chunk.length) {
      const lf = chunk.indexOf(10, start);
      const end = lf === -1 ? chunk.length : lf + 1;
      blockBytes += end - start;
      if (blockBytes > 8192) return stop();
      line += chunk.toString('latin1', start, end);
      if (lf === -1) return;
      if (readingStatus) {
        const match = /^HTTP\/1\.[01] (\d{3})(?: [\t\x20-\x7e\x80-\xff]*)?\r\n$/.exec(line);
        if (match?.[1] === '200') onSuccess();
        if (!match || !match[1].startsWith('1')) return stop();
        readingStatus = false;
      } else if (line === '\r\n') {
        readingStatus = true;
        blockBytes = 0;
      }
      line = '';
      start = end;
    }
  }
  socket.prependListener('data', inspect);
  socket.once('close', stop);
}

export async function requestImage({ lease, operationId, prompt, now = Date.now, deadlineMs = REQUEST_DEADLINE_MS }) {
  if (!leaseUsable(lease, now())) return failed('lease_expired');
  const port = lease.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port !== discoveryPorts.get(lease)) {
    return failed('holder_lease_invalid');
  }
  const timeoutMs = Math.min(REQUEST_DEADLINE_MS, Math.max(0, Number(deadlineMs) || 0));
  let body;
  try { body = wire.encodeImageRequest({ v: 1, lease: lease.leaseId, keyRef: lease.keyRef, op: operationId, prompt }); }
  catch { return failed('prompt_invalid'); }
  return new Promise(resolve => {
    let req, timer, deadlineAt, seenSuccess = false, settled = false, connected = false;
    const finish = (result, completedAt = now()) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(deadlineAt !== undefined && completedAt >= deadlineAt ? failed('holder_timeout') : result);
    };
    // A socket that never connected sent no byte, so the holder claimed nothing: the holder is not running
    // there (it quit or restarted since its grant). Once connected, a failure may follow a claim.
    const invalid = () => finish(failed(!connected ? 'holder_not_here'
      : seenSuccess ? 'charged_image_rejected' : 'holder_reply_invalid'));
    async function receive(res) {
      seenSuccess = res.statusCode === 200;
      try {
        const names = res.rawHeaders.filter((_, i) => i % 2 === 0).map(name => name.toLowerCase());
        if (names.length > 32 || new Set(names).size !== names.length) return invalid();
        const receipt = seenSuccess ? imageReceipt(res) : null;
        const candidates = seenSuccess ? [] : refusals.filter(r => r.status === res.statusCode);
        if (!seenSuccess && (!candidates.length || res.headers['content-type'] !== 'application/json' ||
            res.headers['cache-control'] !== 'no-store')) return invalid();
        const limit = seenSuccess ? PNG_MAX : Math.max(...candidates.map(r => r.body.length));
        if (Number(res.headers['content-length']) > limit) return invalid();
        const chunks = [];
        let length = 0;
        for await (const chunk of res) {
          length += chunk.length;
          if (length > limit) return invalid();
          chunks.push(chunk);
        }
        if (!res.complete) return invalid();
        const arrivedAt = now();
        if (arrivedAt >= deadlineAt) return finish(failed('holder_timeout'), arrivedAt);
        const bytes = Buffer.concat(chunks, length);
        if (seenSuccess) {
          checkPng(bytes);
          return finish({ ok: true, png: bytes, receipt }, arrivedAt);
        }
        const reply = candidates.find(r => bytes.equals(r.body));
        finish(failed(reply?.code ?? 'holder_reply_invalid'), arrivedAt);
      } catch { invalid(); }
      finally { res.destroy(); }
    }
    try {
      const headers = { Host: '127.0.0.1:' + port, 'Content-Type': 'application/json',
        'Content-Length': body.length, Authorization: 'HVK1 ' + lease.pass.toString('base64url') };
      const observe = socket => {
        socket.once('connect', () => { connected = true; });
        observeStatus(socket, () => { seenSuccess = true; });
      };
      deadlineAt = now() + timeoutMs;
      req = sendLoopback(port, headers, body, receive, observe, invalid);
      if (req === null) return resolve(failed('holder_parser_unavailable'));
      timer = setTimeout(() => { finish(failed('holder_timeout')); req.destroy(); }, timeoutMs);
    } catch { finish(failed('holder_reply_invalid')); req?.destroy(); }
  });
}
