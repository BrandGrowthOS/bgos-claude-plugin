/**
 * A launchd bootstrap that keeps failing says WHY it failed (2026-12-31).
 *
 * One Mac reported `Bootstrap failed: 5: Input/output error` fifteen times on
 * 0.92.90, after all six retries each time. The unload race those retries
 * cover is not it, and launchd answers 5 for other reasons too: the label is
 * disabled in the gui domain, or the same label is already loaded from
 * another plist. The report carried nothing that tells them apart. Now a
 * failed install reads the job back (`launchctl print`: its path and state
 * lines only) and the domain's disabled list for this label, and adds them to
 * the message, with the HOME folder written as ~.
 *
 * Run: npx tsx --test test/watcher-service.launchd-failure.test.ts
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { installWatcherService, watcherServiceSpec } from '../lib/watcher-service.mjs'
import { memoryFs } from './helpers/memory-fs.ts'

const POSIX = { home: '/Users/kc', nodePath: '/usr/local/bin/node', bundleDir: '/Users/kc/.bgos-agent/watcher', uid: 501, username: 'kc', env: {} }
const NOT_LOADED = { code: 113, stdout: '', stderr: 'Could not find service in domain for user gui: 501' }

function spec() {
  return watcherServiceSpec({ platform: 'darwin', ...POSIX })
}

function launchdPrint(path: string, state: string) {
  return [
    `gui/501/label = {`,
    `\tactive count = 0`,
    `\tpath = ${path}`,
    `\ttype = LaunchAgent`,
    `\tstate = ${state}`,
    `\tprogram = /usr/local/bin/node`,
    `\tendpoints = {`,
    `\t\tstate = active`,
    `\t}`,
    `}`,
  ].join('\n')
}

/** Bootstrap always fails with rc 5; the read backs answer as scripted once a bootstrap was tried. */
function failingBootstrap(after: { print: { code: number; stdout: string; stderr: string }; disabled: string }) {
  const calls: string[] = []
  let tried = false
  const exec = async (file: string, args: readonly string[]) => {
    calls.push(`${file} ${args.join(' ')}`)
    const done = (r: { code: number; stdout?: string; stderr?: string }) => ({ code: r.code, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: null, timedOut: false })
    if (args[0] === 'bootstrap') {
      tried = true
      return done({ code: 5, stderr: 'Bootstrap failed: 5: Input/output error' })
    }
    if (args[0] === 'print') return done(tried ? after.print : NOT_LOADED)
    if (args[0] === 'print-disabled') return done({ code: 0, stdout: after.disabled })
    return done({ code: 0 })
  }
  return { calls, exec }
}

test('a failed bootstrap names the loaded job state, says it is this plist, and that the label is disabled', async () => {
  const s = spec()
  const plist = s.files[0]!.path
  const { calls, exec } = failingBootstrap({
    print: { code: 0, stdout: launchdPrint(plist, 'not running'), stderr: '' },
    disabled: `\tdisabled services = {\n\t\t"com.apple.Siri.agent" => enabled\n\t\t"${s.label}" => disabled\n\t}`,
  })
  const result = await installWatcherService(s, { exec, fs: memoryFs(), sleep: async () => {} })
  assert.equal(result.ok, false)
  assert.match(result.message, /Bootstrap failed: 5/)
  assert.match(result.message, /launchd: state = not running, path = this plist, disabled = yes/)
  assert.ok(calls.includes(`launchctl print-disabled gui/501`), calls.join('\n'))
  assert.doesNotMatch(result.message, /\/Users\/kc/, 'the HOME folder never appears')
  assert.ok(result.message.length <= 300, `fits the progress message cap: ${result.message.length}`)
})

test('a job loaded from another plist is named with its path, HOME written as ~', async () => {
  const s = spec()
  const { exec } = failingBootstrap({
    print: { code: 0, stdout: launchdPrint('/Users/kc/Library/LaunchAgents/old-copy.plist', 'running'), stderr: '' },
    disabled: `\tdisabled services = {\n\t\t"${s.label}" => enabled\n\t}`,
  })
  const result = await installWatcherService(s, { exec, fs: memoryFs(), sleep: async () => {} })
  assert.match(result.message, /launchd: state = running, path = ~\/Library\/LaunchAgents\/old-copy\.plist, disabled = no/)
})

test('a job launchd does not know, and a label the disabled list does not name', async () => {
  const s = spec()
  const { exec } = failingBootstrap({ print: NOT_LOADED, disabled: '\tdisabled services = {\n\t}' })
  const result = await installWatcherService(s, { exec, fs: memoryFs(), sleep: async () => {} })
  assert.match(result.message, /launchd: not loaded, disabled = not listed/)
})

test('a read back that cannot run still reports the bootstrap failure as before', async () => {
  const s = spec()
  let tried = false
  const exec = async (_file: string, args: readonly string[]) => {
    if (args[0] === 'bootstrap') {
      tried = true
      return { code: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error', error: null, timedOut: false }
    }
    if (tried && (args[0] === 'print' || args[0] === 'print-disabled')) throw new Error('spawn failed')
    if (args[0] === 'print') return { ...NOT_LOADED, error: null, timedOut: false }
    return { code: 0, stdout: '', stderr: '', error: null, timedOut: false }
  }
  const result = await installWatcherService(s, { exec, fs: memoryFs(), sleep: async () => {} })
  assert.equal(result.ok, false)
  assert.match(result.message, /^launchctl bootstrap gui\/501 .* failed \(rc 5\): Bootstrap failed: 5: Input\/output error/)
})

test('linux and windows failures are unchanged (no launchd read back)', async () => {
  const s = watcherServiceSpec({ platform: 'linux', home: '/home/kc', nodePath: '/usr/bin/node', bundleDir: '/home/kc/.bgos-agent/watcher', uid: 1000, username: 'kc', env: {} })
  const calls: string[] = []
  const exec = async (file: string, args: readonly string[]) => {
    calls.push(`${file} ${args.join(' ')}`)
    if (args.includes('enable') || args.includes('start')) return { code: 1, stdout: '', stderr: 'Failed to start', error: null, timedOut: false }
    return { code: 0, stdout: '', stderr: '', error: null, timedOut: false }
  }
  const result = await installWatcherService(s, { exec, fs: memoryFs(), sleep: async () => {} })
  assert.equal(result.ok, false)
  assert.doesNotMatch(result.message, /launchd:/)
  assert.equal(calls.some((c) => c.startsWith('launchctl')), false)
})
