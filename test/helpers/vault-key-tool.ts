// The make_assigned_image tests, registered by a node:test file and a bun:test
// file, so the tool is proved in the runtime the daemon runs in too.
import assert from 'node:assert/strict';
import { randomBytes, createPublicKey } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute } from 'node:path';
import { createRequire } from 'node:module';
import { startHolderStandIn } from './vault-key-holder.mjs';
import { VAULT_HOST_FILE_NAME, hostEncryptionPrivateKey } from '../../lib/vault-host.mjs';
import { PRIVATE_TOOL_MATCHER } from '../../lib/private-turn.mjs';
import { LOCAL_REFUSALS, refusalText } from '../../lib/vault-key/refusals.mjs';
import { createServer as netServer, type Socket } from 'node:net';
import { once } from 'node:events';
import {
  MAKE_ASSIGNED_IMAGE, VAULT_KEY_USE_SWITCH, VAULT_KEY_TOOL_DECLS, ASSIGNED_IMAGE_FOLDER, ASSIGNED_IMAGE_RULE,
  vaultKeyUseEnabled, createAssignedImageTool, admitAssignedImageTurn,
} from '../../lib/vault-key/tool.mjs';
import * as toolModule from '../../lib/vault-key/tool.mjs';

// Read through the namespace, so a build without it fails its own test, not the whole file.
const assignedImageSwitchedOff = (): Result => (toolModule as { assignedImageSwitchedOff?: () => Result }).assignedImageSwitchedOff!();

type TestContext = { after(fn: () => void | Promise<void>): void };
type Run = (t: TestContext) => void | Promise<void>;
export type Register = (name: string, run: Run, skip?: boolean) => void;
const cases: [string, Run, boolean][] = [];
function test(name: string, options: { skip?: boolean } | Run, body?: Run) {
  const [skip, run] = typeof options === 'function' ? [false, options] : [Boolean(options.skip), body!];
  cases.push([name, run, skip]);
}
export function registerToolTests(register: Register) {
  for (const [name, run, skip] of cases) register(name, run, skip);
}

const require = createRequire(import.meta.url);
const wire = require('../../lib/vault-key-core/wire.cjs');
const vectors = require('../fixtures/vault-key/vectors.json');
const { png, FIXTURE_KEY } = require('../fixtures/vault-key/fake-provider.cjs');
const golden = vectors.records.find((r: { name: string }) => r.name === 'policyAssign').record;
const owner = golden.ownerId;
const seed = Buffer.from(vectors.keys.pluginPairing.seed, 'base64url');
const pairingPublic = Buffer.from(vectors.keys.pluginPairing.public, 'base64url');
const wrap = (prefix: string, bytes: Buffer) => Buffer.concat([Buffer.from(prefix, 'hex'), bytes]).toString('base64url');
const signingSecret = wrap('302e020100300506032b657004220420', seed);
const identityPublic = wrap('302a300506032b6570032100', pairingPublic);
const pairingToken = 'fixture-pairing-token-not-real';
const windows = process.platform === 'win32';

type Result = { content: { type: string, text: string }[], isError?: boolean };
const answer = (result: Result) => JSON.parse(result.content[0]!.text);

// A fresh owner signed assignment for this agent's pairing 7, valid for a day from now.
function assignment() {
  const now = Date.now();
  const record = { ...golden, pairingId: '7', issuedAtMs: now - 60_000, expiresAtMs: now + 86_400_000 };
  const bytes = wire.signRecord('policy', record, wire.b64uDecode(vectors.keys.ownerPhone.seed), wire.nodeCrypto());
  return { record, bytes: Buffer.from(bytes) };
}

async function rig(t: TestContext, { enrollmentId, mode = 'ok' }: { enrollmentId?: string, mode?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'vk-tool-'));
  t.after(async () => { try { await holder.stop(); } finally { await rm(root, { recursive: true, force: true }); } });
  const home = join(root, 'home'), stateDir = join(root, 'vault-host'), workspace = join(root, 'agent');
  for (const dir of [home, stateDir, workspace]) await mkdir(dir, { mode: 0o700 });
  await writeFile(join(stateDir, VAULT_HOST_FILE_NAME), JSON.stringify({
    version: 1, assistantId: golden.assistantId, hostSeed: signingSecret, signingSecret, identityPublic,
    publicKey: createPublicKey(hostEncryptionPrivateKey(signingSecret)).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url'),
  }), { mode: 0o600 });
  const { record, bytes } = assignment();
  const secrets: string[] = [FIXTURE_KEY, signingSecret, seed.toString('base64url'), seed.toString('hex'), pairingToken];
  const random = (size: number) => {
    const value = randomBytes(size);
    secrets.push(value.toString('base64url'));
    return value;
  };
  const holder = await startHolderStandIn({ hoaiHome: home, policy: record, mode, random,
    ...(enrollmentId ? { enrollmentId } : {}) });
  const fetches: string[] = [];
  // What the server answers the assignment read; a test can swap it.
  let serverReply = () => new Response(JSON.stringify({ v: 1, policy: bytes.toString('base64url') }));
  const fetch = async (url: string) => {
    fetches.push(String(url));
    return serverReply();
  };
  const answerAssignmentWith = (next: () => Response) => { serverReply = next; };
  const logs: string[] = [];
  const tool = (overrides: Record<string, unknown> = {}) => createAssignedImageTool({
    platform: 'darwin', ownerId: owner, assistantId: golden.assistantId, pairingId: 7,
    apiBase: 'https://fixture.invalid/api/v1', pairingToken, stateDir, hoaiHome: home, workspace,
    fetch, log: (line: string) => logs.push(line), ...overrides,
  });
  return { holder, tool, fetches, logs, secrets, workspace, home, record, answerAssignmentWith };
}

