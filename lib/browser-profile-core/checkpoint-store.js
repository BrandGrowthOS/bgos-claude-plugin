"use strict";

// Trusted main/host code only. This is an encrypted local recovery journal,
// never writer authority or evidence of the server's current head. Callers
// supply fresh authority and enrolled endpoint pins on every read and write.
// The containing user directory and OS account are trusted. Node has no
// portable dirfd-relative rename, and this is not an administrator/same-user
// isolation boundary. Windows requires the caller's private userData ACLs.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const codec = require("./crypto");
const { sameFile, knownNumbers, numbersDiffer, lstatWhole, statWhole } = require("./file-numbers");
const MAX_RECORD_BYTES = codec.MAX_WIRE_BYTES + 16 * 1024;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const HASH = /^[a-f0-9]{64}$/;
const SCOPE = ["actingUserId", "assistantId", "profileId", "endpointId", "keyFingerprint", "grantVersion"];
const SOURCE = ["endpointId", "bootId", "runtimeId", "sessionId", "writerEpoch"];
const DESTINATION = ["endpointId", "bootId", "runtimeId", "sessionId", "grantVersion", "keyFingerprint"];
const fail = (code = "profile_checkpoint_refused") => Object.assign(new Error(code), { code });
const positive = value => Number.isSafeInteger(value) && value > 0;
const sha = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
async function authority(check) {
  if (typeof check !== "function") throw fail();
  try { if (await check() === false) throw fail(); }
  catch (error) { if (error?.code?.startsWith("profile_checkpoint_")) throw error; throw fail(); }
}

