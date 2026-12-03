import { vaultCall } from '../vault-host.mjs';
import wire from '../vault-key-core/wire.cjs';
import { VaultKeyRefusal } from './refusals.mjs';

/** @param {{apiBase: string, assistantId: number, signingSecret: string, pairingToken: string, fetch?: (url: string, init: RequestInit) => Promise<Response>}} options */
export async function readAssignment({ apiBase, assistantId, signingSecret, pairingToken, fetch = globalThis.fetch }) {
  let status;
  try {
    const reply = await vaultCall({ method: 'GET', sub: 'key-assignment', apiBase, assistantId, signingSecret, pairingToken,
      fetch: async (url, options) => {
        const response = await fetch(url, options);
        status = response.status;
        if (status !== 200) {
          await response.body?.cancel();
          throw new VaultKeyRefusal('assignment_unavailable');
        }
        // A valid envelope has two member separators. Neither member name nor
        // the version or base64url policy can contain a literal colon. Count
        // on the capped read path while duplicate members are still visible.
        let separators = 0;
        const envelope = new TransformStream({
          transform(chunk, controller) {
            for (const byte of chunk) {
              if (byte === 0x3a && ++separators > 2) throw new VaultKeyRefusal('assignment_invalid');
            }
            controller.enqueue(chunk);
          },
          flush() {
            if (separators !== 2) throw new VaultKeyRefusal('assignment_invalid');
          },
        });
        return new Response(response.body?.pipeThrough(envelope));
      } });
    if (!reply || reply.v !== 1 || Object.keys(reply).length !== 2 || typeof reply.policy !== 'string' || !reply.policy)
      throw new VaultKeyRefusal('assignment_invalid');
    return { policyBytes: wire.b64uDecode(reply.policy) };
  } catch {
    throw new VaultKeyRefusal(status === 200 ? 'assignment_invalid' : 'assignment_unavailable');
  }
}

export function checkAssignment(policyBytes, { assistantId, pairingId, pairingPublic, nowMs }) {
  try {
    const { record } = wire.decodeSigned('policy', policyBytes);
    if (!['assign', 'change', 'resume'].includes(record.action) || record.stopped ||
        !Number.isSafeInteger(nowMs) || record.expiresAtMs <= nowMs || record.issuedAtMs > nowMs + 300_000 ||
        record.assistantId !== assistantId || record.pairingId !== pairingId ||
        record.pairingPublic !== wire.b64uEncode(pairingPublic)) throw new VaultKeyRefusal('assignment_invalid');
    const { keyRef, holderEnrollmentId, holderSigningPublic, holderSealPublic, mode, expiresAtMs } = record;
    return { keyRef, assistantId, pairingId, pairingPublic: record.pairingPublic,
      holderEnrollmentId, holderSigningPublic, holderSealPublic, mode, expiresAtMs };
  } catch {
    throw new VaultKeyRefusal('assignment_invalid');
  }
}
