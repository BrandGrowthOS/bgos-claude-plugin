/**
 * `bgos-agent update` takes EXACTLY the published release, as the daemon's own
 * updater does (test/self-update.published-release.test.ts): the commit of the
 * tag the marketplace names, never the head of origin/main, and never a version
 * that was tagged on main and not published.
 *
 * The REAL bin/bgos-agent against a real bare origin with releases on it
 * (test/helpers/release-origin.ts). Only the marketplace's answer, bun and the
 * service managers are stand-ins (test/helpers/update-host.ts).
 *
 * Before this, update ran `git reset --hard origin/<branch>`, so the first test
 * landed on the commit merged after the release.
 *
 * Run: npx tsx --test test/bgos-agent.update-published-release.test.ts
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { resolvePosixBash } from './helpers/posix-bash.ts'
import { git, releaseOrigin } from './helpers/release-origin.ts'
import { publishedReleaseNodeOptions, writePluginFiles, writeStubs } from './helpers/update-host.ts'

const BASH = process.platform === 'win32' ? null : resolvePosixBash()
const SKIP = BASH ? false : 'needs a POSIX host with bash'

const head = (dir: string) => git(dir, 'rev-parse', 'HEAD')

/** An origin whose main already carries the real script, and a host to run it on. */
function host() {
  const o = releaseOrigin('agent-update-')
  const work = join(o.root, 'work')
  writePluginFiles(work)
  const script = join(work, 'bin', 'bgos-agent')
  const home = join(o.root, 'home')
  mkdirSync(home)
  const stubs = join(o.root, 'stubs')
  writeStubs(stubs)
  return {
    ...o,
    script,
    installs: () => {
      const log = join(stubs, 'calls.log')
      return existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((l) => l.startsWith('bun install')) : []
    },
    update(clone: string, published: string | null, args: string[] = [], env: Record<string, string> = {}) {
      const res = spawnSync(BASH!, [join(clone, 'bin', 'bgos-agent'), 'update', ...args], {
        cwd: clone,
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: home,
          CLAUDE_CONFIG_DIR: join(home, '.claude'),
          PATH: `${stubs}:${process.env.PATH}`,
          NODE_OPTIONS: publishedReleaseNodeOptions(o.root, published),
          ...env,
        },
      })
      return { status: res.status, out: `${res.stdout}\n${res.stderr}` }
    },
  }
}

for (const shallow of [false, true]) {
  for (const args of [[], ['--assistant', '42']]) {
    const name = `${['update', ...args].join(' ')}${shallow ? ', a depth 1 clone' : ''}`
    test(`${name}: lands on the published release, not on a commit merged to main after it`, { skip: SKIP }, () => {
      const h = host()
      h.commit('1.0.0')
      const clone = h.clone({ shallow })
      h.commit('1.0.0', 'work before the release')
      const released = h.commit('1.1.0', 'release 1.1.0')
      h.tag('v1.1.0', released)
      h.commit('1.1.0', 'merged after the release')
      h.tag('v1.2.0', h.commit('1.2.0', 'bumped and tagged, never published'))

      const res = h.update(clone, 'v1.1.0', args)
      assert.equal(res.status, 0, res.out)
      assert.equal(head(clone), released, res.out)
      assert.match(res.out, /plugin updated: 1\.0\.0 -> 1\.1\.0/)
      assert.equal(git(clone, 'status', '--porcelain'), '')
    })
  }
}

for (const shallow of [false, true]) {
  test(`a checkout already ahead of the published release stays where it is${shallow ? ', a depth 1 clone' : ''}`, { skip: SKIP }, () => {
    const h = host()
    h.tag('v1.1.0', h.commit('1.1.0', 'release 1.1.0'))
    const ahead = h.commit('1.1.0', 'merged after the release')
    const clone = h.clone({ shallow })
    h.commit('1.2.0', 'bumped, never published')

    const res = h.update(clone, 'v1.1.0')
    assert.equal(res.status, 0, res.out)
    assert.equal(head(clone), ahead, res.out)
    assert.match(res.out, /already up to date at 1\.1\.0/)
    assert.deepEqual(h.installs(), ['bun install 1.1.0'], 'the rest of the update still runs, once')
  })
}

test('no published release, no update: an unreadable manifest, a missing tag and a tag of another version each leave the checkout alone', { skip: SKIP }, () => {
  const h = host()
  const start = h.commit('1.0.0')
  const clone = h.clone()
  h.tag('v1.3.0', h.commit('1.1.0', 'a tag whose package.json says otherwise'))

  const legs: Array<[string | null, RegExp]> = [
    [null, /the published release could not be read.*the network is down/],
    ['main', /names no published v<x\.y\.z> release/],
    ['v1.2.0', /git fetch of v1\.2\.0 failed/],
    ['v1.3.0', /v1\.3\.0 carries package\.json version 1\.1\.0/],
  ]
  for (const [published, why] of legs) {
    const res = h.update(clone, published)
    assert.equal(res.status, 1, res.out)
    assert.match(res.out, why)
    assert.match(res.out, /the plugin checkout was not changed/)
    assert.equal(head(clone), start, res.out)
  }
  assert.deepEqual(h.installs(), [], 'nothing after the refusal ran')
})

test('commits of its own are never thrown away: a checkout that cannot fast-forward is refused', { skip: SKIP }, () => {
  const h = host()
  h.commit('1.0.0')
  const clone = h.clone()
  const local = h.localCommit(clone, '1.0.0', 'local work')
  h.tag('v1.1.0', h.commit('1.1.0', 'release 1.1.0'))

  const res = h.update(clone, 'v1.1.0')
  assert.equal(res.status, 1, res.out)
  assert.match(res.out, /cannot fast-forward to the published release v1\.1\.0/)
  assert.equal(head(clone), local, res.out)
})

test('a release whose dependencies do not install is rolled back to the commit it started from', { skip: SKIP }, () => {
  const h = host()
  const start = h.commit('1.0.0')
  const clone = h.clone()
  h.tag('v1.1.0', h.commit('1.1.0', 'release 1.1.0'))

  const res = h.update(clone, 'v1.1.0', [], { BUN_INSTALL_FAILS_FOR: '1.1.0' })
  assert.equal(res.status, 1, res.out)
  assert.equal(head(clone), start, res.out)
  assert.match(res.out, /back at 1\.0\.0/)
  assert.doesNotMatch(res.out, /plugin updated/)
  assert.deepEqual(h.installs(), ['bun install 1.1.0', 'bun install 1.0.0'], 'the old dependencies are put back')

  // Rolled back is a detached HEAD, and the next update still moves on from it.
  const again = h.update(clone, 'v1.1.0')
  assert.equal(again.status, 0, again.out)
  assert.match(again.out, /plugin updated: 1\.0\.0 -> 1\.1\.0/)
})

test('a release whose own script does not run is rolled back by the script that started the update', { skip: SKIP }, () => {
  const h = host()
  const start = h.commit('1.0.0')
  const clone = h.clone()
  writeFileSync(h.script, '#!/usr/bin/env bash\nif then\n')
  h.tag('v1.1.0', h.commit('1.1.0', 'release 1.1.0, broken'))

  const res = h.update(clone, 'v1.1.0')
  assert.equal(res.status, 1, res.out)
  assert.equal(head(clone), start, res.out)
  assert.match(res.out, /back at 1\.0\.0/)
})
