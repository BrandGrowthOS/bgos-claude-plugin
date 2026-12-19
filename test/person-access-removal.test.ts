// Failed removals stay owed through retries and browser restarts.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as nodeFs from 'node:fs'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as access from '../lib/person-access.mjs'
import { BrowserPool, BrowserHost } from '../bin/hoai-browser-host.mjs'

const pa: any = access
const AGENT = 901
const OWNER = 'user_owner'
const RECIPIENT = 'user_recipient'
const A = 'https://a.example.com'
const B = 'https://b.example.com'

function rig() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pa-removal-')))
  const agentRoot = join(root, '.bgos-agent')
  mkdirSync(join(agentRoot, String(AGENT)), { recursive: true })
  return { root, agentRoot, done: () => rmSync(root, { recursive: true, force: true }) }
}
const recordPath = (agentRoot: string) => join(agentRoot, String(AGENT), 'vault-people-access.json')

test('a site that cannot be recorded is a fill that does not happen: the write failing, the record full, the record unreadable', () => {
  const r = rig()
  try {
    // The write fails: the error reaches the caller, it is not swallowed here.
    const failing = { ...nodeFs, writeFileSync: () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }) } }
    assert.throws(() => pa.recordFillOrigin({ agentRoot: r.agentRoot, assistantId: AGENT, userId: RECIPIENT, origin: A, fs: failing }))
    // Full: the 201st site is refused, and all 200 recorded are kept.
    for (let i = 0; i < 200; i++) pa.recordFillOrigin({ agentRoot: r.agentRoot, assistantId: AGENT, userId: RECIPIENT, origin: `https://s${i}.example.com` })
    assert.throws(() => pa.recordFillOrigin({ agentRoot: r.agentRoot, assistantId: AGENT, userId: RECIPIENT, origin: A }), (e: any) => e.code === 'access_record_full')
    assert.equal(pa.readAccessRecord({ agentRoot: r.agentRoot, assistantId: AGENT })[RECIPIENT].length, 200)
    // A site already recorded is no new site.
    pa.recordFillOrigin({ agentRoot: r.agentRoot, assistantId: AGENT, userId: RECIPIENT, origin: 'https://s0.example.com' })
    // Unreadable: thrown, never read as empty, and never written over.
    writeFileSync(recordPath(r.agentRoot), '{not json')
    assert.throws(() => pa.readAccessRecord({ agentRoot: r.agentRoot, assistantId: AGENT }), (e: any) => e.code === 'access_record_unreadable')
    assert.throws(() => pa.recordFillOrigin({ agentRoot: r.agentRoot, assistantId: AGENT, userId: RECIPIENT, origin: B }))
    assert.equal(readFileSync(recordPath(r.agentRoot), 'utf8'), '{not json')
  } finally { r.done() }
})

