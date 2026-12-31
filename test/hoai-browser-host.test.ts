/**
 * hoai-browser-host tests: the agent's own browser, on the machine it lives on.
 *
 * What is worth pinning, in order of what it costs when it breaks:
 *
 *   1. PROFILE ISOLATION. The profile directory is keyed by the frame's
 *      principal, not by the agent. Two principals that resolved to one
 *      directory would hand one person's logins to another, so the first
 *      tests fail the moment any two distinct principal values share a
 *      directory, including on a case-insensitive disk, and the last test
 *      proves it with a real Chromium: a cookie set for one principal is not
 *      sent for another. Locked browsing state is discarded at close.
 *   2. The wire the backend already speaks: the handshake (token in the
 *      query; role, agents and label in the auth; only THIS pairing's
 *      agents), the browser_rpc frame, the result POST (same pairing token,
 *      the socket the frame arrived on, no post for a notification).
 *   3. The tool roster the desktop serves, and a clear answer when no
 *      Chrome or Chromium is installed.
 *
 * The fake relay (helpers/fake-browser-relay.ts) is built from the backend's
 * shipped gateway, relay and result route. Run: npm test, or bun test.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { basename, dirname, join, sep } from 'node:path'

import {
  BROWSER_HOST_ROLE,
  BrowserHost,
  BrowserHostCore,
  BrowserPool,
  DEFAULT_CAPS,
  HostError,
  NEVER_TOOLS,
  OWNER_PRINCIPAL,
  PairingConnection,
  RelaySessions,
  SESSION_TOOLS,
  browserNotFoundMessage,
  browserPathsFor,
  chromeArgs,
  chromeCandidates,
  chromeEnv,
  launchChromium,
  scopeFromEnv,
  scopePairings,
  handshakeOptions,
  hostInstructions,
  isSnapChromium,
  listTools,
  principalDirName,
  readDevToolsActivePort,
  readFramePrincipal,
  readPairings,
  resolveChromeExecutable,
  resultBody,
  resultUrl,
  servedBrowserTools,
  startedChromes,
  killStartedChromes,
  stopWithin,
} from '../bin/hoai-browser-host.mjs'
import { startFakeRelay } from './helpers/fake-browser-relay.ts'
import { processesMatching } from './helpers/processes.ts'
import { scratchDir } from './helpers/scratch-dirs.ts'

const HOST_BIN = join(process.cwd(), 'bin', 'hoai-browser-host.mjs')
const ROOT = join(sep, 'home', 'user', '.bgos-agent')

test('host stop fences installer admission immediately and waits its original physical drain', async () => {
  let cancelCalls = 0, resolveDrain: (() => void) | undefined, stopped = false
  const drain = new Promise<void>(resolve => { resolveDrain = resolve })
  const installations = { activity: () => ({ pendingPhysicalOperations: 1, cleanupUnknown: false }), cancel() { cancelCalls++ }, whenDrained: () => drain }
  const host = new BrowserHost({ env: {}, browserTools: [], createEngine: async () => { throw new Error('not launched') }, browserInstallations: installations })
  assert.deepEqual(host.installationActivity(), { pendingPhysicalOperations: 1, cleanupUnknown: false })
  const stop = host.stop().then(() => { stopped = true })
  assert.equal(cancelCalls, 1)
  await new Promise(resolve => setImmediate(resolve)); assert.equal(stopped, false)
  resolveDrain!(); await stop; assert.equal(stopped, true)
})

test('host normal and emergency stop cannot claim clean while installer cleanup is unknown', async () => {
  for (const emergency of [false, true]) {
    let cancelled = false
    const installations = { activity: () => ({ pendingPhysicalOperations: 0, cleanupUnknown: true }), cancel() { cancelled = true }, async whenDrained() { throw Object.assign(new Error('fixed recovery required'), { code: 'browser_install_recovery_required' }) } }
    const host = new BrowserHost({ env: {}, browserTools: [], createEngine: async () => { throw new Error('not launched') }, browserInstallations: installations })
    await assert.rejects(emergency ? host.emergencyStopOwnedProfiles() : host.stop())
    assert.equal(cancelled, true); assert.equal(host.installationActivity().cleanupUnknown, true)
  }
})

/** The profile directory a frame lands in, exactly as the host derives it. */
function profileDirForFrame(frame: Record<string, unknown>, assistantId = 700): string {
  const principal = readFramePrincipal(frame)
  assert.ok(principal.ok, `the frame's principal is readable: ${JSON.stringify(frame)}`)
  return browserPathsFor({ agentRoot: ROOT, assistantId, principal: principal.principal }).profileDir
}

// ── 1. Profile isolation ─────────────────────────────────────────────────────

// Pairs of principal values that are DIFFERENT and must stay different. Each
// is a way a sanitizer or a disk has collapsed two names somewhere before:
// case only (APFS and NTFS fold it), whitespace, a replaced character, a
// separator, a dot, a traversal, a truncation boundary, unicode, and the
// owner fallback against a real person.
const DISTINCT_PRINCIPALS: Array<[string, string]> = [
  ['user-user_2NNEqL2nrIRdJ194ndJqAHwEfxC', 'user-user_2NNEqL2nrIRdJ194ndJqAHwEfxD'],
  ['user-user_2abcDEF', 'user-user_2ABCdef'],
  ['user-alice', 'user-bob'],
  ['owner', 'user-user_2NNEqL2nrIRdJ194ndJqAHwEfxC'],
  ['user-x', ' user-x'],
  ['user-x', 'user-x '],
  ['user-a/b', 'user-a_b'],
  ['user-a.b', 'user-a_b'],
  ['user-a b', 'user-a_b'],
  ['../owner', 'owner'],
  ['..', '.'],
  ['user-' + 'a'.repeat(80), 'user-' + 'a'.repeat(81)],
  ['user-' + 'a'.repeat(59), 'user-' + 'a'.repeat(59) + 'b'],
  ['user-müller', 'user-muller'],
  ['USER-X', 'user-x'],
  ['con', 'p_con'],
  ['group-7', 'user-7'],
  // A GROUP is a principal in its own right, not a person (design 9.2: the
  // backend sends `group-<chatId>` for a room instead of the acting human's
  // principal). So a group's browser must be its own, separate from the
  // owner's AND from every member's, or one member's login in a group chat
  // becomes the group's, and the group's becomes everyone's.
  ['group-7', 'owner'],
  ['group-7', 'group-70'],
  ['group-7', 'user-user_2Alice'],
  ['group-7', 'GROUP-7'],
  ['group-a b', 'group-a_b'],
]

test('PROFILE ISOLATION: two different principal values never resolve to one profile directory', () => {
  for (const [a, b] of DISTINCT_PRINCIPALS) {
    const dirA = profileDirForFrame({ principal: a })
    const dirB = profileDirForFrame({ principal: b })
    assert.notEqual(dirA, dirB, `principals ${JSON.stringify(a)} and ${JSON.stringify(b)} must not share ${dirA}`)
    // A case-insensitive disk (macOS, Windows) would still merge them.
    assert.notEqual(dirA.toLowerCase(), dirB.toLowerCase(), `principals ${JSON.stringify(a)} and ${JSON.stringify(b)} collide on a case-insensitive disk`)
  }
  // And not just pairwise: the whole set is distinct.
  const all = [...new Set(DISTINCT_PRINCIPALS.flat())]
  const dirs = new Set(all.map((p) => profileDirForFrame({ principal: p }).toLowerCase()))
  assert.equal(dirs.size, all.length, 'every distinct principal gets its own directory')
})

test('PROFILE ISOLATION: the frame path launches one browser per principal, and the same principal reuses its own', async () => {
  const { pool, launched } = fakePool()
  const relay = relayOver(pool)
  const nav = (id: number) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'browser_navigate', arguments: { url: 'https://example.com' } } })
  const alice = await relay.relay({ clientId: 'c1', assistantId: 700, principal: 'user-user_2Alice', message: nav(1) })
  const bob = await relay.relay({ clientId: 'c1', assistantId: 700, principal: 'user-user_2Bob', message: nav(2) })
  const owner = await relay.relay({ clientId: 'c1', assistantId: 700, message: nav(3) })
  const aliceAgain = await relay.relay({ clientId: 'c1', assistantId: 700, principal: 'user-user_2Alice', message: nav(4) })
  for (const answer of [alice, bob, owner, aliceAgain]) assert.equal(answer.ok, true, JSON.stringify(answer))
  assert.equal(launched.length, 3, `three principals, three browsers: ${launched.join(', ')}`)
  assert.equal(new Set(launched).size, 3, 'each principal got its own profile directory')
  assert.equal(launched[2], join(ROOT, '700', 'browser', OWNER_PRINCIPAL), 'a frame with no principal is the owner')
  assert.match(textOf(alice), new RegExp(escapeRe(launched[0])))
  assert.match(textOf(aliceAgain), new RegExp(escapeRe(launched[0])), "Alice's second call ran in Alice's browser")
  assert.match(textOf(bob), new RegExp(escapeRe(launched[1])), "Bob's call ran in Bob's browser")
  relay.close()
})

