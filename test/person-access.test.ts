// Only a complete access answer can remove a person's browser.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  PEOPLE_ACCESS_PATH,
  applyAccessChange,
  drainAccessChanges,
  queueAccessReconcile,
  fetchPeopleAccess,
  queueAccessChange,
  readAccessRecord,
  recordFillOrigin,
  reconcilePeopleAccess,
} from '../lib/person-access.mjs'
const AGENT = 901
const OWNER = 'user_Owner1'
const RECIPIENT = 'user_Recipient1'
const VISITOR = 'user_Visitor1'
const A = 'https://a.example.com'
const B = 'https://b.example.com'

function rig() {
  const home = mkdtempSync(join(tmpdir(), 'pac-'))
  const agentRoot = join(home, '.bgos-agent')
  const deleted: string[] = []
  const effects = {
    deleteProfile: async (userId: string) => { deleted.push(userId); return true },
  }
  return { home, agentRoot, deleted, effects, done: () => rmSync(home, { recursive: true, force: true }) }
}

test('a fill records the person and the HTTPS origin only, in an owner only file', () => {
  const r = rig()
  try {
    recordFillOrigin({ agentRoot: r.agentRoot, assistantId: AGENT, userId: RECIPIENT, origin: A })
    recordFillOrigin({ agentRoot: r.agentRoot, assistantId: AGENT, userId: RECIPIENT, origin: A })
    recordFillOrigin({ agentRoot: r.agentRoot, assistantId: AGENT, userId: RECIPIENT, origin: B })
    recordFillOrigin({ agentRoot: r.agentRoot, assistantId: AGENT, userId: VISITOR, origin: B })
    assert.deepEqual(readAccessRecord({ agentRoot: r.agentRoot, assistantId: AGENT }), { [VISITOR]: [B], [RECIPIENT]: [A, B] })
    const file = join(r.agentRoot, String(AGENT), 'vault-people-access.json')
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o077, 0)
    assert.throws(() => recordFillOrigin({ agentRoot: r.agentRoot, assistantId: AGENT, userId: RECIPIENT, origin: 'http://a.example.com' }))
    // A loopback HTTP site is a local site the vault keeps logins for: recorded like an HTTPS one.
    recordFillOrigin({ agentRoot: r.agentRoot, assistantId: AGENT, userId: RECIPIENT, origin: 'http://127.0.0.1:8080' })
    assert.ok(readAccessRecord({ agentRoot: r.agentRoot, assistantId: AGENT })[RECIPIENT].includes('http://127.0.0.1:8080'))
    assert.throws(() => recordFillOrigin({ agentRoot: r.agentRoot, assistantId: AGENT, userId: '../x', origin: A }))
  } finally { r.done() }
})

test('a missing origin and a missing person both require whole profile removal', async () => {
  const r = rig()
  try {
    for (const [u, o] of [[RECIPIENT, A], [RECIPIENT, B], [VISITOR, B]] as const) recordFillOrigin({ agentRoot: r.agentRoot, assistantId: AGENT, userId: u, origin: o })
    const answer = { assistantId: AGENT, people: [{ userId: RECIPIENT, origins: [A] }] }
    await reconcilePeopleAccess({ agentRoot: r.agentRoot, assistantId: AGENT, answer, ownerUserId: OWNER, ...r.effects })
    assert.deepEqual(r.deleted.sort(), [RECIPIENT, VISITOR].sort())
    assert.deepEqual(readAccessRecord({ agentRoot: r.agentRoot, assistantId: AGENT }), {})
  } finally { r.done() }
})

test('a person listed with no origins (their owner vault is off) loses every recorded origin, and the profile', async () => {
  const r = rig()
  try {
    for (const o of [A, B]) recordFillOrigin({ agentRoot: r.agentRoot, assistantId: AGENT, userId: RECIPIENT, origin: o })
    await reconcilePeopleAccess({ agentRoot: r.agentRoot, assistantId: AGENT, answer: { assistantId: AGENT, people: [{ userId: RECIPIENT, origins: [] }] }, ownerUserId: OWNER, ...r.effects })
    assert.deepEqual(r.deleted, [RECIPIENT])
    assert.deepEqual(readAccessRecord({ agentRoot: r.agentRoot, assistantId: AGENT }), {})
  } finally { r.done() }
})