test('the host types nothing when the site could not be recorded', () => {
  const host = readFileSync(join(import.meta.dirname, '..', 'bin', 'hoai-browser-host.mjs'), 'utf8')
  const record = host.indexOf('recordFillOrigin({ agentRoot, assistantId, userId: actingUserId, origin })')
  const fill = host.indexOf('await pageFill(page,', record)
  assert.ok(record > 0 && fill > record, 'recorded before the fill')
  const between = host.slice(record, fill)
  assert.match(between, /catch \(err\) \{\n\s*return \{ filled: false, reason: err\?\.code === 'access_record_full' \? 'vault_access_record_full' : 'vault_access_unrecorded' \}/)
})

test('a fill recorded while a reconcile awaits its clear is not lost when the reconcile writes', async () => {
  const r = rig()
  try {
    pa.recordFillOrigin({ agentRoot: r.agentRoot, assistantId: AGENT, userId: RECIPIENT, origin: A })
    const answer = { assistantId: AGENT, people: [{ userId: RECIPIENT, origins: [] }] }
    await pa.reconcilePeopleAccess({
      agentRoot: r.agentRoot, assistantId: AGENT, answer, ownerUserId: OWNER,
      // While the clear of A is awaited, a fill of B is recorded.
      deleteProfile: async () => { pa.recordFillOrigin({ agentRoot: r.agentRoot, assistantId: AGENT, userId: RECIPIENT, origin: B }); return true },
    })
    assert.deepEqual(pa.readAccessRecord({ agentRoot: r.agentRoot, assistantId: AGENT }), { [RECIPIENT]: [B] }, 'A removed, B kept')
  } finally { r.done() }
})

test('a removal whose effect failed stays recorded, and a queued change that failed is queued again', async () => {
  const r = rig()
  try {
    pa.recordFillOrigin({ agentRoot: r.agentRoot, assistantId: AGENT, userId: RECIPIENT, origin: A })
    pa.recordFillOrigin({ agentRoot: r.agentRoot, assistantId: AGENT, userId: 'user_visitor', origin: B })
    const answer = { assistantId: AGENT, people: [{ userId: RECIPIENT, origins: [] }] }
    await pa.reconcilePeopleAccess({ agentRoot: r.agentRoot, assistantId: AGENT, answer, ownerUserId: OWNER, deleteProfile: async () => false })
    assert.deepEqual(pa.readAccessRecord({ agentRoot: r.agentRoot, assistantId: AGENT }), { [RECIPIENT]: [A], user_visitor: [B] }, 'both kept for the next reconcile')
    // A queued change whose clear failed goes back in the queue.
    assert.equal(pa.queueAccessChange({ agentRoot: r.agentRoot, assistantId: AGENT, frame: { assistantId: AGENT, userId: RECIPIENT, all: false, origins: [A] } }), true)
    let fail = true
    const effects = { deleteProfile: async () => !fail }
    assert.equal(await pa.drainAccessChanges({ agentRoot: r.agentRoot, assistantId: AGENT, ownerUserId: OWNER, ...effects }), 0)
    fail = false
    assert.equal(await pa.drainAccessChanges({ agentRoot: r.agentRoot, assistantId: AGENT, ownerUserId: OWNER, ...effects }), 1, 'tried again, applied once')
    assert.deepEqual(pa.readAccessRecord({ agentRoot: r.agentRoot, assistantId: AGENT }), { user_visitor: [B] })
  } finally { r.done() }
})

test('an unreadable record changes nothing and loses no queued change', async () => {
  const r = rig()
  try {
    writeFileSync(recordPath(r.agentRoot), '[]x')
    let effects = 0
    const fx = { deleteProfile: async () => { effects++; return true } }
    await assert.rejects(pa.reconcilePeopleAccess({ agentRoot: r.agentRoot, assistantId: AGENT, answer: { assistantId: AGENT, people: [] }, ownerUserId: OWNER, ...fx }))
    pa.queueAccessChange({ agentRoot: r.agentRoot, assistantId: AGENT, frame: { assistantId: AGENT, userId: RECIPIENT, all: true, origins: [] } })
    assert.equal(await pa.drainAccessChanges({ agentRoot: r.agentRoot, assistantId: AGENT, ownerUserId: OWNER, ...fx }), 0)
    assert.equal(effects, 0)
    assert.equal(readFileSync(recordPath(r.agentRoot), 'utf8'), '[]x')
    assert.match(readFileSync(join(r.agentRoot, String(AGENT), 'vault-people-access.queue.jsonl'), 'utf8'), /user_recipient/, 'still queued')
  } finally { r.done() }
})

// ── The browser is not handed out before its startup check ──────────────────

function poolRig(opts: { afterStart?: any; beforeStart?: any } = {}) {
  const r = rig()
  const engines: any[] = []
  const pool = new BrowserPool({
    agentRoot: r.agentRoot,
    createEngine: () => {
      const engine: any = { alive: false, stopped: 0, async start() { this.alive = true }, pages: () => [], async stop() { this.alive = false; this.stopped++ } }
      engines.push(engine)
      return engine
    },
    ...opts,
  } as any)
  return { ...r, pool, engines }
}
const PERSON = { assistantId: AGENT, principal: `user-${RECIPIENT}` }

test('a browser is not visible, nor handed to a second caller, until its startup check has finished', async () => {
  let open!: () => void
  const clearing = new Promise<void>((resolve) => { open = resolve })
  let cleared = false
  const p = poolRig({ afterStart: async () => { await clearing; cleared = true; return true } })
  try {
    const first = p.pool.acquire(PERSON)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(p.pool.peek(PERSON), null, 'no browser to peek at while it is being cleared')
    let secondGot = false
    const second = p.pool.acquire(PERSON).then((slot: any) => { secondGot = true; return slot })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(secondGot, false, 'a second caller waits too')
    open()
    const [a, b] = await Promise.all([first, second])
    assert.equal(cleared, true)
    assert.equal(a, b)
    assert.ok(p.pool.peek(PERSON))
    assert.equal(p.engines.length, 1)
  } finally { p.done() }
})

test('a startup check that cannot run closes the browser, and the caller gets no browser', async () => {
  const p = poolRig({ afterStart: async () => { throw new Error('unreadable') } })
  try {
    await assert.rejects(p.pool.acquire(PERSON), (e: any) => e.code === 'browser_cleanup_failed')
    assert.equal(p.engines[0].stopped, 1)
    assert.equal(p.pool.peek(PERSON), null)
  } finally { p.done() }
})

test('a smaller share closes first, then deletes saved copies and leaves one notice', async () => {
  const r = poolRig()
  try {
    const ctx = { agentRoot: r.agentRoot, assistantId: AGENT, userId: RECIPIENT }
    const slot = await r.pool.acquire(PERSON)
    const path = join(slot.paths.profileDir, 'saved')
    mkdirSync(slot.paths.profileDir, { recursive: true })
    writeFileSync(path, 'fixture')
    const stopped = slot.engine.stop.bind(slot.engine)
    slot.engine.stop = async () => { assert.ok(existsSync(path)); await stopped() }
    const host = Object.assign(Object.create(BrowserHost.prototype), {
      agentRoot: r.agentRoot, pool: r.pool, connectionFor: () => ({ pairing: { ownerUserId: OWNER } }), _log: () => {},
    })
    const frame = { assistantId: AGENT, userId: RECIPIENT, all: false, origins: [A] }
    pa.queueAccessChange({ ...ctx, frame })
    assert.equal(pa.queuedRemoval(ctx), true)
    await assert.rejects(host._retryProfileDelete(PERSON))
    assert.equal(await pa.drainAccessChanges({ ...ctx, ...host._accessEffects(AGENT) }), 1)
    assert.equal(pa.queuedRemoval(ctx), false)
    assert.equal(r.engines[0].stopped, 1)
    assert.equal(existsSync(path), false)
    assert.equal(pa.profileDeletePending(ctx), false)
    assert.ok(existsSync(pa.browserNoticePath(ctx)))
  } finally { r.done() }
})

// ── A deletion that failed is owed, and done before reuse ────────────────────

test('an owed deletion that cannot be written to disk is still owed while this host runs', () => {
  const r = rig()
  try {
    const full = { ...nodeFs, writeFileSync: () => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }) } }
    assert.throws(() => pa.markProfileDeletePending({ agentRoot: r.agentRoot, assistantId: AGENT, userId: RECIPIENT, fs: full }), /no space/)
    // Nothing reached the disk, and that browser still does not open.
    assert.equal(pa.profileDeletePending({ agentRoot: r.agentRoot, assistantId: AGENT, userId: RECIPIENT }), true)
    assert.equal(pa.profileDeletePending({ agentRoot: r.agentRoot, assistantId: AGENT, userId: 'user_other' }), false)
    // Done, it is owed no longer.
    pa.settleProfileDelete({ agentRoot: r.agentRoot, assistantId: AGENT, userId: RECIPIENT })
    assert.equal(pa.profileDeletePending({ agentRoot: r.agentRoot, assistantId: AGENT, userId: RECIPIENT }), false)
  } finally { r.done() }
})

