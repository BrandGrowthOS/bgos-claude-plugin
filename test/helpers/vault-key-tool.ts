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
import { refusalText } from '../../lib/vault-key/refusals.mjs';
import {
  MAKE_ASSIGNED_IMAGE, VAULT_KEY_USE_SWITCH, VAULT_KEY_TOOL_DECLS, ASSIGNED_IMAGE_FOLDER,
  vaultKeyUseEnabled, createAssignedImageTool, admitAssignedImageTurn,
} from '../../lib/vault-key/tool.mjs';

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
  const fetch = async (url: string) => {
    fetches.push(String(url));
    return new Response(JSON.stringify({ v: 1, policy: bytes.toString('base64url') }));
  };
  const logs: string[] = [];
  const tool = (overrides: Record<string, unknown> = {}) => createAssignedImageTool({
    platform: 'darwin', ownerId: owner, assistantId: golden.assistantId, pairingId: 7,
    apiBase: 'https://fixture.invalid/api/v1', pairingToken, stateDir, hoaiHome: home, workspace,
    fetch, log: (line: string) => logs.push(line), ...overrides,
  });
  return { holder, tool, fetches, logs, secrets, workspace, home };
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

test('the private tool gates are unchanged: the tool follows its assignment, vault tools still need a private turn', () => {
  const matcher = new RegExp(PRIVATE_TOOL_MATCHER);
  assert.equal(matcher.test('mcp__plugin_hoai_bgos__make_assigned_image'), false);
  for (const name of ['vault_items', 'vault_request_login', 'vault_fill_prepare', 'apps_run', 'email_send', 'reply']) {
    assert.equal(matcher.test('mcp__plugin_hoai_bgos__' + name), true, name);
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

test('later idle calls reuse the lease and read the assignment fresh each time', { skip: windows }, async t => {
  const { holder, tool, fetches, workspace } = await rig(t);
  const instance = tool();
  for (const prompt of ['one', 'two', 'three']) assert.equal(answer(await instance.call({ prompt }, idle)).ok, true);
  assert.equal(holder.connections, 1, 'one lease served three calls');
  assert.equal(holder.claimCount, 3);
  assert.equal(fetches.length, 3);
  assert.equal((await files(workspace)).length, 3);
});

test('a lease the holder closed is reopened once and the same operation goes through', { skip: windows }, async t => {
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