test('an answer for another agent, or none, changes nothing; a 404 or no answer is null', async () => {
  const r = rig()
  try {
    recordFillOrigin({ agentRoot: r.agentRoot, assistantId: AGENT, userId: RECIPIENT, origin: A })
    await reconcilePeopleAccess({ agentRoot: r.agentRoot, assistantId: AGENT, answer: { assistantId: 902, people: [] }, ownerUserId: OWNER, ...r.effects })
    await reconcilePeopleAccess({ agentRoot: r.agentRoot, assistantId: AGENT, answer: null, ownerUserId: OWNER, ...r.effects })
    assert.deepEqual(r.deleted, [])
    assert.deepEqual(readAccessRecord({ agentRoot: r.agentRoot, assistantId: AGENT }), { [RECIPIENT]: [A] })
    const calls: any[] = []
    const ok = await fetchPeopleAccess({ backendUrl: 'https://api.example.com', token: 'pt', assistantId: AGENT,
      fetchImpl: async (url: string, init: any) => { calls.push({ url, init }); return new Response(JSON.stringify({ assistantId: AGENT, people: [] }), { status: 200 }) } })
    assert.deepEqual(ok, { assistantId: AGENT, people: [] })
    assert.equal(calls[0].url, `https://api.example.com${PEOPLE_ACCESS_PATH}?assistantId=${AGENT}`)
    assert.equal(calls[0].init.headers['X-BGOS-Pairing'], 'pt')
    assert.equal(await fetchPeopleAccess({ backendUrl: 'https://api.example.com', token: 'pt', assistantId: AGENT, fetchImpl: async () => new Response('', { status: 404 }) }), null)
    assert.equal(await fetchPeopleAccess({ backendUrl: 'https://api.example.com', token: 'pt', assistantId: AGENT, fetchImpl: async () => { throw new Error('down') } }), null)
  } finally { r.done() }
})