function exact(value, keys) {
  if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw fail();
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(descriptors).length !== keys.length || keys.some(key => !Object.hasOwn(descriptors, key) ||
      !Object.hasOwn(descriptors[key], "value") || !descriptors[key].enumerable)) throw fail();
  return value;
}
// Arrays keep their order: a version 2 manifest and packet carry lists.
function canonical(value) {
  const sort = object => Array.isArray(object) ? object.map(sort) : object && typeof object === "object" ? Object.fromEntries(Object.keys(object).sort().map(key => [key, sort(object[key])])) : object;
  return JSON.stringify(sort(value));
}
function frozen(value) {
  if (value && typeof value === "object") { for (const item of Object.values(value)) frozen(item); Object.freeze(value); }
  return value;
}
function scopeOf(value) {
  exact(value, SCOPE);
  if (!["actingUserId", "profileId", "endpointId"].every(key => typeof value[key] === "string" && ID.test(value[key])) ||
      !positive(value.assistantId) || !positive(value.grantVersion) || typeof value.keyFingerprint !== "string" || !HASH.test(value.keyFingerprint)) throw fail();
  return frozen({ ...value });
}
function headOf(value) {
  exact(value, ["manifestHash", "revision", "keyEpoch"]);
  if (typeof value.manifestHash !== "string" || !HASH.test(value.manifestHash) || !positive(value.revision) || !positive(value.keyEpoch)) throw fail();
  return frozen({ ...value });
}
function binary(value, maximum, length) {
  if (typeof value !== "string" || !value.length || value.length > Math.ceil(maximum * 4 / 3) + 4 || !/^[A-Za-z0-9_-]+$/.test(value)) throw fail();
  const bytes = Buffer.from(value, "base64url");
  if (bytes.length > maximum || length !== undefined && bytes.length !== length || bytes.toString("base64url") !== value) throw fail();
  return bytes;
}
function encryptedPacket(checkpoint) {
  if (typeof checkpoint.ciphertext !== "string" || !checkpoint.ciphertext.length || checkpoint.ciphertext.length > codec.MAX_WIRE_BYTES ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(checkpoint.ciphertext)) throw fail();
  const bytes = Buffer.from(checkpoint.ciphertext, "base64");
  if (bytes.length > codec.MAX_PACKET_BYTES || bytes.toString("base64") !== checkpoint.ciphertext ||
      bytes.length !== checkpoint.manifest.ciphertextBytes || sha(bytes) !== checkpoint.manifest.ciphertextHash) throw fail();
  const packet = JSON.parse(bytes.toString("utf8")), version = checkpoint.manifest.version;
  // Version 1 has one wrapped key; version 2 one per signed recipient, in the
  // manifest's order (S3's checkpointPacket), and a canonical ephemeral key.
  exact(packet, ["version", "content", version === 2 ? "wrappedKeys" : "wrappedKey"]);
  if (packet.version !== version || ![1, 2].includes(version)) throw fail();
  const recipients = version === 2 ? checkpoint.manifest.recipients : null;
  if (version === 2 && (!Array.isArray(packet.wrappedKeys) || packet.wrappedKeys.length !== recipients.length)) throw fail();
  const wrapped = version === 2 ? packet.wrappedKeys : [packet.wrappedKey];
  exact(packet.content, ["iv", "ciphertext", "tag"]);
  wrapped.forEach((box, index) => {
    exact(box, version === 2 ? ["endpointId", "ephemeralPublicKey", "salt", "iv", "ciphertext", "tag"] : ["ephemeralPublicKey", "salt", "iv", "ciphertext", "tag"]);
    if (version === 2 && box.endpointId !== recipients[index].endpointId) throw fail();
  });
  for (const envelope of [packet.content, ...wrapped]) { binary(envelope.iv, 12, 12); binary(envelope.tag, 16, 16); }
  binary(packet.content.ciphertext, codec.MAX_PLAINTEXT_BYTES);
  for (const box of wrapped) {
    binary(box.ciphertext, 32, 32); binary(box.salt, 32, 32);
    const encoded = binary(box.ephemeralPublicKey, 44, 44);
    const key = crypto.createPublicKey({ key: encoded, format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "x25519" || !key.export({ format: "der", type: "spki" }).equals(encoded)) throw fail();
    if (version === 2 && (encoded[43] & 0x80 || !below(encoded.subarray(12), X25519_P))) throw fail();
  }
  if (canonical(packet) !== bytes.toString("utf8")) throw fail();
}
const X25519_P = Buffer.from("edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", "hex");
// Little-endian u below p: X25519 would otherwise accept a second encoding.
function below(u, p) {
  for (let index = 31; index >= 0; index--) if (u[index] !== p[index]) return u[index] < p[index];
  return false;
}
// S3's human readdress lets another computer a version 2 copy was sealed to
// take it: the scope must be one signed recipients row exactly.
const listedRecipient = (manifest, scope) => manifest.version === 2 && manifest.recipients.some(row =>
  row.endpointId === scope.endpointId && row.keyFingerprint === scope.keyFingerprint && row.grantVersion === scope.grantVersion);
function validateRecord(value, scope, expectedHead) {
  if (!value || typeof value !== "object") throw fail();
  const version = Object.getOwnPropertyDescriptor(value, "version")?.value;
  exact(value, ["version", "scope", "manifestHash", "checkpoint", "receipt", "receiptSignature", ...(version === 2 || version === 3 ? ["readdress"] : [])]);
  if (![1, 2, 3].includes(version) || canonical(scopeOf(value.scope)) !== canonical(scope)) throw fail();
  exact(value.checkpoint, ["manifest", "manifestSignature", "ciphertext"]);
  const manifest = value.checkpoint.manifest;
  if (codec.manifestHash(manifest) !== value.manifestHash || manifest.actingUserId !== scope.actingUserId ||
      manifest.profileId !== scope.profileId || manifest.assistantId !== scope.assistantId) throw fail();
  if (expectedHead && (value.manifestHash !== expectedHead.manifestHash || manifest.revision !== expectedHead.revision || manifest.keyEpoch !== expectedHead.keyEpoch)) throw fail("profile_checkpoint_stale");
  binary(value.checkpoint.manifestSignature, 64, 64); binary(value.receiptSignature, 64, 64);
  encryptedPacket(value.checkpoint);
  const receipt = value.receipt;
  const kind = receipt && Object.getOwnPropertyDescriptor(receipt, "kind");
  if (!kind || !Object.hasOwn(kind, "value")) throw fail();
  if (kind.value === "source-stopped") {
    if (version !== 1) throw fail();
    exact(receipt, ["version", "kind", "profileId", "transitionId", "manifestHash", "revision", "source", "stopped"]);
    exact(receipt.source, SOURCE);
    if (receipt.stopped !== true || canonical(receipt.source) !== canonical(manifest.source) || scope.endpointId !== manifest.source.endpointId) throw fail();
  } else if (kind.value === "destination-staged") {
    exact(receipt, ["version", "kind", "profileId", "transitionId", "manifestHash", "revision", "destination", "stagedInactive"]);
    exact(receipt.destination, DESTINATION);
    // Only a record version 2 human readdress may be held by a listed computer
    // other than the sealed destination; its document is checked below.
    const sealed = scope.endpointId === manifest.destination.endpointId && scope.keyFingerprint === manifest.destination.keyFingerprint &&
      scope.grantVersion === manifest.destination.grantVersion;
    if (receipt.stagedInactive !== true || version === 1 && canonical(receipt.destination) !== canonical(manifest.destination) ||
        !sealed && !(version === 2 && listedRecipient(manifest, scope))) throw fail();
  } else throw fail();
  if (receipt.version !== 1 || receipt.profileId !== manifest.profileId || version === 1 && receipt.transitionId !== manifest.transitionId ||
      receipt.manifestHash !== value.manifestHash || receipt.revision !== manifest.revision) throw fail();
  if (version === 2 || version === 3) {
    exact(value.readdress, ["document", "signature", ...(version === 3 ? ["agentRetirement"] : [])]); binary(value.readdress.signature, 64, 64);
    const document = value.readdress.document;
    const ended = version === 2 && Object.hasOwn(document || {}, "capsuleWriterEpoch");
    exact(document, ["version", "kind", "profileId", "actingUserId", "assistantId", "transitionId", "expectedTransitionId", "manifestHash", "expectedRevision", "expectedWriterEpoch", "expectedKeyEpoch", "destination", ...(ended ? ["capsuleWriterEpoch"] : [])]);
    if (ended && (!Number.isSafeInteger(document.expectedWriterEpoch) || document.expectedWriterEpoch <= document.capsuleWriterEpoch)) throw fail();
    exact(document.destination, DESTINATION);
    const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
    if (document.version !== 1 || document.kind !== (version === 3 ? "agent-stopped-head-readdress" : "stopped-head-readdress") || document.profileId !== manifest.profileId || document.actingUserId !== manifest.actingUserId || document.assistantId !== manifest.assistantId ||
        !uuid.test(document.transitionId) || !uuid.test(document.expectedTransitionId) || document.transitionId === document.expectedTransitionId || document.transitionId === manifest.transitionId ||
        document.transitionId !== receipt.transitionId || document.manifestHash !== value.manifestHash || document.expectedRevision !== manifest.revision || document.expectedKeyEpoch !== manifest.keyEpoch || (ended ? document.capsuleWriterEpoch : document.expectedWriterEpoch) !== manifest.source.writerEpoch ||
        canonical(document.destination) !== canonical(receipt.destination) || document.destination.endpointId !== scope.endpointId || document.destination.keyFingerprint !== scope.keyFingerprint || document.destination.grantVersion !== scope.grantVersion ||
        ["bootId", "runtimeId", "sessionId"].some(key => typeof document.destination[key] !== "string" || !ID.test(document.destination[key]) || document.destination[key].length > 128 || document.destination[key] === manifest.destination[key])) throw fail();
    if (version === 3) {
      exact(value.readdress.agentRetirement, ["document", "signature"]); binary(value.readdress.agentRetirement.signature, 64, 64);
      const retired = value.readdress.agentRetirement.document;
      exact(retired, ["version", "kind", "profileId", "authority", "transitionId", "manifestHash", "revision", "destination"]);
      if (retired.version !== 1 || retired.kind !== "agent-runtime-retire" || retired.profileId !== manifest.profileId || retired.transitionId !== manifest.transitionId || retired.manifestHash !== value.manifestHash || retired.revision !== manifest.revision || manifest.source.endpointId !== scope.endpointId || canonical(retired.destination) !== canonical(manifest.destination)) throw fail();
    }
  }
  return value;
}

class EncryptedCheckpointStore {
  constructor({ dir, verifyRecord, verifyAgentRecord = null, filesystem = fs.promises, platform = process.platform }) {
    if (typeof dir !== "string" || !path.isAbsolute(dir) || typeof verifyRecord !== "function" || verifyAgentRecord !== null && typeof verifyAgentRecord !== "function") throw fail();
    this.dir = path.resolve(dir); this.verifyRecord = verifyRecord; this.verifyAgentRecord = verifyAgentRecord; this.fs = filesystem; this.platform = platform; this.busy = new Set();
  }
  // Acknowledging an older server head must keep the newer source journal
  // intact until a subsequent close atomically replaces it.
  endedHeadStages() {
    if (!this.endedStages) this.endedStages = new EncryptedCheckpointStore({dir:path.join(this.dir,"ended-head-stages"),
      verifyRecord:value => this.verifyRecord(value), filesystem:this.fs, platform:this.platform});
    this.endedStages.stageStore = true;
    return this.endedStages;
  }
  _paths(scope) {
    const directory = path.join(this.dir, sha(Buffer.from(canonical(scope))));
    return { directory, file: path.join(directory, "checkpoint.json") };
  }
  async _syncDirectory(directory) {
    // Node cannot promise atomic rename metadata durability after power loss on
    // Windows. Keep this limitation explicit even when the file was synced.
    if (this.platform === "win32") return false;
    let handle;
    try {
      handle = await this.fs.open(directory, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY || 0) | (fs.constants.O_NOFOLLOW || 0));
      await handle.sync(); return true;
    } catch (error) {
      if (["EINVAL", "ENOTSUP", "ENOSYS", "EISDIR"].includes(error?.code)) return false;
      throw error;
    } finally { await handle?.close(); }
  }
  _directoryStat(stat, privateDirectory) {
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw fail();
    if (privateDirectory && this.platform !== "win32" && ((stat.mode & 0o077) !== 0 || typeof process.getuid === "function" && stat.uid !== process.getuid())) throw fail();
  }
  async _directory(directory, create) {
    const root = path.parse(directory).root, parts = directory.slice(root.length).split(path.sep).filter(Boolean);
    let current = root, result, synced = true;
    for (const part of parts) {
      current = path.join(current, part);
      try { result = await lstatWhole(this.fs, current); }
      catch (error) {
        if (error?.code !== "ENOENT" || !create) { if (error?.code === "ENOENT") return null; throw error; }
        try { await this.fs.mkdir(current, { mode: 0o700 }); } catch (raced) { if (raced?.code !== "EEXIST") throw raced; }
        result = await lstatWhole(this.fs, current); synced = await this._syncDirectory(path.dirname(current)) && synced;
      }
      this._directoryStat(result, current === this.dir || path.dirname(current) === this.dir);
    }
    return { stat: result, synced };
  }
  _sameFile(a, b) { return sameFile(a, b); }
  async _assertDirectory(directory, expected) {
    const current = await this._directory(directory, false);
    if (!current) throw fail();
    // A folder on a drive that gives no file numbers cannot be followed, so
    // its own reason lets the person be told the drive is why. A folder with a
    // number both looks give that changed, or whose numbers are all known,
    // keeps the generic refusal.
    if (!this._sameFile(current.stat, expected)) throw fail(numbersDiffer(current.stat, expected) || knownNumbers(current.stat) && knownNumbers(expected) ? undefined : "profile_checkpoint_numbers_unknown");
  }
  _fileStat(stat) {
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || !Number.isSafeInteger(stat.size) || stat.size < 1 || stat.size > MAX_RECORD_BYTES ||
        this.platform !== "win32" && ((stat.mode & 0o077) !== 0 || typeof process.getuid === "function" && stat.uid !== process.getuid())) throw fail();
  }
  async _existing(file) {
    try { const stat = await lstatWhole(this.fs, file); this._fileStat(stat); return stat; }
    catch (error) { if (error?.code === "ENOENT") return null; throw error; }
  }
  async _verified(record, scope, expectedHead, assertCurrent) {
    validateRecord(record, scope, expectedHead);
    // Pin verification is injected by trusted code, never deserialized from the
    // record. Verify manifest/receipt and the v2 readdress request signatures
    // against fresh enrolled identities. A local request is not a server ACK.
    if (await this.verifyRecord({ record, scope, expectedHead: expectedHead || null }) !== true) throw fail();
    if (record.version === 3 && (typeof this.verifyAgentRecord !== "function" || await this.verifyAgentRecord({ record, scope, expectedHead: expectedHead || null }) !== true)) throw fail();
    await assertCurrent();
  }
  async _run(scope, check, work, keepReadError = false) {
    scope = scopeOf(scope);
    if (typeof check !== "function") throw fail();
    const paths = this._paths(scope);
    if (this.busy.has(paths.directory)) throw fail("profile_checkpoint_busy");
    this.busy.add(paths.directory);
    const current = () => authority(check);
    try { await current(); return await work(scope, paths, current); }
    catch (error) {
      if (error?.code?.startsWith("profile_checkpoint_")) throw error;
      if (keepReadError && error?.syscall) throw fail("profile_checkpoint_read_unavailable");
      throw fail();
    } finally { this.busy.delete(paths.directory); }
  }
  async write({ scope, checkpoint, manifestHash, receipt, receiptSignature, readdress, assertCurrent }) {
    // Validate before JSON serialization so accessors or cyclic payloads cannot
    // run during the first asynchronous authority check.
    const version = readdress === undefined ? 1 : readdress && Object.getOwnPropertyDescriptor(readdress, "agentRetirement") ? 3 : 2;
    const raw = { version, scope: scopeOf(scope), checkpoint, manifestHash, receipt, receiptSignature, ...(readdress === undefined ? {} : { readdress }) };
    validateRecord(raw, raw.scope);
    const encoded = Buffer.from(canonical(raw));
    if (encoded.length > MAX_RECORD_BYTES) throw fail();
    const record = frozen(JSON.parse(encoded.toString("utf8")));
    return this._run(record.scope, assertCurrent, async (bound, paths, check) => {
      await this._verified(record, bound, null, check);
      return this._writeBytes(record, encoded, paths, check);
    });
  }
  async _writeBytes(record, encoded, paths, check) {
    const directory = await this._directory(paths.directory, true);
    await this._existing(paths.file); await check(); await this._assertDirectory(paths.directory, directory.stat);
    // Creating the temporary file changes the directory. On a coarse clock that change
    // can be invisible until after rename, too late to refuse publishing the checkpoint.
    if (!knownNumbers(directory.stat)) throw fail("profile_checkpoint_numbers_unknown");
    const temporary = path.join(paths.directory, `.checkpoint-${crypto.randomUUID()}.tmp`);
    let handle, renamed = false;
    try {
      handle = await this.fs.open(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
      await handle.writeFile(encoded); await handle.sync(); await handle.close(); handle = null;
      await check(); await this._assertDirectory(paths.directory, directory.stat); await this._existing(paths.file);
      await check(); await this.fs.rename(temporary, paths.file); renamed = true;
      const directorySynced = await this._syncDirectory(paths.directory) && directory.synced;
      await check(); await this._assertDirectory(paths.directory, directory.stat);
      return { record, durability: Object.freeze({ fileSynced: true, directorySynced, powerLossDurability: directorySynced ? "filesystem-dependent" : "not-guaranteed" }) };
    } finally {
      await handle?.close();
      if (!renamed) await this.fs.unlink(temporary).catch(error => { if (error?.code !== "ENOENT") throw error; });
    }
  }
  async read({ scope, expectedHead, assertCurrent }) {
    const head = headOf(expectedHead);
    return this._read(scope, head, assertCurrent);
  }
  // A source receipt precedes the scope at the end of every canonical stopped journal.
  // These hints select profiles to inspect. Only the normal full read can authorize replay.
  async stoppedScopes(owner, assertCurrent) {
    await authority(assertCurrent);
    if (!await this._directory(this.dir, false)) return [];
    const agents = new Set();
    for await (const entry of await this.fs.opendir(this.dir)) {
      await authority(assertCurrent);
      if (!entry.isDirectory() || !HASH.test(entry.name)) continue;
      const directory = path.join(this.dir, entry.name);
      try {
        const scope = await this._stoppedScope(directory);
        if (scope?.actingUserId === owner) agents.add(scope.assistantId);
      } catch (error) {
        // A bad or concurrently replaced journal must not conceal another agent's pending save.
        if (!["ENOENT", "EACCES", "EPERM", "ELOOP"].includes(error?.code) && !error?.code?.startsWith("profile_checkpoint_")) throw error;
      }
    }
    await authority(assertCurrent);
    return [...agents];
  }
  async _stoppedScope(directory) {
    if (!await this._directory(directory, false)) return null;
    const file = path.join(directory, "checkpoint.json"), stat = await this._existing(file);
    if (!stat) return null;
    const handle = await this.fs.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const opened = await statWhole(handle);
      this._fileStat(opened);
      if (!this._sameFile(stat, opened)) return null;
      const length = Math.min(8192, opened.size), buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, opened.size - length);
      if (bytesRead !== length) return null;
      const tail = buffer.toString("utf8"), offset = tail.lastIndexOf(',"receipt":');
      if (offset < 0) return null;
      let hint;
      try { hint = JSON.parse("{" + tail.slice(offset + 1)); } catch { return null; }
      if (hint.receipt?.kind !== "source-stopped") return null;
      const scope = scopeOf(hint.scope);
      return this._paths(scope).directory === directory ? scope : null;
    } finally { await handle.close(); }
  }
  // A revision-zero start has no server capsule or staged transition. Keep a
  // detached local signature tying the verified older stop to the exact new writer.
  async saveEmptyReopen(scope, signature, assertCurrent) {
    const bytes = binary(signature, 64, 64);
    return this._run(scope, assertCurrent, (_bound, paths, check) =>
      this._writeBytes(null, bytes, {directory:paths.directory, file:path.join(paths.directory,"empty-reopen.sig")}, check));
  }
  async readEmptyReopen(scope, assertCurrent) {
    return this._run(scope, assertCurrent, async (_bound, paths, check) => {
      const directory = await this._directory(paths.directory, false);
      if (!directory) return null;
      const file = path.join(paths.directory, "empty-reopen.sig"), before = await this._existing(file);
      if (!before) return null;
      if (before.size !== 64) throw fail();
      const handle = await this.fs.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      try {
        const stat = await statWhole(handle); this._fileStat(stat);
        if (!this._sameFile(stat,before) || stat.size !== 64) throw fail();
        const bytes = Buffer.alloc(64);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
          if (!bytesRead) throw fail();
          offset += bytesRead;
        }
        const after = await this._existing(file);
        if (!after || after.size !== bytes.length || !this._sameFile(stat,after) || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw fail();
        await this._assertDirectory(paths.directory,directory.stat); await check();
        return bytes.toString("base64url");
      } finally { await handle.close(); }
    });
  }
  async inspectCandidate({ scope, assertCurrent }) {
    // A signed local candidate can predate an uncertain HTTP write. Discovery
    // returns advisory metadata only and never supplies a current server head,
    // ciphertext, execution authority or permission to replay that write.
    const record = await this._read(scope, null, assertCurrent);
    await authority(assertCurrent);
    if (!record) return null;
    const manifest = record.checkpoint.manifest;
    return frozen({ kind: "verified-local-candidate", scope: record.scope, manifestHash: record.manifestHash,
      revision: manifest.revision, keyEpoch: manifest.keyEpoch, cryptoTransitionId: manifest.transitionId,
      coordinatorTransitionId: record.receipt.transitionId, receiptKind: record.receipt.kind,
      source: manifest.source, destination: manifest.destination });
  }
  // A changed destination may no longer verify as a recipient. This read proves
  // only what the local source signed and returns no checkpoint for upload or restore.
  inspectSourceStop({ scope, sourceIdentity, assertCurrent }) {
    if (sourceIdentity?.endpointId !== scope.endpointId || codec.identityFingerprint(sourceIdentity) !== scope.keyFingerprint) throw fail();
    return this._read(scope, null, assertCurrent, sourceIdentity);
  }
  async editsAfterEnd({scope, sourceIdentity, profile, assertCurrent}) {
    // A former destination's grant may have changed. Only the source's two
    // signatures authenticate this old capture. Only a current named recipient
    // can unwrap it. Consult this reader after a fresh server stopped-head read.
    if (!profile?.stoppedAfterEnd || !["stopped","staged"].includes(profile.writerState) ||
        profile.id !== scope.profileId || profile.actingUserId !== scope.actingUserId || profile.assistantId !== scope.assistantId ||
        profile.endpointId !== scope.endpointId || sourceIdentity?.endpointId !== scope.endpointId ||
        codec.identityFingerprint(sourceIdentity) !== scope.keyFingerprint) throw fail();
    return this._read(scope, null, assertCurrent, sourceIdentity, null, profile);
  }
  preserveSourceStop({ scope, sourceIdentity, expectedManifest, assertCurrent }) {
    if (!expectedManifest || sourceIdentity?.endpointId !== scope.endpointId ||
        codec.identityFingerprint(sourceIdentity) !== scope.keyFingerprint) throw fail();
    return this._read(scope, null, assertCurrent, sourceIdentity, expectedManifest);
  }
  async _read(scope, head, assertCurrent, sourceIdentity = null, preserveManifest = null, ended = null) {
    return this._run(scope, assertCurrent, async (bound, paths, check) => {
      const directory = await this._directory(paths.directory, false);
      if (!directory) { await check(); return null; }
      const before = await this._existing(paths.file);
      if (!before) { await check(); return null; }
      let handle;
      try {
        handle = await this.fs.open(paths.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        const stat = await statWhole(handle); this._fileStat(stat);
        if (!this._sameFile(before, stat)) throw fail();
        const bytes = Buffer.alloc(stat.size + 1); let used = 0;
        while (used < bytes.length) { const { bytesRead } = await handle.read(bytes, used, bytes.length - used, used); if (!bytesRead) break; used += bytesRead; }
        if (used !== stat.size) throw fail();
        const after = await statWhole(handle); this._fileStat(after);
        if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw fail();
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used)), parsed = JSON.parse(text);
        // Only our canonical encrypted schema is a journal. Plaintext exports,
        // duplicate keys and incidental JSON files are never accepted.
        if (canonical(parsed) !== text) throw fail();
        const record = frozen(validateRecord(parsed, bound, head));
        if (sourceIdentity) {
          if (record.receipt.kind !== "source-stopped") {
            if (ended) { await check(); return null; }
            throw fail();
          }
          const key = crypto.createPublicKey({ key: Buffer.from(sourceIdentity.signingPublicKey, "base64url"), format: "der", type: "spki" });
          if (key.asymmetricKeyType !== "ed25519" ||
              !crypto.verify(null, codec.canonicalManifest(record.checkpoint.manifest), key, Buffer.from(record.checkpoint.manifestSignature, "base64url")) ||
              !crypto.verify(null, Buffer.from(canonical(record.receipt)), key, Buffer.from(record.receiptSignature, "base64url"))) throw fail();
        } else await this._verified(record, bound, head, check);
        const current = await this._existing(paths.file);
        if (!current || !this._sameFile(stat, current) || current.size !== stat.size || current.mtimeMs !== stat.mtimeMs || current.ctimeMs !== stat.ctimeMs) throw fail();
        await this._assertDirectory(paths.directory, directory.stat); await check();
        if (ended) {
          const manifest = record.checkpoint.manifest;
          if (manifest.revision !== ended.revision + 1 || manifest.previousManifestHash !== ended.headManifestHash ||
              manifest.keyEpoch !== ended.contentKeyEpoch || manifest.source.writerEpoch + 1 !== ended.writerEpoch ||
              ["bootId","runtimeId","sessionId","endpointId"].some(key => manifest.source[key] !== ended[key])) return null;
          const recipients = manifest.version === 2 ? manifest.recipients : [manifest.destination];
          if (recipients.some(row => row.endpointId === bound.endpointId && row.keyFingerprint === bound.keyFingerprint &&
              row.grantVersion === bound.grantVersion)) return record;
          preserveManifest = manifest;
        }
        if (preserveManifest) {
          if (canonical(preserveManifest) !== canonical(record.checkpoint.manifest)) throw fail();
          // This computer can authenticate a stop even when only its named
          // recipient can decrypt it. Keep the original encrypted bytes across
          // later closes without making this archive a discovery or replay door.
          const file = path.join(paths.directory, "pending-" + record.manifestHash + ".json");
          try { await this._writeBytes(record, bytes.subarray(0, used), {directory:paths.directory, file}, check); }
          catch { throw fail("profile_checkpoint_preserve_failed"); }
          return ended ? null : true;
        }
        return sourceIdentity ? record.checkpoint.manifest : record;
      } finally { await handle?.close(); }
    }, Boolean(ended));
  }
  async remove({ scope, assertRevoked }) {
    const staged = this.stageStore ? null : await this.endedHeadStages().remove({scope, assertRevoked});
    return this._run(scope, assertRevoked, async (_bound, paths, check) => {
      const directory = await this._directory(paths.directory, false);
      if (!directory) { await check(); return staged || { removed: false }; }
      let removed = false;
      for await (const entry of await this.fs.opendir(paths.directory)) {
        if (entry.name !== "checkpoint.json" && entry.name !== "empty-reopen.sig" && !/^pending-[a-f0-9]{64}\.json$/.test(entry.name)) continue;
        const file = path.join(paths.directory,entry.name);
        if (!await this._existing(file)) continue;
        await check(); await this._assertDirectory(paths.directory, directory.stat);
        await this.fs.unlink(file); removed = true;
      }
      if (!removed) { await check(); return staged || {removed:false}; }
      const directorySynced = await this._syncDirectory(paths.directory) && (!staged?.removed || staged.directorySynced); await check();
      return { removed, directorySynced };
    });
  }
}

module.exports = { EncryptedCheckpointStore, MAX_RECORD_BYTES };