test('the profile directory: ~/.bgos-agent/<assistantId>/browser/<principal>, owner when absent', () => {
  assert.equal(profileDirForFrame({}), join(ROOT, '700', 'browser', 'owner'))
  assert.equal(profileDirForFrame({ principal: undefined }), join(ROOT, '700', 'browser', 'owner'))
  // An explicit "owner" IS the fallback value, so it is the same directory.
  assert.equal(profileDirForFrame({ principal: 'owner' }), join(ROOT, '700', 'browser', 'owner'))
  assert.equal(profileDirForFrame({ principal: 'user-42' }), join(ROOT, '700', 'browser', 'user-42'))
  // Today's value is user-<clerkUserId>; Clerk ids carry upper case, so the
  // name is lower cased for reading and made unique by the digest.
  assert.match(basename(profileDirForFrame({ principal: 'user-user_2NNEqL2nrIRdJ194ndJqAHwEfxC' })), /^user-user_2nneql2nrirdj1\.[0-9a-f]{32}$/)
  // The same principal is the same directory every time, and another agent's
  // browser for the same person is another directory.
  assert.equal(profileDirForFrame({ principal: 'user-x' }), profileDirForFrame({ principal: 'user-x' }))
  assert.notEqual(profileDirForFrame({ principal: 'user-x' }, 700), profileDirForFrame({ principal: 'user-x' }, 701))
})

