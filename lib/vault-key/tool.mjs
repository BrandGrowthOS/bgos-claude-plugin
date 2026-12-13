// The exact tool make_assigned_image: one image through the owner's desktop
// holder with the key the owner assigned to this agent. It follows its
// assignment in both modes, so it needs no fresh private turn, card or tap per
// use, and works while the owner is away. A turn another person reached is
// refused before anything is read or sent. The key never reaches this process:
// the holder answers with checked PNG bytes and a receipt id, and every answer
// and log line here carries codes, a workspace path and that receipt only.
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { readIdentity } from './identity.mjs';
import { readAssignment, checkAssignment } from './assignment.mjs';
import { readHolderDiscovery, openLease, requestImage, leaseUsable, dropLease } from './holder-client.mjs';
import { VaultKeyRefusal, refusalText } from './refusals.mjs';

export const MAKE_ASSIGNED_IMAGE = 'make_assigned_image';
/** The switch, off by default: only the literal string true turns the tool on. */
export const VAULT_KEY_USE_SWITCH = 'HOAI_VAULT_KEY_USE';
/** Where saved pictures go, inside the folder the agent runs in. */
export const ASSIGNED_IMAGE_FOLDER = join('.hoai', 'assigned-images');
const PROMPT_MAX_BYTES = 1000;
// The holder answered that it no longer holds the lease: nothing was claimed.
const LEASE_GONE = ['lease_unknown', 'lease_expired'];

export function vaultKeyUseEnabled(env = process.env) {
  return env?.[VAULT_KEY_USE_SWITCH] === 'true';
}

export const VAULT_KEY_TOOL_DECLS = Object.freeze([Object.freeze({
  name: MAKE_ASSIGNED_IMAGE,
  description:
    'Make one 1024 by 1024 picture with the image key your owner assigned to you. The owner\'s own desktop ' +
    'holds the key and makes the call within the limits your owner set; you never see the key. Each call can ' +
    'be charged to your owner, so make one picture per real need and never retry a call that says it may have ' +
    'been charged. On success the answer gives the saved file\'s path in your folder and a receipt id. A ' +
    'refusal gives a fixed code and one sentence: tell your owner what it says. Only your owner\'s own work ' +
    'can use it: a turn another person reached is refused.',
  inputSchema: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      prompt: Object.freeze({ type: 'string', minLength: 1, maxLength: PROMPT_MAX_BYTES,
        description: 'What the picture shows, 1 to 1000 UTF-8 bytes.' }),
    }),
    required: Object.freeze(['prompt']),
    additionalProperties: false,
  }),
})]);

/**
 * Who the call acts for, frozen at admission. `admit` is the daemon's turn
 * aware check: it answers the owner for an owner turn or an idle one, a
 * person for a verified share turn, and throws when a person it could not
 * verify reached the turn. A peer agent's turn acts for nobody.
 * @param {{ lockHeld: boolean, admit: () => { actingUserId?: unknown } | null | undefined, peer?: () => unknown }} input
 * @returns {{ actingUserId: string | null } | { refused: string }}
 */
export function admitAssignedImageTurn({ lockHeld, admit, peer = () => null }) {
  if (!lockHeld) return { refused: 'not_active' };
  try {
    if (peer()) return { actingUserId: null };
    const turn = admit();
    return { actingUserId: typeof turn?.actingUserId === 'string' ? turn.actingUserId : null };
  } catch {
    return { actingUserId: null };
  }
}

function promptOf(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  const keys = Object.keys(args);
  if (keys.length !== 1 || keys[0] !== 'prompt') return null;
  const { prompt } = args;
  if (typeof prompt !== 'string' || !prompt.isWellFormed()) return null;
  const size = Buffer.byteLength(prompt, 'utf8');
  return size >= 1 && size <= PROMPT_MAX_BYTES ? prompt : null;
}

const answer = (value, isError = false) => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
  ...(isError ? { isError: true } : {}),
});

