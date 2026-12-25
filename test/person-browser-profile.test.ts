/**
 * A revoked share takes the person's browser profile off this computer:
 *
 *   - the folders are the ones the browser host keys by the person's
 *     principal (`user-<id>`), the profile and its page output, never the
 *     owner's and never another person's;
 *   - only a share that ENDED says so (share_revoked, view_removed,
 *     agent_transferred), never a lane stopped for any other reason;
 *   - the owner's daemon deletes on `lane_revoked` and leaves the reason in
 *     the revoke marker the browser host reads.
 *
 * No em or en dashes in this file.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { browserPathsFor, principalDirName } from '../bin/hoai-browser-host.mjs'
import { lanePaths } from '../lib/lane-core.mjs'
import { handleLaneRevoked } from '../lib/lane-owner.ts'
import {
  deletePersonBrowserProfile,
  personBrowserDirs,
  personShareEnded,
  SHARE_ENDED_REASONS,
  personRevokedPath,
} from '../lib/person-browser-profile.mjs'

function home() {
  const dir = mkdtempSync(join(tmpdir(), 'pbp-'))
  const agentRoot = join(dir, '.bgos-agent')
  const make = (principal: string) => {
    const p = browserPathsFor({ agentRoot, assistantId: 1076, principal })
    for (const d of [p.profileDir, p.outputDir, p.heldDir]) { mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'Cookies'), 'made-up') }
    return p
  }
  return { dir, agentRoot, make, done: () => rmSync(dir, { recursive: true, force: true }) }
}

test('the person\'s folders are exactly the host\'s for user-<id>', () => {
  const h = home()
  try {
    const p = browserPathsFor({ agentRoot: h.agentRoot, assistantId: 1076, principal: 'user-user_Reader1' })
    // The profile, its page output and its downloads (held/ sits inside the downloads folder).
    assert.deepEqual(personBrowserDirs({ agentRoot: h.agentRoot, assistantId: 1076, userId: 'user_Reader1' }), [p.profileDir, p.outputDir, join(p.heldDir, '..')])
    assert.equal(typeof principalDirName, 'function', 'the host still exports it')
  } finally { h.done() }
})

test('delete removes that person\'s profile only', () => {
  const h = home()
  try {
    const reader = h.make('user-user_Reader1')
    const visitor = h.make('user-user_Visitor1')
    const owner = h.make('owner')
    const removed = deletePersonBrowserProfile({ agentRoot: h.agentRoot, assistantId: 1076, userId: 'user_Reader1' })
    assert.deepEqual(removed, [reader.profileDir, reader.outputDir, join(reader.heldDir, '..')])
    assert.ok(!existsSync(reader.profileDir) && !existsSync(reader.outputDir) && !existsSync(reader.heldDir))
    for (const kept of [visitor.profileDir, visitor.heldDir, owner.profileDir, owner.outputDir, owner.heldDir]) assert.ok(existsSync(kept), kept)
    assert.deepEqual(deletePersonBrowserProfile({ agentRoot: h.agentRoot, assistantId: 1076, userId: 'user_Reader1' }), [], 'nothing left')
    assert.throws(() => deletePersonBrowserProfile({ agentRoot: h.agentRoot, assistantId: 1076, userId: 'user_Own1', ownerUserId: 'user_Own1' }), 'never the owner')
    for (const bad of ['../owner', '', 'user_x/../../y']) {
      assert.throws(() => deletePersonBrowserProfile({ agentRoot: h.agentRoot, assistantId: 1076, userId: bad }), bad)
    }
    assert.throws(() => deletePersonBrowserProfile({ agentRoot: h.agentRoot, assistantId: '../1', userId: 'user_Reader1' }))
  } finally { h.done() }
})

test('only a share that ended counts, read from the lane\'s revoke marker', () => {
  const h = home()
  try {
    assert.deepEqual([...SHARE_ENDED_REASONS], ['share_revoked', 'view_removed', 'agent_transferred'])
    const marker = personRevokedPath({ agentRoot: h.agentRoot, assistantId: 1076, userId: 'user_Reader1' })
    assert.equal(marker, lanePaths({ home: h.dir, assistantId: '1076', userId: 'user_Reader1' }).revokedPath)
    const ended = () => personShareEnded({ agentRoot: h.agentRoot, assistantId: 1076, userId: 'user_Reader1' })
    assert.equal(ended(), false, 'no marker')
    mkdirSync(join(marker, '..'), { recursive: true })
    writeFileSync(marker, JSON.stringify({ reason: 'revoked', by: 'owner-daemon' }))
    assert.equal(ended(), false, 'an older marker names no share reason')
    writeFileSync(marker, JSON.stringify({ reason: 'revoked', shareReason: 'session_refused' }))
    assert.equal(ended(), false)
    writeFileSync(marker, JSON.stringify({ reason: 'revoked', shareReason: 'share_revoked' }))
    assert.equal(ended(), true)
    writeFileSync(marker, 'not json')
    assert.equal(ended(), false)
  } finally { h.done() }
})

test('an earlier version\'s revoke marker counts only from the folder spelled exactly as the id, alone in its case', () => {
  const h = home()
  try {
    const people = join(h.agentRoot, '1076', 'people')
    const ended = (userId: string, listPeople?: (dir: string) => string[]) => personShareEnded({ agentRoot: h.agentRoot, assistantId: 1076, userId, ...(listPeople ? { listPeople } : {}) } as never)
    mkdirSync(join(people, 'user_Reader1'), { recursive: true })
    writeFileSync(join(people, 'user_Reader1', 'revoked.json'), JSON.stringify({ reason: 'revoked', shareReason: 'share_revoked' }))
    assert.equal(ended('user_Reader1'), true, 'the earlier version\'s folder of this id')
    // A folding disk opens user_Reader1's folder for user_reader1, a different person; the folder list says whose it is.
    const reads: string[] = []
    const folding = (userId: string) => personShareEnded({
      agentRoot: h.agentRoot, assistantId: 1076, userId,
      readText: (p: string) => { reads.push(p); return readFileSync(p.replace(`/people/${userId}/`, '/people/user_Reader1/'), 'utf8') },
    } as never)
    assert.equal(folding('user_reader1'), false, 'another person\'s marker by case is never this person\'s')
    // Two spellings that differ only by case: neither is read, the keyed marker alone decides.
    mkdirSync(join(people, 'user_READER1'), { recursive: true })
    assert.equal(ended('user_Reader1', () => ['user_Reader1', 'user_READER1']), false)
  } finally { h.done() }
})

test('the owner daemon queues removal of the profile on a share that ended, and leaves the reason in the marker', () => {
  const h = home()
  try {
    const reader = h.make('user-user_Reader1')
    const paths = lanePaths({ home: h.dir, assistantId: '1076', userId: 'user_Reader1' })
    mkdirSync(paths.laneDir, { recursive: true })
    const deps = { assistantId: '1076', home: h.dir, log: () => {} }
    assert.equal(handleLaneRevoked({ assistantId: 1076, actorUserId: 'user_Reader1', reason: 'share_revoked' }, deps as never), true)
    assert.ok(existsSync(reader.profileDir), 'the host must stop it first')
    assert.equal(JSON.parse(readFileSync(paths.revokedPath, 'utf8')).shareReason, 'share_revoked')
    // A lane stopped for another reason keeps the person's profile.
    const visitor = h.make('user-user_Visitor1')
    mkdirSync(lanePaths({ home: h.dir, assistantId: '1076', userId: 'user_Visitor1' }).laneDir, { recursive: true })
    assert.equal(handleLaneRevoked({ assistantId: 1076, actorUserId: 'user_Visitor1', reason: 'session_refused' }, deps as never), true)
    assert.ok(existsSync(visitor.profileDir), 'kept')
    // No lane folder (the person never had a lane here): the profile still goes.
    const third = h.make('user-user_Third1')
    assert.equal(handleLaneRevoked({ assistantId: 1076, actorUserId: 'user_Third1', reason: 'agent_transferred' }, deps as never), false)
    assert.ok(existsSync(third.profileDir))
    // The owner is never a person whose share ended.
    const own = h.make('user-user_Own1')
    handleLaneRevoked({ assistantId: 1076, actorUserId: 'user_Own1', reason: 'share_revoked' }, { ...deps, ownerUserId: 'user_Own1' } as never)
    assert.ok(existsSync(own.profileDir))
    const queued = readFileSync(join(h.agentRoot, '1076', 'vault-people-access.queue.jsonl'), 'utf8').trim().split('\n')
    assert.deepEqual(queued.map(line => JSON.parse(line).userId), ['user_Reader1', 'user_Third1'])
  } finally { h.done() }
})

test('a removal that leaves the folder in place cannot count as done', () => {
  const h = home()
  try {
    h.make('user-user_recipient')
    assert.throws(() => deletePersonBrowserProfile({ agentRoot: h.agentRoot, assistantId: '1076', userId: 'user_recipient', rm: () => {} }), /still present/)
  } finally { h.done() }
})
