import { vaultCall } from '../vault-host.mjs';
import wire from '../vault-key-core/wire.cjs';
import { VaultKeyRefusal } from './refusals.mjs';

// The server's key use routes answer 403 with exactly this code while its master switch is off.
const SERVER_SWITCH_OFF = 'VAULT_KEY_USE_OFF';
// The assignment route answers 404 with exactly this code when it holds no assignment for this agent. Any other 404
// (a server without the route, an older server, a wrong API base) says nothing about the owner's assignment.
const SERVER_NOT_ASSIGNED = 'VAULT_KEY_NOT_ASSIGNED';
const CODE_BODY_MAX = 512;

// The code a small JSON refusal body names, or null. Anything larger or unreadable names none. The body is read no
// further than the cap.
async function serverCode(response) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > CODE_BODY_MAX) return null;
      chunks.push(value);
    }
    const code = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.code;
    return typeof code === 'string' ? code : null;
  } catch {
    return null;
  } finally {
    reader.cancel().catch(() => {});
  }
}

/**
 * Read this agent's current signed assignment. A 404 carrying the server's not assigned code means it holds none for
 * this agent (no_assigned_key); a 403 carrying the server's switch off code is key_use_off; any other failure,
 * any other 404 included, is assignment_unavailable.
 * @param {{apiBase: string, assistantId: number, signingSecret: string, pairingToken: string, fetch?: (url: string, init: RequestInit) => Promise<Response>}} options
 */
export async function readAssignment({ apiBase, assistantId, signingSecret, pairingToken, fetch = globalThis.fetch }) {
  let status, unavailable = 'assignment_unavailable';
  try {
    const reply = await vaultCall({ method: 'GET', sub: 'key-assignment', apiBase, assistantId, signingSecret, pairingToken,
      fetch: async (url, options) => {
        const response = await fetch(url, options);
        status = response.status;
        if (status !== 200) {
          if (status === 404 && await serverCode(response) === SERVER_NOT_ASSIGNED) unavailable = 'no_assigned_key';
          else if (status === 403 && await serverCode(response) === SERVER_SWITCH_OFF) unavailable = 'key_use_off';
          await response.body?.cancel().catch(() => {});
          throw new VaultKeyRefusal(unavailable);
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
    throw new VaultKeyRefusal(status === 200 ? 'assignment_invalid' : unavailable);
  }
}

/**
 * Check the assignment is for this agent and pairing, then say whether it is in force. Binding comes first, so a
 * record for another agent is assignment_invalid whatever it says. Then a stop wins (policy_stopped), then an
 * unassign or a passed expiry leaves the agent with no assigned key (no_assigned_key).
 */
export function checkAssignment(policyBytes, { assistantId, pairingId, pairingPublic, nowMs }) {
  let record;
  try {
    record = wire.decodeSigned('policy', policyBytes).record;
    if (!Number.isSafeInteger(nowMs) || record.issuedAtMs > nowMs + 300_000 ||
        record.assistantId !== assistantId || record.pairingId !== pairingId ||
        record.pairingPublic !== wire.b64uEncode(pairingPublic)) record = null;
  } catch {
    record = null;
  }
  if (!record) throw new VaultKeyRefusal('assignment_invalid');
  if (record.action === 'stop' || record.stopped) throw new VaultKeyRefusal('policy_stopped');
  if (record.action === 'unassign' || record.expiresAtMs <= nowMs) throw new VaultKeyRefusal('no_assigned_key');
  if (!['assign', 'change', 'resume'].includes(record.action)) throw new VaultKeyRefusal('assignment_invalid');
  const { keyRef, holderEnrollmentId, holderSigningPublic, holderSealPublic, mode, expiresAtMs } = record;
  return { keyRef, assistantId, pairingId, pairingPublic: record.pairingPublic,
    holderEnrollmentId, holderSigningPublic, holderSealPublic, mode, expiresAtMs };
}