/**
 * deps: { platform, ownerId, assistantId, pairingId, apiBase, pairingToken,
 * stateDir (the vault host folder), hoaiHome, workspace, fetch?, security?,
 * now?, random?, log? }. One instance per daemon: it keeps the current lease
 * in memory so idle calls reuse it until it nears its end.
 */
export function createAssignedImageTool(deps) {
  const { platform = process.platform, ownerId, assistantId, pairingId, apiBase, pairingToken, stateDir,
    hoaiHome, workspace, fetch = globalThis.fetch, security, now = Date.now, random = randomBytes,
    log = () => {} } = deps;
  let held = null; // { lease, keyRef, holderEnrollmentId, holderSigningPublic }

  const refused = code => {
    log(MAKE_ASSIGNED_IMAGE + ': ' + code);
    return answer({ ok: false, code, message: refusalText(code) }, true);
  };
  const forget = () => { dropLease(held?.lease); held = null; };

  async function lease(assignment, identity, fresh) {
    if (!fresh && held && held.keyRef === assignment.keyRef && held.holderEnrollmentId === assignment.holderEnrollmentId &&
        held.holderSigningPublic === assignment.holderSigningPublic && leaseUsable(held.lease, now())) return held.lease;
    forget();
    const discovery = await readHolderDiscovery({ hoaiHome, ...(security ? { security } : {}) });
    const granted = await openLease({ discovery, assignment, identity, now });
    held = { lease: granted, keyRef: assignment.keyRef, holderEnrollmentId: assignment.holderEnrollmentId,
      holderSigningPublic: assignment.holderSigningPublic };
    return granted;
  }

  async function save(png, operationId) {
    const folder = join(workspace, ASSIGNED_IMAGE_FOLDER);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    if ((await lstat(folder)).isSymbolicLink()) throw Error('the picture folder is a link');
    const path = join(folder, 'image-' + Buffer.from(operationId, 'base64url').toString('hex') + '.png');
    const handle = await open(path, 'wx', 0o600);
    try { await handle.writeFile(png); } finally { await handle.close(); }
    return path;
  }

  async function call(args, turn) {
    if (turn?.refused) return refused(turn.refused);
    if (platform !== 'darwin') return refused('platform_refused');
    const prompt = promptOf(args);
    if (prompt === null) return refused('prompt_invalid');
    if (!pairingToken || !stateDir || !Number.isSafeInteger(pairingId) || !Number.isSafeInteger(assistantId))
      return refused('not_paired');
    if (!ownerId || turn?.actingUserId !== ownerId) return refused('shared_turn');
    let identity;
    try {
      identity = await readIdentity({ stateDir, assistantId, pairingId, ...(security ? { security } : {}) });
      const { policyBytes } = await readAssignment({ apiBase, assistantId, signingSecret: identity.signingSecret,
        pairingToken, fetch });
      const assignment = checkAssignment(policyBytes, { assistantId, pairingId: identity.pairingId,
        pairingPublic: identity.pairingPublic, nowMs: now() });
      const operationId = Buffer.from(random(16)).toString('base64url');
      let reply = await requestImage({ lease: await lease(assignment, identity, false), operationId, prompt, now });
      if (!reply.ok && LEASE_GONE.includes(reply.code)) {
        // Nothing was claimed: open one fresh lease and send the same operation again.
        reply = await requestImage({ lease: await lease(assignment, identity, true), operationId, prompt, now });
      }
      if (!reply.ok) {
        if (LEASE_GONE.includes(reply.code) || reply.code === 'holder_lease_invalid') forget();
        return refused(reply.code);
      }
      let path;
      try { path = await save(reply.png, operationId); } catch { return refused('save_failed'); }
      log(MAKE_ASSIGNED_IMAGE + ': saved');
      return answer({ ok: true, path, receipt: reply.receipt });
    } catch (error) {
      if (error instanceof VaultKeyRefusal) {
        if (error.code.startsWith('holder_')) forget();
        return refused(error.code);
      }
      forget();
      return refused('holder_reply_invalid');
    } finally {
      identity?.seed?.fill(0);
    }
  }

  return { call, close: forget };
}