const idle = { actingUserId: owner };
const files = async (workspace: string) => {
  try { return await readdir(join(workspace, ASSIGNED_IMAGE_FOLDER)); } catch { return []; }
};

test('the tool stays off unless its switch is exactly true', () => {
  assert.equal(VAULT_KEY_USE_SWITCH, 'HOAI_VAULT_KEY_USE');
  assert.equal(vaultKeyUseEnabled({}), false);
  for (const value of ['1', 'TRUE', 'True', 'yes', 'on', ' true', 'true ', '']) {
    assert.equal(vaultKeyUseEnabled({ [VAULT_KEY_USE_SWITCH]: value }), false, JSON.stringify(value));
  }
  assert.equal(vaultKeyUseEnabled({ [VAULT_KEY_USE_SWITCH]: 'true' }), true);
});

test('the exact tool takes one prompt and nothing else', () => {
  assert.equal(MAKE_ASSIGNED_IMAGE, 'make_assigned_image');
  assert.equal(VAULT_KEY_TOOL_DECLS.length, 1);
  const [decl] = VAULT_KEY_TOOL_DECLS;
  assert.equal(decl.name, 'make_assigned_image');
  assert.deepEqual(decl.inputSchema.required, ['prompt']);
  assert.deepEqual(Object.keys(decl.inputSchema.properties), ['prompt']);
  assert.equal(decl.inputSchema.additionalProperties, false);
  assert.doesNotMatch(decl.description, /[–—]/);
});