test('a principal can never name a directory outside the agent browser folder', () => {
  const hostile = ['..', '.', '../..', '../../etc', '/etc/passwd', 'a\\..\\b', 'C:\\Windows', '\u0000', 'nul', 'COM1', 'con.txt', ' ', '\n', '~', '%2e%2e']
  for (const p of hostile) {
    const dir = profileDirForFrame({ principal: p })
    assert.equal(dirname(dir), join(ROOT, '700', 'browser'), `${JSON.stringify(p)} stays directly under browser/`)
    const name = basename(dir)
    assert.ok(name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\'), `${JSON.stringify(p)} gave ${name}`)
    assert.ok(!/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/.test(name), `${JSON.stringify(p)} gave a Windows device name ${name}`)
    assert.ok(name.length <= 64, `${name} is short enough for a deep Chrome profile path`)
  }
})

test('readFramePrincipal: absent is the owner, a present value is used exactly, an unreadable one is refused', () => {
  assert.deepEqual(readFramePrincipal({}), { ok: true, principal: 'owner', fallback: true })
  assert.deepEqual(readFramePrincipal({ principal: undefined }), { ok: true, principal: 'owner', fallback: true })
  assert.deepEqual(readFramePrincipal({ principal: ' user-X ' }), { ok: true, principal: ' user-X ', fallback: false })
  // Falling back to the owner for any of these would be the leak.
  for (const bad of [null, '', 0, 42, {}, [], true, 'x'.repeat(257)]) {
    const r = readFramePrincipal({ principal: bad })
    assert.equal(r.ok, false, `principal ${JSON.stringify(bad)} is refused`)
  }
})

test('a frame whose principal cannot be read is refused and launches nothing', async () => {
  const { pool, launched } = fakePool()
  const relay = relayOver(pool)
  const answer = await relay.relay({ clientId: 'c1', assistantId: 700, principal: null, message: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_navigate', arguments: { url: 'https://x.test' } } } })
  assert.equal(answer.ok, false)
  assert.equal(answer.error.code, 'bad_frame')
  assert.equal(launched.length, 0, 'no browser, least of all the owner one')
  relay.close()
})

// ── 2. The relay door ────────────────────────────────────────────────────────

test('relay: initialize, ping, tools/list and a notification, as the desktop answers them', async () => {
  const { pool } = fakePool()
  const relay = relayOver(pool)
  const init = await relay.relay({ clientId: 'c1', assistantId: 700, message: { jsonrpc: '2.0', id: 'i', method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'shim', version: '1' } } } })
  assert.equal(init.ok, true)
  assert.equal(init.message.id, 'i')
  assert.equal(init.message.result.protocolVersion, '2025-06-18')
  assert.deepEqual(init.message.result.capabilities, { tools: {} })
  assert.equal(init.message.result.serverInfo.name, 'hoai-agent-browser')
  assert.match(init.message.result.instructions, /your own browser host on test-box/)
  const note = await relay.relay({ clientId: 'c1', assistantId: 700, message: { jsonrpc: '2.0', method: 'notifications/initialized' } })
  assert.deepEqual(note, { ok: true, message: {} })
  const ping = await relay.relay({ clientId: 'c1', assistantId: 700, message: { jsonrpc: '2.0', id: 2, method: 'ping' } })
  assert.deepEqual(ping.message.result, {})
  const list = await relay.relay({ clientId: 'c1', assistantId: 700, message: { jsonrpc: '2.0', id: 3, method: 'tools/list' } })
  assert.deepEqual(
    list.message.result.tools.map((t: any) => t.name),
    ['hoai_browser_open_session', 'hoai_browser_close_session', 'hoai_browser_status', 'hoai_browser_wait_gate', 'browser_navigate'],
  )
  relay.close()
})

test('relay: a clientId stays bound to its assistant, and malformed frames are refused', async () => {
  const { pool } = fakePool()
  const relay = relayOver(pool)
  const msg = { jsonrpc: '2.0', id: 1, method: 'ping' }
  assert.equal((await relay.relay({ clientId: 'c1', assistantId: 700, message: msg })).ok, true)
  const other = await relay.relay({ clientId: 'c1', assistantId: 701, message: msg })
  assert.equal(other.ok, false)
  assert.match(other.error.message, /another agent/)
  for (const bad of [
    { assistantId: 700, message: msg },
    { clientId: 'c2', message: msg },
    { clientId: 'c2', assistantId: 700 },
    { clientId: 'c2', assistantId: 700, message: { jsonrpc: '1.0', id: 1, method: 'ping' } },
    { clientId: 'c2', assistantId: 700, message: { jsonrpc: '2.0', id: 1 } },
  ]) {
    const answer = await relay.relay(bad)
    assert.equal(answer.ok, false, JSON.stringify(bad))
    assert.equal(answer.error.code, 'bad_frame')
  }
  relay.close()
})

test('relay: session tools answer for this host, unknown and never-exposed tools are refused, wait_seconds never reaches the engine', async () => {
  const { pool, calls } = fakePool()
  const relay = relayOver(pool)
  const call = async (name: string, args: Record<string, unknown> = {}, principal = 'user-a') =>
    (await relay.relay({ clientId: 'c1', assistantId: 700, principal, message: { jsonrpc: '2.0', id: name + Math.random(), method: 'tools/call', params: { name, arguments: args } } })).message.result
  assert.match(textOf({ ok: true, message: { result: await call('hoai_browser_status') } }), /No browser session is open/)
  assert.match(textOf({ ok: true, message: { result: await call('hoai_browser_open_session', { purpose: 'Check the seat map', profile: 'preview' }) } }), /open on test-box.*discarded at close/s)
  assert.match(textOf({ ok: true, message: { result: await call('hoai_browser_status') } }), /Purpose: Check the seat map/)
  await call('browser_navigate', { url: 'https://x.test', wait_seconds: 600 })
  assert.deepEqual(calls.at(-1)?.args, { url: 'https://x.test' }, 'wait_seconds is stripped before the engine')
  const never = await call('browser_cookie_list')
  assert.equal(never.isError, true)
  assert.match(never.content[0].text, /Unknown tool "browser_cookie_list"/)
  const gate = await call('hoai_browser_wait_gate', { gate_id: 'g1' })
  assert.equal(gate.isError, true)
  // Was /raises no permission gates/, which pinned the STUB. The host raises
  // real gates now, so a gate id it never minted is refused as unknown
  // rather than as unsupported, and the difference matters: an agent that
  // gets "unknown" knows to ask again, and one told the host has no gates
  // would conclude its action ran.
  assert.match(gate.content[0].text, /No permission request "g1" is waiting or held/)
  assert.match(textOf({ ok: true, message: { result: await call('hoai_browser_close_session') } }), /Session closed/)
  assert.match(textOf({ ok: true, message: { result: await call('hoai_browser_close_session') } }), /No session was open/)
  relay.close()
})

test('relay: no installed browser is a clear tool error, not a crash', async () => {
  const pool = new BrowserPool({
    agentRoot: ROOT,
    createEngine: () => {
      throw new HostError('browser_not_installed', browserNotFoundMessage({ via: 'search', tried: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'] }))
    },
  })
  const relay = relayOver(pool)
  const answer = await relay.relay({ clientId: 'c1', assistantId: 700, message: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_navigate', arguments: { url: 'https://x.test' } } } })
  assert.equal(answer.ok, true, 'the call is answered, as a tool error the agent reads')
  assert.equal(answer.message.result.isError, true)
  assert.match(answer.message.result.content[0].text, /browser_not_installed: No installed Chrome or Chromium was found on this machine/)
  relay.close()
})

// ── 3. The wire to the backend ───────────────────────────────────────────────

test('handshake: the token rides in the query, role, agents and label in the auth', () => {
  const opts = handshakeOptions({ token: 'tok', assistantIds: [700, 701] }, 'test-host')
  assert.deepEqual(opts, { query: { pairingToken: 'tok' }, auth: { role: 'browser_host', agents: [700, 701], deviceLabel: 'test-host', features: ['saved_sites'] } })
  assert.equal(BROWSER_HOST_ROLE, 'browser_host')
})

test('readPairings: one entry per pairing, listing only that pairing agents, never a token in a reason', () => {
  const files: Record<string, unknown> = {
    'credentials.json': { backendUrl: 'https://api.test/api/v1', pairingToken: 'tokA', pairingId: 39, assistantId: 700 },
    'credentials-700.json': { backendUrl: 'https://api.test/api/v1', pairingToken: 'tokA', pairingId: 39, assistantId: 700, pairedAt: '2026-09-01T00:00:00Z' },
    'credentials-705.json': { backendUrl: 'https://api.test/api/v1', pairingToken: 'tokA', pairingId: 39, assistantId: 705, pairedAt: '2026-09-01T00:00:00Z' },
    'credentials-701.json': { backendUrl: 'https://api.test/api/v1/', pairingToken: 'tokB', pairingId: 68, assistantId: 701 },
    'credentials-702.json': { backendUrl: 'https://api.test', pairingToken: 'tokOld', pairingId: 70, assistantId: 702, pairedAt: '2026-08-01T00:00:00Z' },
    'credentials-703.json': { backendUrl: 'https://api.test', pairingToken: 'tokNew', pairingId: 70, assistantId: 703, pairedAt: '2026-09-10T00:00:00Z' },
    'credentials-704.json': { backendUrl: 'https://api.test', pairingToken: 'secret-tok', pairingId: 71, assistantId: 999 },
    'credentials-906.json': { backendUrl: 'https://api.test', pairingId: 72, assistantId: 906 },
    'credentials-907.json.lock': {},
    'notes.txt': {},
  }
  const read = (allow: Set<number> | null = null) =>
    readPairings({
      agentRoot: '/x',
      allow,
      listDir: () => Object.keys(files),
      readText: (p: string) => JSON.stringify(files[basename(p)]),
    })
  const { pairings, skipped } = read()
  const byId = new Map(pairings.map((p: any) => [p.pairingId, p]))
  assert.deepEqual([...byId.keys()].sort((a: any, b: any) => a - b), [39, 68, 70])
  assert.deepEqual(byId.get(39).assistantIds, [700, 705], 'the legacy file and the per-agent file are one agent')
  assert.deepEqual(byId.get(68).assistantIds, [701])
  assert.equal(byId.get(68).backendUrl, 'https://api.test')
  assert.equal(byId.get(70).token, 'tokNew', 'a rotation leftover loses to the newest pairing')
  assert.equal(byId.get(70).staleTokens, 1)
  assert.deepEqual(skipped.map((s: any) => s.file).sort(), ['credentials-704.json', 'credentials-906.json'])
  assert.ok(!JSON.stringify(skipped).includes('secret-tok'), 'no token in a skip reason')
  assert.deepEqual(read(new Set([705])).pairings.map((p: any) => p.assistantIds), [[705]], 'HOAI_BROWSER_HOST_AGENTS narrows the list')
})

test('the host opens one socket per pairing, each listing only its own agents, and answers on the socket the frame came in on', { timeout: 60_000 }, async () => {
  const relayA = await startFakeRelay({ token: 'tokA', admissible: [700, 705] })
  const relayB = await startFakeRelay({ token: 'tokB', admissible: [701] })
  // macOS: os.tmpdir() is /var/folders/..., and /var is a symlink to /private/var,
  // so a path built from it is an ALIAS. agent-browser-vault's secureProfileDir
  // deliberately refuses an alias (`realpathSync(absolute) !== absolute` throws
  // unsafe_profile), which is the anti-aliasing property the vault exists to
  // have. So every temp root under tmpdir() must be canonicalised here, or these
  // specs can never pass on a Mac. CI runs ubuntu-latest and windows-latest
  // only, where /tmp is real, so this was green in CI and red on every developer
  // and agent machine in the fleet. Canonicalising the TEST root keeps the
  // production check exactly as strict: ~/.bgos-agent, the real profile root,
  // has no symlink in its chain.
  const root = realpathSync(scratchDir('bh-host-'))
  writeFileSync(join(root, 'credentials-700.json'), JSON.stringify({ backendUrl: relayA.backendUrl, pairingToken: 'tokA', pairingId: 39, assistantId: 700 }))
  writeFileSync(join(root, 'credentials-705.json'), JSON.stringify({ backendUrl: relayA.backendUrl, pairingToken: 'tokA', pairingId: 39, assistantId: 705 }))
  writeFileSync(join(root, 'credentials-701.json'), JSON.stringify({ backendUrl: relayB.backendUrl, pairingToken: 'tokB', pairingId: 68, assistantId: 701 }))
  const { factory, launched } = fakeEngines()
  const host = new BrowserHost({ agentRoot: root, env: {}, deviceLabel: 'test-host', browserTools: [navigateTool()], createEngine: factory, rescanMs: 60_000 }).start()
  // The owner answers, because this case is about SOCKETS and pairings, not
  // permissions. Without it the browser_navigate below raises a real gate
  // that nobody answers and the case waits out the whole 60 second park:
  // correct of the host, and it hit this test's own 60 second timeout.
  relayA.autoAnswer('allow_session')
  relayB.autoAnswer('allow_session')
  try {
    const sockA = await relayA.waitForHost()
    const sockB = await relayB.waitForHost()
    assert.equal(relayA.handshakes.length, 1)
    assert.equal(relayB.handshakes.length, 1)
    assert.match(String(relayA.handshakes[0].auth.deviceBootId), /^[a-f0-9-]{36}$/)
    assert.match(String(relayB.handshakes[0].auth.deviceBootId), /^[a-f0-9-]{36}$/)
    assert.deepEqual(relayA.handshakes[0].auth, { role: 'browser_host', agents: [700, 705], deviceLabel: 'test-host', features: ['saved_sites'], deviceBootId: relayA.handshakes[0].auth.deviceBootId })
    assert.deepEqual(relayB.handshakes[0].auth, { role: 'browser_host', agents: [701], deviceLabel: 'test-host', features: ['saved_sites'], deviceBootId: relayB.handshakes[0].auth.deviceBootId })
    assert.equal(relayA.handshakes[0].query.pairingToken, 'tokA')
    assert.equal(relayB.handshakes[0].query.pairingToken, 'tokB')

    const { frame, post } = await relayA.rpc(sockA, {
      assistantId: 705,
      clientId: 'shim-1',
      principal: 'user-user_2Alice',
      message: { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'browser_navigate', arguments: { url: 'https://example.com' } } },
    })
    assert.ok(post, 'the result was posted and accepted')
    assert.equal(post.status, 200)
    assert.equal(post.headers['x-bgos-pairing'], 'tokA', 'posted with the same pairing token')
    assert.equal(post.body.socketId, sockA.id, 'naming the socket the frame arrived on')
    assert.equal(post.body.ok, true)
    assert.equal(post.body.message.id, 7)
    assert.equal(relayA.postsFor(String(frame.rpcId)).length, 1, 'posted once')
    assert.equal(launched[0], join(root, '705', 'browser', principalDirName('user-user_2Alice')))

    // A notification is never posted: the backend settled it on send.
    const note = await relayA.rpc(sockA, { assistantId: 700, clientId: 'shim-1b', message: { jsonrpc: '2.0', method: 'notifications/initialized' } }, 1_500)
    assert.equal(note.post, null)
    assert.equal(relayA.postsFor(String(note.frame.rpcId)).length, 0)

    // A frame for an agent this pairing does not serve is answered, refused.
    const stray = await relayB.rpc(sockB, { assistantId: 700, clientId: 'shim-2', message: { jsonrpc: '2.0', id: 1, method: 'ping' } })
    assert.ok(stray.post)
    assert.equal(stray.post.body.ok, false)
    assert.equal(stray.post.body.error.code, 'bad_frame')
    assert.equal(stray.post.headers['x-bgos-pairing'], 'tokB')
  } finally {
    await host.stop()
    await relayA.close()
    await relayB.close()
  }
})

test('a socket the backend refuses is retried on a backoff, not dropped for good', { timeout: 30_000 }, async () => {
  const relay = await startFakeRelay({ token: 'tok', admissible: [] })
  const { pool } = fakePool()
  const conn = new PairingConnection({
    pairing: { key: 'k', pairingId: 1, backendUrl: relay.url, token: 'tok', assistantIds: [700] },
    deviceLabel: 'box',
    relay: relayOver(pool),
    retryMinMs: 50,
    retryMaxMs: 200,
  }).start()
  try {
    const deadline = Date.now() + 10_000
    while (relay.handshakes.length < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
    assert.ok(relay.handshakes.length >= 3, `retried after refusals: ${relay.handshakes.length} handshakes`)
    assert.ok(relay.handshakes.every((h) => h.refused))
  } finally {
    conn.stop()
    await relay.close()
  }
})

test('resultBody and resultUrl match the backend route and DTO limits', () => {
  assert.equal(resultUrl('https://api.test/api/v1/', 'a b'), 'https://api.test/api/v1/browser/rpc/a%20b/result')
  assert.deepEqual(resultBody('s1', { ok: true, message: { id: 1 } }), { socketId: 's1', ok: true, message: { id: 1 } })
  const long = resultBody('s1', { ok: false, error: { code: 'x'.repeat(100), message: 'y'.repeat(5000) } })
  assert.equal((long as any).error.code.length, 64)
  assert.equal((long as any).error.message.length, 2000)
})

test('relay: ids 1 and "1" in flight together each get their own answer', async () => {
  const { factory } = fakeEngines({ callDelayMs: 50 })
  const relay = relayOver(new BrowserPool({ agentRoot: ROOT, createEngine: factory }))
  const call = (id: unknown) =>
    relay.relay({ clientId: 'c1', assistantId: 700, principal: 'user-a', message: { jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'browser_navigate', arguments: { url: `https://x.test/${typeof id}` } } } })
  const [numeric, text] = await Promise.all([call(1), call('1')])
  assert.equal(numeric.ok, true)
  assert.equal(text.ok, true)
  assert.equal(numeric.message.id, 1)
  assert.equal(text.message.id, '1')
  relay.close()
})

test('the pool: stopping during a launch waits for it and stops the browser it started', async () => {
  const { factory, stops } = fakeEngines({ startDelayMs: 100 })
  const pool = new BrowserPool({ agentRoot: ROOT, createEngine: factory })
  const acquiring = pool.acquire({ assistantId: 700, principal: 'user-a' }).catch(() => null)
  await new Promise((r) => setTimeout(r, 10))
  await pool.stopAll()
  await acquiring
  assert.equal(stops.length, 1, 'the browser that finished launching after the stop was stopped')
  assert.deepEqual(pool.running(), [])
})

test('postResult: a 5xx or a network failure is retried, a 4xx is final', { timeout: 30_000 }, async () => {
  const run = async (answers: Array<number | 'throw'>) => {
    const seen: number[] = []
    const fetchImpl = async () => {
      const next = answers[seen.length] ?? 200
      seen.push(seen.length)
      if (next === 'throw') throw new Error('ECONNRESET')
      return { ok: next >= 200 && next < 300, status: next } as Response
    }
    const conn = new PairingConnection({ pairing: { key: 'k', pairingId: 1, backendUrl: 'https://api.test', token: 'tok', assistantIds: [700] }, deviceLabel: 'box', relay: null as any, fetchImpl: fetchImpl as any })
    const result = await conn.postResult('rpc-1', { socketId: 's', ok: true, message: {} })
    return { result, calls: seen.length }
  }
  assert.deepEqual(await run([503, 200]), { result: { accepted: true, status: 200 }, calls: 2 })
  assert.deepEqual(await run(['throw', 200]), { result: { accepted: true, status: 200 }, calls: 2 })
  assert.deepEqual(await run([404]), { result: { accepted: false, status: 404 }, calls: 1 }, 'a 404 is the backend saying no; never re-posted')
  assert.deepEqual(await run([400]), { result: { accepted: false, status: 400 }, calls: 1 })
})

test('the answer names the socket the frame ARRIVED on, even when the socket reconnects before the answer', async () => {
  const socket = Object.assign(new EventEmitter(), { id: 'socket-at-arrival', connect() {}, disconnect() {} })
  const posted: any[] = []
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  const relay = { relay: async () => (await gate, { ok: true, message: { jsonrpc: '2.0', id: 1, result: {} } }) }
  const conn = new PairingConnection({
    pairing: { key: 'k', pairingId: 1, backendUrl: 'https://api.test', token: 'tok', assistantIds: [700] },
    deviceLabel: 'box',
    relay: relay as any,
    io: (() => socket) as any,
    fetchImpl: (async (_url: string, init: any) => {
      posted.push(JSON.parse(init.body))
      return { ok: true, status: 200 }
    }) as any,
  }).start()
  socket.emit('browser_rpc', { rpcId: 'r1', clientId: 'c', assistantId: 700, message: { jsonrpc: '2.0', id: 1, method: 'ping' } })
  socket.id = 'socket-after-reconnect'
  release()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(posted.length, 1)
  assert.equal(posted[0].socketId, 'socket-at-arrival')
  conn.stop()
})

/** Past any real pid on Linux or macOS. Every launch with a fake browser also injects its kill. */
const FAKE_PID = 2 ** 30

/** A browser as Playwright's launch answers one, naming its process over the pipe. */
function fakeBrowser(pid: number) {
  return Object.assign(new EventEmitter(), {
    newBrowserCDPSession: async () => ({ send: async () => ({ processInfo: [{ type: 'browser', id: pid }] }), detach: async () => {} }),
    close: async () => {},
  })
}

test('Chrome is launched with the allow-listed environment only (the list itself: test/browser-env.test.ts)', async () => {
  const env = { PATH: '/usr/bin', HOME: '/h', DISPLAY: ':0', XAUTHORITY: '/x', LANG: 'en_US.UTF-8', SSH_AUTH_SOCK: '/tmp/agent.sock', HOAI_BROWSER_HOST_PAIRING_TOKEN: 'pair-secret', BGOS_API_KEY: 'k1', OPENAI_API_KEY: 'k2', GITHUB_TOKEN: 'k3' }
  assert.deepEqual(chromeEnv(env, { platform: 'linux', headed: false }), { PATH: '/usr/bin', HOME: '/h', LANG: 'en_US.UTF-8' })
  let seen: any = null
  const browser = fakeBrowser(FAKE_PID)
  await launchChromium({
    executable: '/c',
    profileDir: '/p',
    env,
    launchImpl: (async (options: any) => {
      seen = options
      return browser
    }) as any,
    // A fake pid never reaches a real signal, and its entry goes: a later stop deadline kills every tracked Chrome.
    killImpl: (() => {}) as any,
    aliveImpl: (() => false) as any,
  })
  browser.emit('disconnected')
  assert.ok(!Object.values(seen.env).includes('pair-secret'), 'the pairing token never reaches Chrome')
  assert.ok(!('SSH_AUTH_SOCK' in seen.env), 'nor the ssh-agent socket')
  assert.ok(!Object.values(seen.env).some((v) => ['k1', 'k2', 'k3'].includes(String(v))))
})

test('scoping: a daemon-started host serves its own pairing and agent, never another pairing on the machine', () => {
  const scope = scopeFromEnv({ HOAI_BROWSER_HOST_PAIRING_TOKEN: 'tokA', HOAI_BROWSER_HOST_BACKEND_URL: 'https://api.test/api/v1', HOAI_BROWSER_HOST_ASSISTANT_ID: '705', HOAI_BROWSER_HOST_PARENT_PID: '123' })
  assert.deepEqual(scope, { token: 'tokA', backendUrl: 'https://api.test', assistantId: 705, parentPid: 123 })
  assert.equal(scopeFromEnv({}), null, 'run by hand: every pairing')
  const onDisk = [
    { key: 'a', pairingId: 39, backendUrl: 'https://api.test', token: 'tokA', staleTokens: 0, assistantIds: [700] },
    { key: 'b', pairingId: 68, backendUrl: 'https://api.test', token: 'tokB', staleTokens: 0, assistantIds: [701] },
  ]
  const scoped = scopePairings(onDisk, scope)
  assert.equal(scoped.length, 1)
  assert.equal(scoped[0].token, 'tokA')
  assert.deepEqual(scoped[0].assistantIds, [700, 705], 'its pairing agents on disk plus its own')
  assert.deepEqual(scopePairings(onDisk, null), onDisk)
  const envOnly = scopePairings([onDisk[1]], scope)
  assert.equal(envOnly.length, 1, 'a daemon paired through its environment, with no file on disk')
  assert.equal(envOnly[0].token, 'tokA')
  assert.deepEqual(envOnly[0].assistantIds, [705])
  assert.deepEqual(scopePairings([onDisk[1]], { ...scope, assistantId: null }), [], 'nothing to serve without its agent')
})

test('the browser_ roster is loaded on first use, once, and a failed load is retried', async () => {
  let loads = 0
  let fail = true
  const core = new BrowserHostCore({
    pool: fakePool().pool,
    deviceLabel: 'box',
    browserTools: async () => {
      loads += 1
      if (fail) throw new Error('playwright-core missing')
      return [navigateTool()]
    },
  })
  assert.equal(loads, 0, 'nothing loaded before a frame')
  await assert.rejects(core.roster(), /playwright-core missing/)
  fail = false
  assert.equal((await core.roster()).length, 5)
  await core.roster()
  assert.equal(loads, 2, 'loaded once after the failure, then cached')
})

// ── 4. The roster and the browser ────────────────────────────────────────────

test('the roster is the desktop one: four session tools, Playwright tools minus the never set, wait_seconds where a gate could rise', { timeout: 60_000 }, async () => {
  const tools = servedBrowserTools(await listTools({ caps: DEFAULT_CAPS, outputDir: realpathSync(scratchDir('bh-out-')) }))
  const names = tools.map((t: any) => t.name)
  assert.ok(names.includes('browser_navigate') && names.includes('browser_snapshot'))
  assert.equal(names.includes('browser_pdf_save'), false, 'a PDF would be a file of the page in the agent\'s folder')
  assert.ok(!names.some((n: string) => NEVER_TOOLS.has(n)), 'no never-exposed tool')
  const byName = new Map<string, any>(tools.map((t: any) => [t.name, t]))
  assert.ok(byName.get('browser_click').inputSchema.properties.wait_seconds, 'a write carries wait_seconds')
  assert.ok(!byName.get('browser_snapshot').inputSchema.properties.wait_seconds, 'a read does not')
  assert.deepEqual(SESSION_TOOLS.map((t: any) => t.name), ['hoai_browser_open_session', 'hoai_browser_close_session', 'hoai_browser_status', 'hoai_browser_wait_gate'])
  assert.ok(!/[\u2013\u2014]/.test(hostInstructions('box')), 'the instructions are dash free')
})

test('resolveChromeExecutable: detection is read only and absence explains automatic provisioning', () => {
  const mac = chromeCandidates({ platform: 'darwin', env: {}, home: '/Users/user' })
  assert.equal(mac[0], '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
  assert.ok(mac.includes('/Users/user/Applications/Chromium.app/Contents/MacOS/Chromium'))
  const linux = chromeCandidates({ platform: 'linux', env: { PATH: '/usr/local/bin:/usr/bin' }, home: '/home/user' })
  assert.equal(linux[0], '/usr/local/bin/google-chrome')
  assert.ok(linux.includes('/usr/bin/chromium'))
  // The candidates are spelled by the PLATFORM asked about, not by the host running the test, so
  // this one list pins the Windows branch exactly on a Linux runner and the posix ones on Windows.
  const win = chromeCandidates({ platform: 'win32', env: { PROGRAMFILES: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\user\\AppData\\Local' }, home: 'C:\\Users\\user' })
  assert.deepEqual(win, [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Google\\Chrome Beta\\Application\\chrome.exe',
    'C:\\Program Files\\Chromium\\Application\\chrome.exe',
    'C:\\Users\\user\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Users\\user\\AppData\\Local\\Google\\Chrome Beta\\Application\\chrome.exe',
    'C:\\Users\\user\\AppData\\Local\\Chromium\\Application\\chrome.exe',
  ])

  const found = resolveChromeExecutable({ platform: 'linux', env: { PATH: '/usr/bin' }, exists: (p: any) => p === '/usr/bin/chromium' })
  assert.equal(found.path, '/usr/bin/chromium')
  const none = resolveChromeExecutable({ platform: 'linux', env: { PATH: '/usr/bin' }, exists: () => false })
  assert.equal(none.path, null)
  const msg = browserNotFoundMessage(none)
  assert.match(msg, /No installed Chrome or Chromium was found on this machine/)
  assert.match(msg, /downloads its pinned Chromium into the user cache/)
  assert.match(msg, /\/usr\/bin\/google-chrome/)
  const override = resolveChromeExecutable({ platform: 'linux', env: { HOAI_BROWSER_EXECUTABLE: '/opt/x/chrome' }, exists: () => false })
  assert.equal(override.path, null)
  assert.match(browserNotFoundMessage(override), /HOAI_BROWSER_EXECUTABLE is set to \/opt\/x\/chrome, which does not exist/)
})

test('a Snap Chromium is skipped on linux, and the message says why', () => {
  assert.equal(isSnapChromium('/snap/bin/chromium'), true)
  assert.equal(isSnapChromium('/usr/bin/chromium-browser', () => '#!/bin/sh\nexec /snap/bin/chromium "$@"\n'), true)
  assert.equal(isSnapChromium('/usr/bin/chromium', () => '\u007fELF\u0002\u0001', (p: string) => p), false)
  assert.equal(isSnapChromium('/usr/bin/chromium', () => '\u007fELF\u0002\u0001', () => '/snap/chromium/current/usr/lib/chromium/chrome'), true, 'a link into /snap is a Snap too')
  const snapOnly = resolveChromeExecutable({
    platform: 'linux',
    env: { PATH: '/usr/bin' },
    exists: (p: any) => p === '/usr/bin/chromium-browser',
    isSnap: (p: any) => p === '/usr/bin/chromium-browser',
  })
  assert.equal(snapOnly.path, null)
  assert.match(browserNotFoundMessage(snapOnly), /Skipped \/usr\/bin\/chromium-browser: a Snap Chromium cannot open a profile under ~\/.bgos-agent/)
  const both = resolveChromeExecutable({
    platform: 'linux',
    env: { PATH: '/usr/bin' },
    exists: (p: any) => p === '/usr/bin/chromium-browser' || p === '/opt/google/chrome/chrome',
    isSnap: (p: any) => p === '/usr/bin/chromium-browser',
  })
  assert.equal(both.path, '/opt/google/chrome/chrome', 'a usable Chrome behind a Snap one is still found')
})

test('chromeArgs: remote debugging over a pipe and never a port, the profile as the user data dir, headless unless asked', () => {
  const args = chromeArgs({ profileDir: '/p/owner', headless: true, platform: 'linux' })
  assert.ok(args.includes('--remote-debugging-pipe'))
  assert.equal(args.some((arg: string) => arg.startsWith('--remote-debugging-port')), false)
  assert.ok(args.includes('--user-data-dir=/p/owner'))
  assert.ok(args.includes('--headless=new'))
  assert.ok(!chromeArgs({ profileDir: '/p/owner', headless: false, platform: 'darwin' }).includes('--headless=new'))
})

test('readDevToolsActivePort: only a well formed endpoint is reattached to', () => {
  const dir = realpathSync(scratchDir('bh-port-'))
  assert.equal(readDevToolsActivePort(dir), null)
  writeFileSync(join(dir, 'DevToolsActivePort'), '9222\n/devtools/browser/abc-123\n')
  assert.equal(readDevToolsActivePort(dir), 'ws://127.0.0.1:9222/devtools/browser/abc-123')
  writeFileSync(join(dir, 'DevToolsActivePort'), 'nope\n/devtools/browser/abc\n')
  assert.equal(readDevToolsActivePort(dir), null)
})

// ── A stop always ends ───────────────────────────────────────────────────────

test('a stop that never finishes still ends the host, at its deadline', async () => {
  const lines: string[] = []
  const codes: number[] = []
  stopWithin(() => new Promise(() => {}), { ms: 60, log: (l: string) => lines.push(l), exit: (code: number) => codes.push(code) })
  await new Promise((r) => setTimeout(r, 300))
  assert.deepEqual(codes, [1], 'a wedged Chrome or socket cannot keep a host (and on Windows its Chrome) running with no daemon')
  assert.ok(lines.some((l) => /did not finish within/.test(l)), lines.join('\n'))
})

test('a stop that runs out of time kills the browsers this host started BEFORE it exits, so none is left behind', async () => {
  // Off Windows nothing ends a node child when its parent exits, so a Chrome still launching (or
  // one whose close hung) would outlive the host. The deadline kills them first, by default.
  const events: string[] = []
  const chrome = { kill: (sig: string) => (events.push(`kill ${sig}`), true) }
  startedChromes.add(chrome as any)
  try {
    stopWithin(() => new Promise(() => {}), { ms: 60, log: () => {}, exit: (code: number) => events.push(`exit ${code}`) })
    await new Promise((r) => setTimeout(r, 300))
    assert.deepEqual(events, ['kill SIGKILL', 'exit 1'])
  } finally {
    startedChromes.delete(chrome as any)
  }
})

test('launchChromium tracks the Chrome it starts, launching or running, until that Chrome exits', async () => {
  const before = new Set(startedChromes)
  const signals: string[] = []
  let alive = true
  const browser = fakeBrowser(FAKE_PID)
  let ready: (value: any) => void = () => {}
  const launching = launchChromium({ executable: '/fake/chrome', profileDir: '/fake/profile', timeoutMs: 60_000, platform: 'linux', env: {}, launchImpl: (() => new Promise((resolve) => { ready = resolve })) as any, killImpl: ((pid: number, signal: string) => { signals.push(`${pid} ${signal}`) }) as any, aliveImpl: (() => alive) as any })
  await new Promise((r) => setImmediate(r))
  const child = [...startedChromes].find((row) => !before.has(row))
  assert.ok(child, 'tracked from the moment it is launched, before it is ready')
  killStartedChromes(new Set([child]) as any)
  assert.deepEqual(signals, [], 'it has no pid yet')
  ready(browser)
  await launching
  assert.deepEqual(signals, [`${FAKE_PID} SIGKILL`], 'and the kill lands as soon as it has one')
  assert.ok(startedChromes.has(child), 'still tracked: it has not gone yet')
  browser.emit('disconnected')
  assert.ok(startedChromes.has(child), 'a closed pipe alone is not an exit')
  alive = false
  for (let i = 0; i < 40 && startedChromes.has(child); i++) await new Promise((r) => setTimeout(r, 25))
  assert.equal(startedChromes.has(child), false, 'and forgotten once it has exited')
})

test('a stop that finishes says so, and its deadline never fires afterwards', async () => {
  const lines: string[] = []
  const codes: number[] = []
  await stopWithin(async () => {}, { ms: 60, log: (l: string) => lines.push(l), exit: (code: number) => codes.push(code) })
  assert.ok(lines.includes('stopped cleanly'), lines.join('\n'))
  await new Promise((r) => setTimeout(r, 200))
  assert.equal(codes.length, 0, `no deadline exit after a stop that finished: ${codes}`)
  // A stop that throws on the way is still a stop that ended, and says what went wrong.
  const failed: string[] = []
  await stopWithin(async () => { throw new Error('socket already closed') }, { ms: 60, log: (l: string) => failed.push(l), exit: (code: number) => codes.push(code) })
  assert.ok(failed.some((l) => /stopped, with an error on the way: socket already closed/.test(l)), failed.join('\n'))
  await new Promise((r) => setTimeout(r, 200))
  assert.equal(codes.length, 0, `no deadline exit after a stop that threw: ${codes}`)
})

// ── 5. The real process ──────────────────────────────────────────────────────

const nodeOnPath = spawnSync('node', ['--version']).status === 0

test('the host process stays up with no live socket: no credentials yet, or refused by the gateway', { timeout: 60_000, skip: nodeOnPath ? false : 'node is not on PATH' }, async () => {
  if (!nodeOnPath) return
  // Exits are recorded from the moment of spawn, so a host that died before a
  // wait began still reads as exited, never as alive.
  const exits = new Map<ReturnType<typeof spawn>, number | null>()
  const track = (child: ReturnType<typeof spawn>) => (child.once('exit', (code) => exits.set(child, code)), child)
  const waitExit = async (child: ReturnType<typeof spawn>, ms: number): Promise<number | null | 'alive'> => {
    const deadline = Date.now() + ms
    while (!exits.has(child) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
    return exits.has(child) ? exits.get(child)! : 'alive'
  }
  // Both are started the way the daemon starts a host: stdin is a pipe the daemon holds, and
  // closing it is the stop (HOAI_BROWSER_HOST_STOP_ON_STDIN_EOF). That is the only stop a process
  // can handle on Windows, where kill('SIGTERM') is TerminateProcess.
  const logs = new Map<ReturnType<typeof spawn>, string>()
  const daemonStarted = (env: Record<string, string | undefined>) => {
    const child = track(spawn('node', [HOST_BIN], { env: { ...process.env, ...env, HOAI_BROWSER_HOST_STOP_ON_STDIN_EOF: '1' }, stdio: ['pipe', 'ignore', 'pipe'] }))
    logs.set(child, '')
    child.stderr!.on('data', (c: Buffer) => logs.set(child, logs.get(child) + c.toString()))
    return child
  }
  // No credentials at all: it waits for a pairing instead of exiting.
  const empty = realpathSync(scratchDir('bh-empty-'))
  const idle = daemonStarted({ HOME: empty, USERPROFILE: empty })
  // Refused by the gateway: it waits out its backoff instead of exiting.
  const relay = await startFakeRelay({ token: 'tok-refused', admissible: [] })
  const refusedHome = realpathSync(scratchDir('bh-refused-'))
  const refused = daemonStarted({ HOME: refusedHome, USERPROFILE: refusedHome, HOAI_BROWSER_HOST_PAIRING_TOKEN: 'tok-refused', HOAI_BROWSER_HOST_BACKEND_URL: relay.backendUrl, HOAI_BROWSER_HOST_ASSISTANT_ID: '700' })
  try {
    const deadline = Date.now() + 20_000
    while (!relay.handshakes.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
    assert.equal(relay.handshakes[0]?.refused, true, 'the gateway refused it')
    assert.equal(await waitExit(idle, 2_500), 'alive', 'a host with no pairing yet stays up')
    assert.equal(await waitExit(refused, 1_000), 'alive', 'a refused host stays up for its retry')
    // The daemon lets go: the host closes its browsers and sockets and exits 0, on every OS.
    idle.stdin!.end()
    assert.equal(await waitExit(idle, 10_000), 0, `and stops cleanly when the daemon lets go:\n${logs.get(idle)}`)
    assert.match(logs.get(idle)!, /the daemon let go of this host: closing the browsers/)
    assert.match(logs.get(idle)!, /stopped cleanly/, 'the whole stop ran, not just its first line')
    if (process.platform === 'win32') {
      refused.stdin!.end()
    } else {
      // Where a process CAN handle SIGTERM (a host run by hand, or by an older daemon), that
      // still stops it cleanly too.
      refused.kill('SIGTERM')
    }
    assert.equal(await waitExit(refused, 10_000), 0, logs.get(refused))
  } finally {
    idle.kill('SIGKILL')
    refused.kill('SIGKILL')
    await relay.close()
  }
})

test('a daemon-started host connects only its daemon pairing, even with another pairing on disk', { timeout: 60_000, skip: nodeOnPath ? false : 'node is not on PATH' }, async () => {
  if (!nodeOnPath) return
  const mine = await startFakeRelay({ token: 'tok-mine', admissible: [700, 705] })
  const other = await startFakeRelay({ token: 'tok-other', admissible: [701] })
  const home = realpathSync(scratchDir('bh-scope-'))
  const agentRoot = join(home, '.bgos-agent')
  mkdirSync(agentRoot, { recursive: true })
  writeFileSync(join(agentRoot, 'credentials-700.json'), JSON.stringify({ backendUrl: mine.backendUrl, pairingToken: 'tok-mine', pairingId: 1, assistantId: 700 }))
  writeFileSync(join(agentRoot, 'credentials-701.json'), JSON.stringify({ backendUrl: other.backendUrl, pairingToken: 'tok-other', pairingId: 2, assistantId: 701 }))
  const host = spawn('node', [HOST_BIN], {
    env: { ...process.env, HOME: home, USERPROFILE: home, HOAI_BROWSER_HOST_PAIRING_TOKEN: 'tok-mine', HOAI_BROWSER_HOST_BACKEND_URL: mine.backendUrl, HOAI_BROWSER_HOST_ASSISTANT_ID: '705' },
    stdio: 'ignore',
  })
  try {
    await mine.waitForHost(30_000)
    assert.deepEqual(mine.handshakes[0].auth.agents, [700, 705], 'its pairing agent on disk, and its own')
    await new Promise((r) => setTimeout(r, 2_000))
    assert.equal(other.handshakes.length, 0, 'the other pairing on this machine is left to its own daemon')
  } finally {
    host.kill('SIGTERM')
    await mine.close()
    await other.close()
  }
})

// ── 6. A real Chromium, driven through real browser_rpc frames ───────────────

const chrome = resolveChromeExecutable()
const nodeOk = spawnSync('node', ['--version']).status === 0
const e2eSkip = !chrome.path ? 'no Chrome or Chromium is installed on this machine' : !nodeOk ? 'node is not on PATH' : false

test(
  'END TO END: the host process, real Chromium and fake relay isolate principals and discard locked browsing state on restart',
  { timeout: 180_000, skip: e2eSkip },
  async () => {
    if (e2eSkip) return // bun ignores the skip option; this is the same skip
    const site = await startCookieSite()
    const relay = await startFakeRelay({ token: 'tok-e2e', admissible: [700] })
    const home = realpathSync(scratchDir('bh-e2e-'))
    const agentRoot = join(home, '.bgos-agent')
    mkdirSync(agentRoot, { recursive: true, mode: 0o700 })
    writeFileSync(join(agentRoot, 'credentials-700.json'), JSON.stringify({ backendUrl: relay.backendUrl, pairingToken: 'tok-e2e', pairingId: 5, assistantId: 700 }))
    const logs: string[] = []
    // On Windows the temp home must be a whole profile, not just a folder: Chrome reads its default
    // data directory through USERPROFILE, and with USERPROFILE at a folder that has no
    // AppData\Local it refuses remote debugging ("requires a non-default data directory") and never
    // reports an endpoint (measured with Chrome 154 on Windows 11, and on GitHub's runner). A real
    // user's profile always has one. Pointing LOCALAPPDATA and APPDATA inside it also keeps this
    // Chrome off the real per-user folders.
    const profileEnv: Record<string, string> = {}
    if (process.platform === 'win32') {
      for (const [name, rel] of [['LOCALAPPDATA', join('AppData', 'Local')], ['APPDATA', join('AppData', 'Roaming')]] as const) {
        mkdirSync(join(home, rel), { recursive: true })
        profileEnv[name] = join(home, rel)
      }
    }
    // Started as the daemon starts it: stdin is the stop (HOAI_BROWSER_HOST_STOP_ON_STDIN_EOF),
    // the one stop a host can handle on Windows too.
    const child = spawn('node', [HOST_BIN], { env: { ...process.env, HOME: home, USERPROFILE: home, ...profileEnv, HOAI_BROWSER_HOST_STOP_ON_STDIN_EOF: '1' }, stdio: ['pipe', 'ignore', 'pipe'] })
    child.stderr.on('data', (c: Buffer) => logs.push(c.toString()))
    // The stop is asserted only after a body that passed, so a stop that fails after an earlier
    // failure can never replace that first, more useful error.
    let bodyPassed = false
    try {
      const sock = await relay.waitForHost(30_000)
      assert.match(String(relay.handshakes[0].auth.deviceBootId), /^[a-f0-9-]{36}$/)
      assert.deepEqual(relay.handshakes[0].auth, { role: 'browser_host', agents: [700], deviceLabel: relay.handshakes[0].auth.deviceLabel, features: ['saved_sites'], deviceBootId: relay.handshakes[0].auth.deviceBootId })
      assert.equal(relay.handshakes[0].query.pairingToken, 'tok-e2e')
      let id = 0
      const rpc = async (principal: string | undefined, message: Record<string, unknown>) => {
        const req = { assistantId: 700, clientId: 'shim-e2e', message, ...(principal === undefined ? {} : { principal }) }
        const { post } = await relay.rpc(sock, req, 90_000)
        assert.ok(post, `answered and accepted: ${JSON.stringify(message).slice(0, 120)}\n${logs.join('')}`)
        assert.equal(post.status, 200)
        assert.equal(post.headers['x-bgos-pairing'], 'tok-e2e')
        assert.equal(post.body.socketId, sock.id)
        assert.equal(post.body.ok, true, `${JSON.stringify(post.body)}\n--- host log ---\n${logs.join('')}`)
        return post.body.message
      }
      const tool = async (principal: string | undefined, name: string, args: Record<string, unknown> = {}) => {
        const response = await rpc(principal, { jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } })
        // Session tool results carry no isError at all, as on the desktop.
        assert.notEqual(response.result.isError, true, JSON.stringify(response))
        return response.result.content.map((c: any) => c.text ?? '').join('\n')
      }
      const cookieSeenBy = async (principal: string | undefined) => {
        await tool(principal, 'browser_navigate', { url: `${site.url}/show` })
        return tool(principal, 'browser_snapshot')
      }

      const init = await rpc('user-user_2Alice', { jsonrpc: '2.0', id: ++id, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'hoai-browser-mcp', version: '0.44.0' } } })
      assert.equal(init.result.serverInfo.name, 'hoai-agent-browser')
      const list = await rpc('user-user_2Alice', { jsonrpc: '2.0', id: ++id, method: 'tools/list' })
      assert.equal(list.result.tools.length, 23, 'the pinned roster: 4 session tools and 19 supported browser tools')
      assert.deepEqual(list.result.tools.map((entry: { name: string }) => entry.name).sort(), [
        'hoai_browser_open_session', 'hoai_browser_close_session', 'hoai_browser_status', 'hoai_browser_wait_gate',
        'browser_snapshot', 'browser_find', 'browser_take_screenshot', 'browser_wait_for',
        'browser_navigate', 'browser_navigate_back', 'browser_tabs', 'browser_close',
        'browser_click', 'browser_type', 'browser_fill_form', 'browser_select_option',
        'browser_press_key', 'browser_hover', 'browser_drag', 'browser_handle_dialog',
        'browser_resize', 'browser_file_upload', 'browser_drop',
      ].sort(), 'only the explicitly reviewed roster is served')
      assert.equal(list.result.tools.some((tool: any) => ['browser_emulate_media', 'browser_contexts'].includes(tool.name)), false)
      assert.equal(list.result.tools.some((entry: { name: string }) => entry.name === 'browser_emulate_media'), false)

      // THE PERMISSION GATE, END TO END, on the real host process.
      //
      // This is the half that could not exist before. A host on the agent's
      // own machine has no pane, so the owner is asked as a CARD in their
      // chat, and the host learns the answer by ASKING the backend, because
      // browser_gate_answer only ever reaches the owner's person room. The
      // owner here answers every card the moment it arrives, which is what
      // lets the rest of this case be about cookies rather than about
      // permissions; what each ANSWER does is pinned in browser-gate.test.ts,
      // and the assertions after the browsing check the cards that were
      // really posted through a real socket to a real HTTP route.
      relay.autoAnswer('allow_session')

      // Scripting is OFF by default on this host, exactly as on the desktop
      // (settings.js allowEvaluate), and browser_evaluate is how this case
      // reads the cookie. So the owner turns it on for each of the three
      // profiles, which is also the only coverage that the host READS that
      // file at all.
      for (const principal of ['user-user_2Alice', 'user-user_2Bob', 'owner', GROUP]) {
        const dir = browserPathsFor({ agentRoot, assistantId: 700, principal }).profileDir
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        writeFileSync(join(dir, 'agent-browser.settings.json'), JSON.stringify({ v: 1, allowEvaluate: true }))
      }

      // Alice signs in (a persistent cookie), and her browser sends it back.
      await tool('user-user_2Alice', 'browser_navigate', { url: `${site.url}/set?v=alice` })
      assert.match(await cookieSeenBy('user-user_2Alice'), /cookie: who=alice/)
      // Bob, same agent, is another person: his browser has never seen it.
      const bobFirst = await cookieSeenBy('user-user_2Bob')
      assert.match(bobFirst, /cookie: none/, `Bob must not receive Alice's cookie: ${bobFirst}`)
      assert.doesNotMatch(bobFirst, /alice/)
      await tool('user-user_2Bob', 'browser_navigate', { url: `${site.url}/set?v=bob` })
      assert.match(await cookieSeenBy('user-user_2Bob'), /cookie: who=bob/)
      // A frame with no principal is the owner's, a third profile.
      assert.match(await cookieSeenBy(undefined), /cookie: none/)
      // A GROUP is a fourth, and it is the case design 9.2 turns on: a room's
      // frame carries `group-<chatId>` INSTEAD of the acting human's
      // principal, so the group's browsing must be neither the owner's nor
      // any member's. Alice and Bob are both members here and both signed in
      // above; the group has seen neither.
      const groupFirst = await cookieSeenBy(GROUP)
      assert.match(groupFirst, /cookie: none/, `the group must not inherit a member's login: ${groupFirst}`)
      assert.doesNotMatch(groupFirst, /alice|bob/)
      await tool(GROUP, 'browser_navigate', { url: `${site.url}/set?v=team` })
      assert.match(await cookieSeenBy(GROUP), /cookie: who=team/)
      // And the group's own login does not leak back to a member or the owner.
      assert.match(await cookieSeenBy('user-user_2Alice'), /cookie: who=alice/)
      assert.match(await cookieSeenBy(undefined), /cookie: none/)
      // Alice has not unlocked encrypted storage. Her cookie is discarded.
      assert.match(await tool('user-user_2Alice', 'hoai_browser_close_session'), /Session closed/)
      assert.match(await cookieSeenBy('user-user_2Alice'), /cookie: none/)

      // THE GATE ACTUALLY HAPPENED, through a real socket and a real HTTP
      // route. Without these the case could pass with permissions switched
      // off entirely, which is exactly the hole the cards are here to close.
      assert.ok(relay.gateCards.length >= 1, 'the host must have ASKED the owner before its first visit to a new origin')
      const first = relay.gateCards[0]!
      assert.equal(first.assistantId, 700, 'the card names the agent whose browser it is')
      assert.equal(first.kind, 'navigate', 'a first visit to an origin is a navigate gate')
      assert.equal(first.origin ?? null, null, 'a card for another person\'s browsing names no site of theirs')
      assert.equal(JSON.stringify(first).includes(new URL(site.url).host), false, 'in any field')
      assert.match(String(first.summary), /someone you share this agent with/i, 'and says whose browsing it is')
      const owners = relay.gateCards.find((c) => c.origin === site.url)
      assert.ok(owners, 'the owner is told which site they are being asked about, on their own turn')
      assert.equal(owners!.kind, 'navigate')
      assert.match(String(first.gateId), /^g_[A-Za-z0-9_-]{4,64}$/, 'the backend DTO refuses any other gate id shape')
      assert.ok(String(first.socketId).length > 0, 'the card carries the host socket the backend checks it against')
      assert.ok(Array.isArray(first.choices) && first.choices.includes('deny'), 'the owner must be able to say no')
      assert.ok(Number(first.waitSeconds) >= 1 && Number(first.waitSeconds) <= 1800, 'waitSeconds must satisfy @Min(1) @Max(1800)')
      // And the session grant it left behind means the same origin is not
      // asked about again. FOUR profiles browsed this site, and a grant is
      // per browser AND per gate kind, so the ceiling is two cards each: one
      // navigate and one evaluate (allow_session on a navigate does not cover
      // running scripts, which is the whole point of them being separate
      // kinds). Anything above that is a grant failing to stick; anything at
      // or below it is the repeat asks being suppressed.
      const principals = 4
      assert.ok(
        relay.gateCards.length <= principals * 2,
        `asked ${relay.gateCards.length} times for ${principals} profiles; an allow_session must stop the repeat asks`,
      )
      // And a floor, so the ceiling cannot pass by nobody being asked at all.
      assert.ok(relay.gateCards.length >= principals, `only ${relay.gateCards.length} cards for ${principals} profiles; each new browser must ask`)
      // Each profile asked about the site on its OWN account: a grant that
      // leaked across profiles would show up as fewer cards than profiles.
      assert.equal(new Set(relay.gateCards.map((c) => String(c.gateId))).size, relay.gateCards.length, 'every card carries its own gate id')

      const browserDir = join(agentRoot, '700', 'browser')
      const profiles = readdirSync(browserDir).sort()
      assert.deepEqual(profiles, ['owner', principalDirName('user-user_2Alice'), principalDirName('user-user_2Bob'), principalDirName(GROUP)].sort())
      for (const p of profiles) assert.equal(existsSync(join(browserDir, p, 'Local State')), false, `${p} must not hold a native Chrome profile`)
      assert.equal(site.hits.filter((h) => h.includes('who=alice')).length >= 2, true)
      bodyPassed = true
    } finally {
      // The daemon's stop: close the host's stdin. It closes every Chrome through CDP (which
      // writes their cookies to disk first) and exits 0.
      const exited = new Promise<number | null>((r) => (child.exitCode !== null ? r(child.exitCode) : child.once('exit', (code) => r(code))))
      child.stdin!.end()
      const code = await Promise.race([exited, new Promise<'still running'>((r) => setTimeout(() => r('still running'), 30_000))])
      if (code === 'still running') child.kill('SIGKILL')
      await relay.close()
      site.server.close()
      if (bodyPassed) {
        assert.equal(code, 0, `the host closed its browsers and exited cleanly:\n${logs.join('')}`)
        assert.match(logs.join(''), /stopped cleanly/)
      }
    }
    // No Chrome is left running on any of these profiles. The temp home's own name is in every
    // profile path Chrome was started with, whatever spelling the OS gave the temp folder (a short
    // RUNNER~1 name, or either slash). Chrome's helpers can take a moment to follow the browser
    // out, so poll; a lookup that cannot run throws rather than reading as "none".
    const needle = basename(home)
    const deadline = Date.now() + 15_000
    let left = processesMatching(needle)
    while (left.length && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 300))
      left = processesMatching(needle)
    }
    assert.deepEqual(left, [], `no browser left behind on ${needle}`)
  },
)

// ── helpers ──────────────────────────────────────────────────────────────────

function navigateTool() {
  return { name: 'browser_navigate', description: 'Navigate', inputSchema: { type: 'object', properties: { url: { type: 'string' } } } }
}

function fakeEngines({ startDelayMs = 0, callDelayMs = 0 } = {}) {
  const launched: string[] = []
  const stops: string[] = []
  const calls: Array<{ profileDir: string; name: string; args: any }> = []
  const factory = ({ profileDir }: { profileDir: string }) => {
    launched.push(profileDir)
    return {
      alive: false,
      onGone: null,
      async start() {
        if (startDelayMs) await new Promise((r) => setTimeout(r, startDelayMs))
        this.alive = true
      },
      pages() {
        return [{ url: () => 'https://x.test/', title: async () => 'X' }]
      },
      async callTool(name: string, args: any) {
        calls.push({ profileDir, name, args })
        if (callDelayMs) await new Promise((r) => setTimeout(r, callDelayMs))
        return { content: [{ type: 'text', text: `${name} ran in ${profileDir} for ${args?.url ?? ''}` }] }
      },
      async stop() {
        stops.push(profileDir)
        this.alive = false
      },
    }
  }
  return { factory, launched, calls, stops }
}

function fakePool() {
  const { factory, launched, calls } = fakeEngines()
  return { pool: new BrowserPool({ agentRoot: ROOT, createEngine: factory }), launched, calls }
}

/**
 * A gate that always says yes, for the cases that are about something ELSE.
 *
 * These tests are named for profile isolation and for the relay, and since
 * the host started raising real permission gates a browser_navigate to a new
 * origin correctly asks the owner first. Handing them a gate that answers
 * immediately keeps each case testing the thing it is named for. The gate's
 * OWN behaviour, including that a host which cannot ask refuses rather than
 * acts, is covered in test/browser-gate.test.ts.
 */
function alwaysAllows() {
  return {
    pending: () => null,
    attach: async () => ({ unknown: true }),
    closeAll: () => {},
    raise: async ({ action }: { action?: () => unknown }) => ({
      allowed: true,
      choice: 'allow_once',
      ran: action ? Promise.resolve().then(() => action()) : undefined,
    }),
  }
}

function relayOver(pool: any) {
  const core = new BrowserHostCore({ pool, browserTools: [navigateTool()], deviceLabel: 'test-box', gates: alwaysAllows() as never })
  return new RelaySessions({ core, serverInfo: { name: 'hoai-agent-browser', version: '0.0.0' }, instructions: hostInstructions('test-box') })
}

/** A room's principal, as the backend sends it (browser-principal.ts). */
const GROUP = 'group-4242'

/** Poll a condition rather than guess a sleep. Throws with what it wanted. */
async function waitFor(ok: () => boolean, what: string, timeoutMs = 20_000): Promise<void> {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    if (ok()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`timed out waiting for ${what}`)
}

function textOf(answer: any): string {
  return (answer?.message?.result?.content ?? []).map((c: any) => c.text ?? '').join('\n')
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

async function startCookieSite() {
  const hits: string[] = []
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x')
    hits.push(`${u.pathname} ${req.headers.cookie ?? ''}`)
    res.setHeader('Content-Type', 'text/html')
    if (u.pathname === '/set') {
      res.setHeader('Set-Cookie', `who=${u.searchParams.get('v')}; Max-Age=3600; Path=/`)
      res.end(`<html><title>set</title><h1>set ${u.searchParams.get('v')}</h1></html>`)
      return
    }
    res.end(`<html><title>show</title><h1>cookie: ${req.headers.cookie ?? 'none'}</h1></html>`)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  return { server, hits, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}
