import { readHostRecord } from '../vault-host.mjs';
import wire from '../vault-key-core/wire.cjs';
import { VaultKeyRefusal } from './refusals.mjs';

const pkcs8 = Buffer.from('302e020100300506032b657004220420', 'hex');
const spki = Buffer.from('302a300506032b6570032100', 'hex');
const missing = () => new VaultKeyRefusal('identity_missing');

function unpack(value, prefix) {
  if (typeof value !== 'string') throw missing();
  const bytes = Buffer.from(value, 'base64url');
  try {
    if (bytes.toString('base64url') !== value || bytes.length !== prefix.length + 32 ||
        !bytes.subarray(0, prefix.length).equals(prefix)) throw missing();
    return Buffer.from(bytes.subarray(prefix.length));
  } finally { bytes.fill(0); }
}

/** @param {{stateDir: string, assistantId: number, pairingId: number, security?: Parameters<typeof readHostRecord>[2]}} options */
export async function readIdentity({ stateDir, assistantId, pairingId, security }) {
  let seed;
  try {
    if (!Number.isSafeInteger(assistantId) || assistantId < 1 || !Number.isSafeInteger(pairingId) || pairingId < 1)
      throw missing();
    const record = await readHostRecord(stateDir, undefined, security);
    if (!record || record.assistantId !== assistantId) throw missing();
    seed = unpack(record.signingSecret, pkcs8);
    const stored = unpack(record.identityPublic, spki);
    const pairingPublic = Buffer.from(wire.nodeCrypto().ed25519Public(seed));
    if (!pairingPublic.equals(stored)) throw missing();
    return { assistantId, pairingId: String(pairingId), signingSecret: record.signingSecret, seed, pairingPublic };
  } catch {
    seed?.fill(0);
    throw missing();
  }
}