test('the daemon lists and routes the tool only behind its switch', async () => {
  const server = await readFile(new URL('../../server.ts', import.meta.url), 'utf8');
  assert.match(server, /const VAULT_KEY_TOOLS_LISTED = VAULT_KEY_USE_ON \? VAULT_KEY_TOOL_DECLS : \[\]/);
  assert.match(server, /const VAULT_KEY_USE_ON = vaultKeyUseEnabled\(process\.env\)/);
  assert.match(server, /const assignedImageTool = VAULT_KEY_USE_ON\s*\?\s*createAssignedImageTool\(/);
  assert.equal((server.match(/\.\.\.VAULT_KEY_TOOLS_LISTED,/g) ?? []).length, 1);
  assert.equal((server.match(/VAULT_KEY_TOOL_DECLS/g) ?? []).length, 2, 'the declarations are listed only through the switch');
  assert.equal((server.match(/assignedImageTool\.call\(/g) ?? []).length, 1);
  assert.match(server, /req\.params\.name === MAKE_ASSIGNED_IMAGE && assignedImageTool/);
});

test('the helper guard covers the tool in all three copies of its matcher, like the vault tools', async () => {
  const { PRIVATE_TOOL_MATCHER: preseeded } = await import('../../lib/claude-preseed.mjs');
  const manifest = JSON.parse(await readFile(new URL('../../hooks/hooks.json', import.meta.url), 'utf8'));
  const registered = manifest.hooks.PreToolUse.map((entry: { matcher?: string }) => entry.matcher)
    .find((matcher: string | undefined) => matcher?.includes('vault_'));
  for (const [label, text] of [['lib/private-turn.mjs', PRIVATE_TOOL_MATCHER], ['lib/claude-preseed.mjs', preseeded], ['hooks/hooks.json', registered]]) {
    const matcher = new RegExp(text);
    for (const name of ['make_assigned_image', 'vault_items', 'vault_request_login', 'vault_fill_prepare', 'vault_key_call', 'apps_run', 'email_send', 'reply']) {
      assert.equal(matcher.test('mcp__plugin_hoai_bgos__' + name), true, `${label}: ${name}`);
    }
  }
});

test('admission: an owner or idle turn acts as the owner; a shared, peer or refused turn acts for nobody', () => {
  assert.deepEqual(admitAssignedImageTurn({ lockHeld: true, admit: () => ({ actingUserId: owner }) }), { actingUserId: owner });
  assert.deepEqual(admitAssignedImageTurn({ lockHeld: true, admit: () => ({ actingUserId: 'user_someone' }) }), { actingUserId: 'user_someone' });
  assert.deepEqual(admitAssignedImageTurn({ lockHeld: true, admit: () => { throw Error('shared'); } }), { actingUserId: null });
  assert.deepEqual(admitAssignedImageTurn({ lockHeld: true, admit: () => ({ actingUserId: owner }), peer: () => ({ sourceAssistantId: '9' }) }), { actingUserId: null });
  let asked = false;
  assert.deepEqual(admitAssignedImageTurn({ lockHeld: false, admit: () => { asked = true; return { actingUserId: owner }; } }), { refused: 'not_active' });
  assert.equal(asked, false);
});

test('an idle call makes, saves and reports one image', { skip: windows }, async t => {
  const { holder, tool, workspace, fetches } = await rig(t);
  const result = await tool().call({ prompt: 'a red bicycle' }, idle);
  assert.equal(result.isError, undefined);
  const reply = answer(result);
  assert.deepEqual(Object.keys(reply), ['ok', 'path', 'receipt']);
  assert.equal(reply.ok, true);
  assert.match(reply.receipt, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(isAbsolute(reply.path));
  assert.equal(relative(join(workspace, ASSIGNED_IMAGE_FOLDER), reply.path).includes('..'), false);
  assert.deepEqual(await readFile(reply.path), png(1024, 1024));
  assert.equal((await stat(reply.path)).mode & 0o777, 0o600);
  assert.equal(holder.claimCount, 1);
  assert.equal(fetches.length, 1);
  assert.deepEqual(holder.remoteAddresses, ['127.0.0.1']);
});

test('each call opens a lease of its own and reads the assignment fresh', { skip: windows }, async t => {
  const { holder, tool, fetches, workspace } = await rig(t);
  const instance = tool();
  for (const prompt of ['one', 'two', 'three']) assert.equal(answer(await instance.call({ prompt }, idle)).ok, true);
  assert.equal(holder.connections, 3, 'one lease for each call');
  assert.equal(holder.claimCount, 3);
  assert.equal(fetches.length, 3);
  assert.equal((await files(workspace)).length, 3);
});

test('nothing of a lease is kept between calls: the tool module exports no keeper and the client no record of grants', async () => {
  assert.equal('createLeaseKeeper' in toolModule, false);
  assert.equal('leaseFromDiscovery' in await import('../../lib/vault-key/holder-client.mjs'), false);
  assert.deepEqual(Object.keys(createAssignedImageTool({})), ['call']);
});

test('a holder that closed its leases between two calls serves the next call', { skip: windows }, async t => {
  const { holder, tool } = await rig(t);
  const instance = tool();
  assert.equal(answer(await instance.call({ prompt: 'first' }, idle)).ok, true);
  holder.forgetLeases();
  assert.equal(answer(await instance.call({ prompt: 'second' }, idle)).ok, true);
  assert.equal(holder.connections, 2);
  assert.equal(holder.claimCount, 2);
});

test('a turn another person reached is refused before anything is read or sent', { skip: windows }, async t => {
  const { holder, tool, fetches, workspace, logs } = await rig(t);
  for (const turn of [{ actingUserId: 'user_someoneElse' }, { actingUserId: null }, {}]) {
    const result = await tool().call({ prompt: 'a picture' }, turn as { actingUserId: string | null });
    assert.equal(result.isError, true);
    assert.deepEqual(answer(result), { ok: false, code: 'shared_turn', message: refusalText('shared_turn') });
  }
  assert.equal(holder.connections, 0);
  assert.equal(holder.imageConnections, 0);
  assert.equal(fetches.length, 0);
  assert.deepEqual(await files(workspace), []);
  assert.ok(logs.every(line => /^make_assigned_image: [a-z_]+$/.test(line)), logs.join('\n'));
});

test('an inactive daemon, another platform or no pairing is refused before anything', { skip: windows }, async t => {
  const { holder, tool, fetches } = await rig(t);
  assert.equal(answer(await tool().call({ prompt: 'x' }, { refused: 'not_active' })).code, 'not_active');
  for (const platform of ['linux', 'win32', 'freebsd']) {
    assert.equal(answer(await tool({ platform }).call({ prompt: 'x' }, idle)).code, 'platform_refused', platform);
  }
  for (const missing of [{ pairingToken: '' }, { pairingId: undefined }, { stateDir: null }]) {
    assert.equal(answer(await tool(missing).call({ prompt: 'x' }, idle)).code, 'not_paired', JSON.stringify(missing));
  }
  assert.equal(holder.connections + holder.imageConnections + fetches.length, 0);
});

test('a prompt outside one to one thousand UTF-8 bytes or an extra argument is refused before any request', { skip: windows }, async t => {
  const { holder, tool, fetches } = await rig(t);
  for (const args of [{}, { prompt: '' }, { prompt: 'x'.repeat(1001) }, { prompt: 'é'.repeat(501) },
    { prompt: 7 }, { prompt: 'x', extra: 1 }, { prompt: '\ud800' }, null, ['x']]) {
    assert.equal(answer(await tool().call(args as Record<string, unknown>, idle)).code, 'prompt_invalid', JSON.stringify(args));
  }
  assert.equal(holder.connections + holder.imageConnections + fetches.length, 0);
  assert.equal(answer(await tool().call({ prompt: 'é'.repeat(500) }, idle)).ok, true);
});

test('a holder on another enrollment, a second desktop, is refused before it is asked for a lease', { skip: windows }, async t => {
  const { holder, tool } = await rig(t, { enrollmentId: 'enr_holder_other' });
  assert.equal(answer(await tool().call({ prompt: 'x' }, idle)).code, 'holder_mismatch');
  assert.equal(holder.connections, 0);
});

test('holder refusals pass through by code with their own text', { skip: windows }, async t => {
  const { holder, tool, workspace } = await rig(t);
  const instance = tool();
  for (const code of ['limit_reached', 'outside_limit_reached', 'person_limit_reached', 'policy_stopped', 'provider_refused']) {
    holder.setMode('refuse:' + code);
    const result = await instance.call({ prompt: 'a picture ' + code }, idle);
    assert.equal(result.isError, true);
    assert.deepEqual(answer(result), { ok: false, code, message: refusalText(code) });
  }
  assert.deepEqual(await files(workspace), []);
});

test('a picture that cannot be saved is save_failed and says it may have been charged', { skip: windows }, async t => {
  const { holder, tool, workspace } = await rig(t);
  await mkdir(join(workspace, '.hoai'));
  await writeFile(join(workspace, ASSIGNED_IMAGE_FOLDER), 'not a folder');
  const reply = answer(await tool().call({ prompt: 'a picture' }, idle));
  assert.equal(reply.code, 'save_failed');
  assert.match(reply.message, /charged/);
  assert.equal(holder.claimCount, 1);
});

// The four refusals the agent most often meets: each says plainly what happened, that no picture was made and
// that nothing was charged, so the agent can tell its owner and does not retry.
const NOTHING_CHARGED = /no picture was made and nothing was charged/i;

test('switch off: a call by name gets key_use_off, and the daemon routes it while the tool stays unlisted', async () => {
  const result = assignedImageSwitchedOff();
  assert.equal(result.isError, true);
  assert.deepEqual(answer(result), { ok: false, code: 'key_use_off', message: refusalText('key_use_off') });
  assert.match(refusalText('key_use_off'), /switched off/i);
  assert.match(refusalText('key_use_off'), NOTHING_CHARGED);
  const server = await readFile(new URL('../../server.ts', import.meta.url), 'utf8');
  assert.match(server, /if \(req\.params\.name === MAKE_ASSIGNED_IMAGE\) \{\s*return assignedImageTool \? assignedImageTool\.call\(rawArgs, assignedImageTurn!\) : assignedImageSwitchedOff\(\)\s*\}/);
  assert.equal((server.match(/assignedImageSwitchedOff\(\)/g) ?? []).length, 1);
});

test('switch off at the server: its VAULT_KEY_USE_OFF answer is key_use_off and the holder is never asked', { skip: windows }, async t => {
  const { holder, tool, fetches, workspace, answerAssignmentWith } = await rig(t);
  answerAssignmentWith(() => new Response(JSON.stringify({ code: 'VAULT_KEY_USE_OFF' }), { status: 403 }));
  const result = await tool().call({ prompt: 'a red apple' }, idle);
  assert.equal(result.isError, true);
  assert.deepEqual(answer(result), { ok: false, code: 'key_use_off', message: refusalText('key_use_off') });
  assert.equal(fetches.length, 1);
  assert.equal(holder.connections + holder.imageConnections + holder.claimCount, 0);
  assert.deepEqual(await files(workspace), []);
});

test('no assigned key: the server has none for this agent (404 VAULT_KEY_NOT_ASSIGNED), so no_assigned_key and the holder is never asked', { skip: windows }, async t => {
  const { holder, tool, workspace, answerAssignmentWith } = await rig(t);
  answerAssignmentWith(() => new Response(JSON.stringify({ code: 'VAULT_KEY_NOT_ASSIGNED' }), { status: 404 }));
  const result = await tool().call({ prompt: 'a red apple' }, idle);
  assert.equal(result.isError, true);
  assert.deepEqual(answer(result), { ok: false, code: 'no_assigned_key', message: refusalText('no_assigned_key') });
  assert.match(refusalText('no_assigned_key'), /not assigned/i);
  assert.match(refusalText('no_assigned_key'), NOTHING_CHARGED);
  assert.equal(holder.connections + holder.imageConnections + holder.claimCount, 0);
  assert.deepEqual(await files(workspace), []);
});

test('no assigned key: an assignment that ended or was withdrawn is no_assigned_key; a stopped one is policy_stopped', { skip: windows }, async t => {
  const { holder, tool, record, answerAssignmentWith } = await rig(t);
  const signed = (fields: Record<string, unknown>) => {
    const bytes = Buffer.from(wire.signRecord('policy', { ...record, ...fields },
      wire.b64uDecode(vectors.keys.ownerPhone.seed), wire.nodeCrypto()));
    return () => new Response(JSON.stringify({ v: 1, policy: bytes.toString('base64url') }));
  };
  const now = Date.now();
  for (const [fields, code] of [
    [{ issuedAtMs: now - 120_000, expiresAtMs: now - 60_000 }, 'no_assigned_key'],
    [{ action: 'unassign' }, 'no_assigned_key'],
    [{ action: 'stop' }, 'policy_stopped'],
    [{ action: 'change', stopped: true, stopGeneration: 1 }, 'policy_stopped'],
  ] as const) {
    answerAssignmentWith(signed(fields));
    assert.equal(answer(await tool().call({ prompt: 'a red apple' }, idle)).code, code, JSON.stringify(fields));
  }
  assert.equal(holder.connections + holder.imageConnections + holder.claimCount, 0);
});

test('over the limit: each limit refusal says no picture was made and nothing was charged, and nothing is saved', { skip: windows }, async t => {
  const { holder, tool, workspace } = await rig(t);
  const instance = tool();
  assert.equal(answer(await instance.call({ prompt: 'first' }, idle)).ok, true);
  for (const code of ['limit_reached', 'outside_limit_reached', 'person_limit_reached']) {
    holder.setMode('refuse:' + code);
    const reply = answer(await instance.call({ prompt: 'over ' + code }, idle));
    assert.deepEqual(reply, { ok: false, code, message: refusalText(code) });
    assert.match(reply.message, /limit/i);
    assert.match(reply.message, NOTHING_CHARGED);
    assert.doesNotMatch(reply.message, /may have been charged/);
  }
  assert.equal(holder.claimCount, 1, 'only the first call was charged');
  assert.equal((await files(workspace)).length, 1);
});

test('holder not running: no discovery record is holder_not_here and says to open the desktop app', { skip: windows }, async t => {
  const { holder, tool, fetches, workspace } = await rig(t);
  await holder.stop();
  const reply = answer(await tool().call({ prompt: 'a red apple' }, idle));
  assert.deepEqual(reply, { ok: false, code: 'holder_not_here', message: refusalText('holder_not_here') });
  assert.match(reply.message, /desktop app is not running/i);
  assert.match(reply.message, NOTHING_CHARGED);
  assert.equal(fetches.length, 1);
  assert.deepEqual(await files(workspace), []);
});

test('holder not running: a holder that quit after an earlier call is holder_not_here, never "may have been charged"', { skip: windows }, async t => {
  const { holder, tool, workspace } = await rig(t);
  const instance = tool();
  assert.equal(answer(await instance.call({ prompt: 'first' }, idle)).ok, true);
  await holder.stop();
  const reply = answer(await instance.call({ prompt: 'second' }, idle));
  assert.deepEqual(reply, { ok: false, code: 'holder_not_here', message: refusalText('holder_not_here') });
  assert.equal(holder.claimCount, 1);
  assert.equal((await files(workspace)).length, 1);
});

test('a holder that restarted on a new port between two calls serves the next call', { skip: windows }, async t => {
  const { holder, tool, home, record, workspace } = await rig(t);
  const instance = tool();
  assert.equal(answer(await instance.call({ prompt: 'first' }, idle)).ok, true);
  await holder.stop();
  const restarted = await startHolderStandIn({ hoaiHome: home, policy: record });
  // The rig's own cleanup may remove the folder first; the servers still close.
  t.after(() => restarted.stop().catch(() => {}));
  assert.notEqual(restarted.port, holder.port);
  const reply = answer(await instance.call({ prompt: 'second' }, idle));
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(restarted.connections, 1);
  assert.equal(restarted.claimCount, 1);
  assert.equal((await files(workspace)).length, 2);
});

// Only the server's own code says the owner assigned no key; a missing route, an older server or a wrong
// API base answers a 404 too, and must not tell the agent to ask the owner for something the owner may have done.
test('only a 404 carrying VAULT_KEY_NOT_ASSIGNED is no_assigned_key; any other 404 is assignment_unavailable', { skip: windows }, async t => {
  const { holder, tool, answerAssignmentWith } = await rig(t);
  const notAssigned = JSON.stringify({ code: 'VAULT_KEY_NOT_ASSIGNED' });
  for (const [status, body, code] of [
    [404, notAssigned, 'no_assigned_key'],
    [404, JSON.stringify({ message: 'Cannot GET /api/v1/vault/agent/900/key-assignment', error: 'Not Found', statusCode: 404 }), 'assignment_unavailable'],
    [404, '{"message":"Not Found"}', 'assignment_unavailable'],
    [404, '', 'assignment_unavailable'],
    [404, '<html>Not Found</html>', 'assignment_unavailable'],
    [404, JSON.stringify({ code: 'VAULT_KEY_USE_OFF' }), 'assignment_unavailable'],
    [404, JSON.stringify({ code: 'VAULT_KEY_NOT_ASSIGNED', pad: 'x'.repeat(600) }), 'assignment_unavailable'],
    [403, notAssigned, 'assignment_unavailable'],
    [500, notAssigned, 'assignment_unavailable'],
  ] as const) {
    answerAssignmentWith(() => new Response(body, { status }));
    assert.equal(answer(await tool().call({ prompt: 'a red apple' }, idle)).code, code, `${status} ${body.slice(0, 80)}`);
  }
  assert.equal(holder.connections + holder.imageConnections + holder.claimCount, 0);
});

// The wire's claim becomes the charge before the provider call, and a receipt can carry provider_refused,
// image_refused or crashed. A text silent about the charge invites a retry, which is a new operation and a second
// charge. The holder can answer claim_refused and holder_locked after its claim too. ledger_unavailable and busy cannot
// be shown never to follow a claim (the holder is not in this repo), so they say it too.
const MAY_CODES = ['provider_refused', 'image_refused', 'internal', 'ledger_unavailable', 'busy', 'claim_refused', 'holder_locked'];
test('every holder refusal that can follow a claim says the picture may have been charged', () => {
  const MAY = /The picture may have been charged\.$/;
  for (const code of MAY_CODES) {
    assert.match(refusalText(code), MAY, code);
    assert.doesNotMatch(refusalText(code), /nothing was charged/i, code);
  }
  const all = [...new Set([...LOCAL_REFUSALS, ...wire.REFUSALS.map(([code]: [string]) => code)])];
  const nothing = all.filter(code => /nothing was charged/i.test(refusalText(code))).sort();
  assert.deepEqual(nothing, ['holder_not_here', 'key_use_off', 'limit_reached', 'no_assigned_key',
    'outside_limit_reached', 'person_limit_reached', 'policy_stopped', 'shared_turn']);
  for (const code of all) {
    assert.ok(!(/nothing was charged/i.test(refusalText(code)) && /may have been charged/i.test(refusalText(code))), code);
  }
});

// The plain sentences say only what is certain.
test('holder_not_here covers a holder that did not answer; limit_reached says the day is the last 24 hours', () => {
  assert.match(refusalText('holder_not_here'), /did not answer/i);
  assert.match(refusalText('holder_not_here'), NOTHING_CHARGED);
  assert.match(refusalText('limit_reached'), /24 hours/);
  assert.doesNotMatch(refusalText('limit_reached'), /used up until/i);
  assert.match(refusalText('limit_reached'), NOTHING_CHARGED);
});

/** A raw loopback listener on a chosen port: records each request and answers with `reply`. */
async function rawListener(port: number, reply: (socket: Socket) => void) {
  const seen: string[] = [];
  const server = netServer(socket => {
    socket.on('error', () => {});
    let got = Buffer.alloc(0);
    socket.on('data', (data: Buffer) => {
      got = Buffer.concat([got, data]);
      const end = got.indexOf('\r\n\r\n');
      if (end < 0 || got.length < end + 4 + Number(/content-length: (\d+)/i.exec(got.toString('latin1'))?.[1] ?? 0)) return;
      seen.push(got.toString('latin1'));
      reply(socket);
    });
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return { seen, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}
const forgedPicture = () => {
  const body = png(1024, 1024);
  const r = wire.imageReply(body, randomBytes(32).toString('base64url'));
  return Buffer.concat([Buffer.from('HTTP/1.1 200 OK\r\n' + r.headers.map(([k, v]: [string, string]) => `${k}: ${v}\r\n`).join('') +
    `Content-Length: ${body.length}\r\n\r\n`, 'latin1'), body]);
};

// A lease is proved over the holder's own private channel, so a call that opens its own sends only to a holder that is
// serving now, whatever record or port an earlier holder left behind.
for (const leftBehind of [true, false]) {
  test(`a holder that quit ${leftBehind ? 'and left its record' : 'and took its record with it'}: the next call is holder_not_here and sends nothing to its old port`, { skip: windows }, async t => {
    const { holder, tool, workspace } = await rig(t);
    const instance = tool();
    assert.equal(answer(await instance.call({ prompt: 'first' }, idle)).ok, true);
    const oldPort = holder.port;
    const left = await readFile(holder.discoveryPath);
    await holder.stop();
    if (leftBehind) await writeFile(holder.discoveryPath, left, { mode: 0o600 });
    const other = await rawListener(oldPort, socket => socket.end(forgedPicture()));
    t.after(other.close);
    const reply = answer(await instance.call({ prompt: 'a private owner prompt' }, idle));
    assert.deepEqual(other.seen, []);
    assert.deepEqual(reply, { ok: false, code: 'holder_not_here', message: refusalText('holder_not_here') });
    assert.equal((await files(workspace)).length, 1);
  });
}

test('a holder that restarted on another port: the next call goes to it, and nothing to the old port', { skip: windows }, async t => {
  const { holder, tool, home, record, workspace } = await rig(t);
  const instance = tool();
  assert.equal(answer(await instance.call({ prompt: 'first' }, idle)).ok, true);
  const oldPort = holder.port;
  await holder.stop();
  const other = await rawListener(oldPort, socket => socket.end(forgedPicture()));
  t.after(other.close);
  const restarted = await startHolderStandIn({ hoaiHome: home, policy: record });
  t.after(() => restarted.stop().catch(() => {}));
  const reply = answer(await instance.call({ prompt: 'a private owner prompt' }, idle));
  assert.deepEqual(other.seen, []);
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(restarted.claimCount, 1, 'the real holder made the picture');
  assert.equal(restarted.connections, 1);
  assert.equal((await files(workspace)).length, 2);
});

test('calls at the same time each use a lease of their own: one that fails leaves the other to finish', { skip: windows }, async t => {
  const { holder, tool, answerAssignmentWith, record } = await rig(t);
  const instance = tool();
  const replies = (await Promise.all(['a', 'b', 'c'].map(prompt => instance.call({ prompt }, idle)))).map(answer);
  assert.ok(replies.every(reply => reply.ok === true), JSON.stringify(replies));
  assert.equal(holder.connections, 3);
  assert.equal(holder.claimCount, 3);
  // The second call's assignment names another holder, so it fails before its lease while the first one is sending.
  holder.setMode('slow:150');
  const bytes = (fields: Record<string, unknown>) => Buffer.from(wire.signRecord('policy', { ...record, ...fields },
    wire.b64uDecode(vectors.keys.ownerPhone.seed), wire.nodeCrypto())).toString('base64url');
  const served = [bytes({}), bytes({ holderEnrollmentId: 'enr_holder_other' })];
  answerAssignmentWith(() => new Response(JSON.stringify({ v: 1, policy: served.shift() })));
  const [first, second] = (await Promise.all([instance.call({ prompt: 'd' }, idle), instance.call({ prompt: 'e' }, idle)])).map(answer);
  const codes = [first, second].map(reply => reply.ok === true ? 'ok' : reply.code).sort();
  assert.deepEqual(codes, ['holder_mismatch', 'ok']);
});

test('the pass of a lease is zeroed once its call is over', async () => {
  const source = await readFile(new URL('../../lib/vault-key/tool.mjs', import.meta.url), 'utf8');
  assert.match(source, /finally \{\s*dropLease\(lease\);/);
});

test('the pairing seed read for a call is zeroed once the call is over, saved or refused', { skip: windows }, async t => {
  const { holder, tool } = await rig(t);
  const instance = tool();
  // Every buffer that holds the seed while the call runs, found by the copies made of it.
  const held = new Set<Buffer>();
  const from = Buffer.from;
  const watch = (value: unknown) => { if (Buffer.isBuffer(value) && value.length === 32 && value.equals(seed)) held.add(value); };
  (Buffer as { from: unknown }).from = (...args: unknown[]) => {
    const made = (from as (...input: unknown[]) => Buffer).apply(Buffer, args);
    if (args[0] !== seed) { watch(args[0]); watch(made); }
    return made;
  };
  t.after(() => { (Buffer as { from: unknown }).from = from; });
  for (const mode of ['ok', 'refuse:limit_reached']) {
    held.clear();
    holder.setMode(mode);
    await instance.call({ prompt: 'x' }, idle);
    assert.ok(held.size >= 2, `${mode}: the call's own copy and the one that signs were seen`);
    for (const buffer of held) assert.ok(buffer.every(byte => byte === 0), `${mode}: a copy still holds the seed`);
  }
});

// The description, the README row, docs/vault.md and the changelog say what is admitted in the same words.
test('the description, the README, docs/vault.md and the changelog say the same rule: the owner\'s own turn, or a goal set in one', async () => {
  const [decl] = VAULT_KEY_TOOL_DECLS;
  const readme = await readFile(new URL('../../README.md', import.meta.url), 'utf8');
  const docs = await readFile(new URL('../../docs/vault.md', import.meta.url), 'utf8');
  const section = docs.slice(docs.indexOf('## make_assigned_image'), docs.indexOf('## What this does not do'));
  const row = readme.slice(readme.indexOf('### A picture with the key your owner assigned'), readme.indexOf('### Tools'));
  const changelog = await readFile(new URL('../../CHANGELOG.md', import.meta.url), 'utf8');
  const entry = changelog.split('## 0.92.58\n')[1]?.split('\n## ')[0] ?? '';
  assert.match(entry, /watch.*(ask|message)/i);
  assert.match(entry, /saved key.*scheduled.*(own|asked).*(unchanged|match)/i);
  for (const [label, text] of [['description', decl.description], ['README', row], ['docs/vault.md', section]] as const) {
    const flat = text.replace(/\s+(> )?/g, ' ');
    assert.ok(flat.includes(ASSIGNED_IMAGE_RULE), `${label} says the rule word for word`);
    assert.equal(flat.split('It works only in').length, 2, `${label} says it once`);
    assert.doesNotMatch(flat, /idle continuation|work you continue on your own/i, `${label} says nothing of the rule before`);
  }
  // The refusal is one sentence that says what to do.
  const said = refusalText('shared_turn');
  assert.match(said, /ask your owner to write one message/);
  assert.equal(said.match(/[.!?](\s|$)/g)?.length, 1, 'one sentence');
  assert.match(said, NOTHING_CHARGED);
  // What the rule cannot see is said where the rule is.
  const limits = section.slice(section.indexOf('What the rule cannot see')).replace(/\s+/g, ' ');
  assert.ok(section.includes('What the rule cannot see'), 'docs/vault.md lists the limits');
  for (const limit of [/mission goals/i, /tool (result|answer)s?/i, /already in the conversation/i]) assert.match(limits, limit);
  const wakes = section.slice(section.indexOf('How the daemon checks wakes'), section.indexOf('What the rule cannot see')).replace(/\s+/g, ' ');
  assert.match(wakes, /wakes you create in the app and wakes set before this version cannot use your saved key/i);
  assert.ok(wakes.includes(refusalText('unverified_wake')));
  assert.match(wakes, /topic and objective/i);
  assert.match(wakes, /startedByOwner/);
  // Not every message of the owner ends a refusal: one put into running work starts no turn.
  assert.match(ASSIGNED_IMAGE_RULE, /refused until a message from your owner starts a new turn\./);
  // Every code whose sentence says the picture may have been charged is named in the docs' list of them, and no other.
  const flatSection = section.replace(/\s+/g, ' ');
  const list = /((?:`[a-z_]+`(?:, | and )?)+) say the picture may have been charged/.exec(flatSection)?.[1] ?? '';
  const named = [...list.matchAll(/`([a-z_]+)`/g)].map(match => match[1]).sort();
  const all = [...new Set([...LOCAL_REFUSALS, ...wire.REFUSALS.map(([code]: [string]) => code)])];
  assert.deepEqual(named, all.filter(code => /charged/.test(refusalText(code)) && !/nothing was charged/i.test(refusalText(code))).sort());
  // A 404 is no_assigned_key only with the server's own code, in the changelog too.
  assert.doesNotMatch(changelog, /A 404 from the assignment read, an unassigned/);
  assert.doesNotMatch(section.replace(/\s+/g, ' '), /no assignment for this agent \(404\)/);
  assert.match(section, /VAULT_KEY_NOT_ASSIGNED/);
});

test('the wake list documents who can replace its checksum', async () => {
  const docs = await readFile(new URL('../../docs/vault.md', import.meta.url), 'utf8');
  const limits = docs.slice(docs.indexOf('What the rule cannot see')).replace(/\s+/g, ' ');
  assert.match(limits, /checksum.*no secret.*same .*user.*(write|replace|change)/i);
});

test('the README and the capabilities fallback name the tool and its four refusals', async () => {
  const readme = await readFile(new URL('../../README.md', import.meta.url), 'utf8');
  assert.match(readme, /^\| `make_assigned_image` \| .+ \|$/m);
  const { BGOS_CAPABILITIES_FALLBACK } = await import('../../lib/capabilities.ts');
  const line = BGOS_CAPABILITIES_FALLBACK.split('\n- ').find((bullet: string) => bullet.includes('make_assigned_image'));
  assert.ok(line, 'the fallback has a make_assigned_image bullet');
  for (const code of ['key_use_off', 'no_assigned_key', 'limit_reached', 'holder_not_here']) {
    assert.ok(readme.includes('`' + code + '`'), 'README names ' + code);
    assert.ok(line.includes(code), 'the fallback names ' + code);
  }
});

test('no key, pass, seed or pairing token reaches any answer or log line', { skip: windows }, async t => {
  const { holder, tool, logs, secrets } = await rig(t);
  const instance = tool();
  const texts: string[] = [];
  for (const mode of ['ok', 'receipt_with_key', 'png_text_chunk_key', 'refuse:limit_reached', 'close_mid_reply', 'ok']) {
    holder.setMode(mode);
    texts.push((await instance.call({ prompt: 'mode ' + mode }, idle)).content[0]!.text);
  }
  texts.push((await instance.call({ prompt: 'x' }, { actingUserId: 'user_someoneElse' })).content[0]!.text);
  assert.ok(texts.some(text => answer({ content: [{ type: 'text', text }] }).ok === true));
  assert.ok(secrets.length > 5);
  for (const text of [...texts, ...logs]) {
    for (const secret of secrets) assert.equal(text.includes(secret), false, 'a secret reached: ' + text);
  }
});