test('the host says so when an owed deletion could not be recorded, never that the browser stays closed', () => {
  const host = readFileSync(join(import.meta.dirname, '..', 'bin', 'hoai-browser-host.mjs'), 'utf8')
  const effects = host.slice(host.indexOf('  _accessEffects(id) {'), host.indexOf('  /** The changes the owner\'s daemon queued from its pairing room. */'))
  assert.doesNotMatch(effects, /try \{ markProfileDeletePending\([^)]*\) \} catch \{\}/, 'a failed mark is not swallowed')
})

test('a profile deletion that failed is owed and done before that browser opens again; a second failure keeps it closed', async () => {
  const r = rig()
  try {
    pa.markProfileDeletePending({ agentRoot: r.agentRoot, assistantId: AGENT, userId: RECIPIENT })
    assert.equal(pa.profileDeletePending({ agentRoot: r.agentRoot, assistantId: AGENT, userId: RECIPIENT }), true)
    assert.equal(pa.profileDeletePending({ agentRoot: r.agentRoot, assistantId: AGENT, userId: 'user_other' }), false)
    pa.settleProfileDelete({ agentRoot: r.agentRoot, assistantId: AGENT, userId: RECIPIENT })
    assert.equal(pa.profileDeletePending({ agentRoot: r.agentRoot, assistantId: AGENT, userId: RECIPIENT }), false)
  } finally { r.done() }
  const p = poolRig({ beforeStart: async () => { throw new Error('the folders could not be deleted') } })
  try {
    await assert.rejects(p.pool.acquire(PERSON), (e: any) => e.code === 'browser_cleanup_pending')
    assert.equal(p.engines.length, 0, 'no browser was made')
  } finally { p.done() }
})

test('the host answers a failed close or deletion as not deleted, and keeps it owed', () => {
  const host = readFileSync(join(import.meta.dirname, '..', 'bin', 'hoai-browser-host.mjs'), 'utf8')
  const effects = host.slice(host.indexOf('  _accessEffects(id) {'), host.indexOf('  /** The changes the owner\'s daemon queued from its pairing room. */'))
  assert.doesNotMatch(effects, /try \{ await this\.pool\.release\(ctx\) \} catch \{\}/, 'a failed close is not swallowed')
  assert.doesNotMatch(effects, /try \{ deletePersonBrowserProfile\([^)]*\) \} catch \{\}/, 'a failed deletion is not swallowed')
  assert.match(effects, /markProfileDeletePending\(\{ agentRoot: this\.agentRoot, assistantId: id, userId \}\)/)
  assert.match(effects, /return false\n/)
  assert.match(effects, /return discardBrowser\(this.pool,/)
})