// A request carrying a credential header never follows a redirect, which would carry it on.
test('the people-access request and the lane session requests refuse redirects', async () => {
  const seen: any[] = []
  await fetchPeopleAccess({ backendUrl: 'https://api.example.com', token: 'pt', assistantId: AGENT, fetchImpl: async (_url: string, init: any) => { seen.push(init); return new Response('', { status: 404 }) } })
  assert.equal(seen[0].redirect, 'error')
  // A redirect answer, as fetch raises it under redirect: 'error', is no answer.
  assert.equal(await fetchPeopleAccess({ backendUrl: 'https://api.example.com', token: 'pt', assistantId: AGENT, fetchImpl: async () => { throw new TypeError('fetch failed: unexpected redirect') } }), null)
  const lane = readFileSync(join(import.meta.dirname, '..', 'lane-server.ts'), 'utf8')
  const laneFetch = lane.slice(lane.indexOf('async function laneFetch('), lane.indexOf('\n}\n', lane.indexOf('async function laneFetch(')))
  assert.match(laneFetch, /headers\['X-BGOS-Session'\] = session\.sessionToken[\s\S]*redirect: 'error',/)
  assert.equal((lane.match(/await fetch\(/g) ?? []).length, 1, 'laneFetch is the lane daemon\'s only request')
  // The supervisor's own lane session requests: the ticket mint and the session check.
  const { fetchLaneMe } = await import('../lib/lane-session.mjs')
  const inits: any[] = []
  await fetchLaneMe({ session: { sessionToken: 'st' }, lane: { userId: 'user_x', assistantId: '1' }, apiBase: 'https://api.example.com/api/v1', fetch: (async (_u: string, init: any) => { inits.push(init); return new Response('', { status: 404 }) }) as any }).catch(() => {})
  assert.equal(inits[0]?.redirect, 'error')
  const session = readFileSync(join(import.meta.dirname, '..', 'lib', 'lane-session.mjs'), 'utf8')
  assert.equal((session.match(/redirect: 'error'/g) ?? []).length, (session.match(/await doFetch\(/g) ?? []).length, 'every lane session request')
})

test('the frame: all deletes the person\'s profile, a smaller share also removes the profile; never the owner, never another agent', async () => {
  const r = rig()
  try {
    for (const [u, o] of [[RECIPIENT, A], [RECIPIENT, B], [VISITOR, B]] as const) recordFillOrigin({ agentRoot: r.agentRoot, assistantId: AGENT, userId: u, origin: o })
    await applyAccessChange({ agentRoot: r.agentRoot, assistantId: AGENT, frame: { assistantId: AGENT, userId: RECIPIENT, all: false, origins: [B] }, ownerUserId: OWNER, ...r.effects })
    await applyAccessChange({ agentRoot: r.agentRoot, assistantId: AGENT, frame: { assistantId: AGENT, userId: VISITOR, all: true, origins: [] }, ownerUserId: OWNER, ...r.effects })
    await applyAccessChange({ agentRoot: r.agentRoot, assistantId: AGENT, frame: { assistantId: AGENT, userId: OWNER, all: true, origins: [] }, ownerUserId: OWNER, ...r.effects })
    await applyAccessChange({ agentRoot: r.agentRoot, assistantId: AGENT, frame: { assistantId: 902, userId: RECIPIENT, all: true, origins: [] }, ownerUserId: OWNER, ...r.effects })
    await applyAccessChange({ agentRoot: r.agentRoot, assistantId: AGENT, frame: { assistantId: AGENT, userId: RECIPIENT, all: false, origins: ['javascript:alert(1)'] }, ownerUserId: OWNER, ...r.effects })
    assert.deepEqual(r.deleted.sort(), [RECIPIENT, VISITOR].sort())
    assert.deepEqual(readAccessRecord({ agentRoot: r.agentRoot, assistantId: AGENT }), {})
  } finally { r.done() }
})

test('an all frame whose profile deletion failed keeps the person in the record, so the next reconcile asks again', async () => {
  const r = rig()
  try {
    recordFillOrigin({ agentRoot: r.agentRoot, assistantId: AGENT, userId: RECIPIENT, origin: A })
    const asked: string[] = []
    const frame = { assistantId: AGENT, userId: RECIPIENT, all: true, origins: [] }
    // The host kept the profile (it could not delete it): the change did not apply.
    assert.equal(await applyAccessChange({ agentRoot: r.agentRoot, assistantId: AGENT, frame, ownerUserId: OWNER, deleteProfile: async (u: string) => { asked.push(u); return false } }), false)
    assert.deepEqual(asked, [RECIPIENT])
    assert.deepEqual(readAccessRecord({ agentRoot: r.agentRoot, assistantId: AGENT }), { [RECIPIENT]: [A] }, 'the person stays in the record')
    // The control: a deletion that worked removes the person.
    assert.equal(await applyAccessChange({ agentRoot: r.agentRoot, assistantId: AGENT, frame, ownerUserId: OWNER, ...r.effects }), true)
    assert.deepEqual(readAccessRecord({ agentRoot: r.agentRoot, assistantId: AGENT }), {})
  } finally { r.done() }
})

test('the daemon queues the frame for the host, which applies each once', async () => {
  const r = rig()
  try {
    recordFillOrigin({ agentRoot: r.agentRoot, assistantId: AGENT, userId: RECIPIENT, origin: A })
    assert.equal(queueAccessChange({ agentRoot: r.agentRoot, assistantId: AGENT, frame: { assistantId: AGENT, userId: RECIPIENT, all: false, origins: [A] } }), true)
    assert.equal(queueAccessChange({ agentRoot: r.agentRoot, assistantId: AGENT, frame: { assistantId: 902, userId: RECIPIENT, all: true, origins: [] } }), false)
    assert.equal(queueAccessChange({ agentRoot: r.agentRoot, assistantId: AGENT, frame: { nonsense: true } }), false)
    assert.equal(await drainAccessChanges({ agentRoot: r.agentRoot, assistantId: AGENT, ownerUserId: OWNER, ...r.effects }), 1)
    assert.equal(await drainAccessChanges({ agentRoot: r.agentRoot, assistantId: AGENT, ownerUserId: OWNER, ...r.effects }), 0, 'once')
    assert.deepEqual(r.deleted, [RECIPIENT])
    assert.ok(!existsSync(join(r.agentRoot, String(AGENT), 'vault-people-access.queue.jsonl')) || readFileSync(join(r.agentRoot, String(AGENT), 'vault-people-access.queue.jsonl'), 'utf8') === '')
  } finally { r.done() }
})

test('the owner daemon queues the frame from its pairing room; the host records a fill\'s origin', () => {
  const server = readFileSync(join(import.meta.dirname, '..', 'server.ts'), 'utf8')
  assert.match(server, /realtimeSocket\.on\('vault_person_access_changed', whenArmed\('vault_person_access_changed', \(frame: unknown\) => \{\n\s+queueAccessChange\(\{ agentRoot: joinPath\(homedir\(\), '\.bgos-agent'\), assistantId: String\(ASSISTANT_ID\), frame \}\)/)
  const host = readFileSync(join(import.meta.dirname, '..', 'bin', 'hoai-browser-host.mjs'), 'utf8')
  assert.match(host, /recordFillOrigin\(\{ agentRoot, assistantId, userId: actingUserId, origin \}\)/)
  assert.match(host, /fetchPeopleAccess\(\{ backendUrl: conn\.pairing\.backendUrl, token: conn\.pairing\.token, assistantId: id, fetchImpl: this\._fetch \}\)/)
  assert.match(host, /drainAccessChanges\(/)
})

test('the owner daemon asks the host to reconcile on its (re)connect; the host reconciles on connect and every 10 minutes', async () => {
  const r = rig()
  try {
    let asked = 0
    assert.equal(queueAccessReconcile({ agentRoot: r.agentRoot, assistantId: AGENT }), true)
    assert.equal(await drainAccessChanges({ agentRoot: r.agentRoot, assistantId: AGENT, ownerUserId: OWNER, ...r.effects, reconcile: async () => { asked += 1 } }), 1)
    assert.equal(asked, 1)
    const server = readFileSync(join(import.meta.dirname, '..', 'server.ts'), 'utf8')
    const connect = server.slice(server.indexOf("realtimeSocket.on('connect', () => {"), server.indexOf("realtimeSocket.on('connect', () => {") + 2000)
    assert.match(connect, /queueAccessReconcile\(\{ agentRoot: joinPath\(homedir\(\), '\.bgos-agent'\), assistantId: String\(ASSISTANT_ID\) \}\)/)
    const host = readFileSync(join(import.meta.dirname, '..', 'bin', 'hoai-browser-host.mjs'), 'utf8')
    assert.match(host, /export const PEOPLE_ACCESS_RECONCILE_MS = 10 \* 60_000/)
    assert.match(host, /setInterval\(\(\) => \{ for \(const conn of this\.connections\.values\(\)\) for \(const id of conn\.pairing\.assistantIds\) void this\._reconcilePeopleAccess\(id\)/)
  } finally { r.done() }
})

test('one malformed person or origin invalidates the whole answer before any removal', async () => {
  const r = rig()
  try {
    const ctx = { agentRoot: r.agentRoot, assistantId: AGENT }
    recordFillOrigin({ ...ctx, userId: RECIPIENT, origin: A })
    for (const people of [[{ userId: RECIPIENT, origins: null }], [null], [{ userId: RECIPIENT, origins: [] }, { userId: VISITOR, origins: ['bad'] }],
      [{ userId: RECIPIENT, origins: [B, B] }], [{ userId: RECIPIENT, origins: [A] }, { userId: RECIPIENT, origins: [] }]]) {
      const answer = { assistantId: AGENT, people }
      const got = await fetchPeopleAccess({ assistantId: AGENT, backendUrl: 'https://example.test', token: 'fixture', fetchImpl: async () => Response.json(answer) })
      await reconcilePeopleAccess({ ...ctx, ...r.effects, answer })
      assert.deepEqual([got, r.deleted, readAccessRecord(ctx)], [null, [], { [RECIPIENT]: [A] }])
    }
  } finally { r.done() }
})
