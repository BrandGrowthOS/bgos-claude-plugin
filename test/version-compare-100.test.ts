// 0.92.100 is newer than 0.92.99. Read as text it is older, so every comparison of two versions in this repo is asked.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { normalizeCoreState } from '../bin/bgos-daemon-wrapper.mjs'
import * as checkup from '../lib/agent-checkup.mjs'
import * as idle from '../lib/idle-update.mjs'
import * as installed from '../lib/installed-plugin-refresh.mjs'
import { releaseIsNewer } from '../lib/published-release.mjs'
import * as selfUpdate from '../lib/self-update.ts'
import * as planner from '../lib/update-planner.mjs'
import { isAdvance } from '../scripts/check-version-bump.mjs'

const older = '0.92.99', newer = '0.92.100'

test('every version compare in the repo reads .100 as newer than .99', () => {
  for (const [name, compare] of [
    ['agent-checkup', checkup.compareVersions], ['idle-update', idle.compareVersions], ['installed-plugin-refresh', installed.compareVersions],
    ['self-update', (a: string, b: string) => selfUpdate.compareSemver(selfUpdate.parseSemver(a)!, selfUpdate.parseSemver(b)!)],
    ['update-planner', (a: string, b: string) => planner.compareSemver(planner.parseSemver(a)!, planner.parseSemver(b)!)],
  ] as const) {
    assert.ok(compare(newer, older)! > 0, name)
    assert.ok(compare(older, newer)! < 0, name)
    assert.equal(compare(newer, newer), 0, name)
  }
  assert.equal(idle.isNewerVersion(newer, older), true)
  assert.equal(idle.isNewerVersion(older, newer), false)
  assert.equal(selfUpdate.decideVersionUpdate(older, newer).kind, 'update')
  assert.equal(selfUpdate.decideVersionUpdate(newer, older).kind, 'skip')
  assert.equal(releaseIsNewer(`v${newer}`, older), true)
  assert.equal(releaseIsNewer(`v${older}`, newer), false)
  assert.equal(isAdvance(newer, older), true)
  assert.equal(isAdvance(older, newer), false)
  // The wrapper's own compare is not exported: an update under way is valid state only from an older version to a newer.
  const moving = (previousVersion: string, targetVersion: string) => normalizeCoreState({
    schemaVersion: 1, disabled: false, resetArmed: false, validationPending: true, rollbackPending: false, crashCount: 0,
    validationBootStartedAt: null, previousCommit: 'a'.repeat(40), targetCommit: 'b'.repeat(40), previousVersion, targetVersion,
    lastRollbackFromCommit: null, lastRollbackFromVersion: null,
  })
  assert.notEqual(moving(older, newer), null)
  assert.equal(moving(newer, older), null)
})

test('the version is written the same in every place, with an entry in the changelog', () => {
  const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
  const { version } = read('package.json')
  const lock = read('package-lock.json')
  assert.deepEqual([read('.claude-plugin/plugin.json').version, lock.version, lock.packages[''].version], [version, version, version])
  assert.match(readFileSync('CHANGELOG.md', 'utf8'), new RegExp(`^## ${version.replaceAll('.', '\\.')}$`, 'm'))
})
