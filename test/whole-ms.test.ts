/**
 * Every time limit of a pairing is a whole number of milliseconds, made in one
 * place (lib/whole-ms.mjs).
 *
 * A limit worked out from `performance.now()` holds a part of a millisecond.
 * `AbortSignal.timeout` and a child's `timeout` refuse such a number, and the
 * code around them took that for a request with no answer: nothing was sent,
 * and a pairing that worked ended as failed. It was found twice, in two
 * limits. So no limit goes to a timer, a request or a child by itself any
 * more, and the last test here reads the files to keep it so.
 *
 * No em or en dashes in this file.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'

import { aclLimitMs, bindWaitMs, exchangeLimitMs, keyLockWaitMs, PAIR_LIMITS } from '../bin/bgos-pair.mjs'
import { createWindowsVaultSecurity } from '../lib/vault-host.mjs'
import { PAIR_TIMEOUT_MS } from '../lib/watcher-core.mjs'
import { childLimit, pause, timeLimit, wholeMs } from '../lib/whole-ms.mjs'

const ODD = [0.1, 0.37, 1 / 3, 0.5, 0.999999, Number.EPSILON, 1e-9]
const isWhole = (ms: number) => Number.isInteger(ms) && ms >= 0 && !Object.is(ms, -0)

test('odd fractions, and times that are over, become whole numbers that are never below zero', () => {
  for (const base of [-170_000, -1, 0, 1, 7, 999, 9_999, 34_100, 85_000, 169_999]) {
    for (const part of ODD) {
      const ms = wholeMs(base + part)
      assert.ok(isWhole(ms), `${base + part} gave ${ms}`)
      assert.ok(ms <= Math.max(0, base + part), 'never longer than the time that is left')
      assert.ok(isWhole(childLimit(base + part)) && childLimit(base + part) >= 1, 'a child limit of 0 means no limit')
    }
  }
  assert.equal(wholeMs(10_000), 10_000)
  assert.equal(wholeMs(Number.NaN), 0)
  // A longer timer than this fires at once, so the longest one stands in for "for ever".
  assert.equal(wholeMs(Infinity), 2 ** 31 - 1)
})

test('a request, a pause and a child take every one of them', async () => {
  for (const part of ODD) {
    assert.equal(timeLimit(50_000 + part).aborted, false)
    await pause(part)
    await pause(-5 + part)
    await new Promise<void>((done, fail) => {
      execFile(process.execPath, ['--version'], { timeout: childLimit(60_000 + part) }, (error) => error ? fail(error) : done())
    })
  }
})

test('each limit a pairing works out is whole after any odd time', () => {
  for (let at = 0; at < 200_000; at += 997.37) {
    for (const part of ODD) {
      for (const limit of [exchangeLimitMs, bindWaitMs, aclLimitMs, keyLockWaitMs]) {
        assert.ok(isWhole(limit(at + part)), `${limit.name} gave ${limit(at + part)} after ${at + part} ms`)
      }
    }
  }
})

test('a Windows access list check gets a whole limit, whether it is a number or the time that is left', async () => {
  const acl = JSON.stringify({ userSid: 'S-1-5-21-1', ownerSid: 'S-1-5-21-1', protected: true, entries: [] })
  for (const timeoutMs of [12_345.67, () => 12_345.67]) {
    const seen: number[] = []
    const execFileImpl = (_file: string, _args: string[], options: any, done: any) => { seen.push(options.timeout); done(null, acl) }
    await createWindowsVaultSecurity({ execFileImpl: execFileImpl as any, timeoutMs }).readWindowsAcl('C:\\x')
    assert.deepEqual(seen, [12_345])
  }
})

test('the command that protects the credentials file fits in what is left, and the whole stays inside the Helper\'s time', () => {
  assert.equal(aclLimitMs(0), 15_000)
  // At worst it starts when the wait for the agent has ended, and the install still follows it.
  const worst = PAIR_LIMITS.TOTAL_MS - PAIR_LIMITS.INSTALL_MS
  assert.ok(aclLimitMs(worst) >= 1_000, 'it is tried even then: without it the file is not protected')
  assert.ok(worst + aclLimitMs(worst) + PAIR_LIMITS.INSTALL_MS <= PAIR_TIMEOUT_MS - 5_000)
})

test('wiring: no limit reaches a timer, a request or a child except through lib/whole-ms.mjs', () => {
  for (const name of ['bin/bgos-pair.mjs', 'lib/vault-host.mjs', 'lib/vault-host-auto.mjs']) {
    const code = readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')
      .split('\n').filter((line) => !/^\s*(\/\/|\/?\*)/.test(line)).join('\n')
    assert.doesNotMatch(code, /AbortSignal\.timeout|\bsetTimeout\b/, name)
    for (const [found] of code.matchAll(/\btimeout:[^\n]*/g)) assert.match(found, /^timeout: childLimit\(/, name)
    for (const [found] of code.matchAll(/\bsetInterval\([^]*?\n {2}\}, [^\n]*/g)) assert.match(found, /childLimit\([^)]*\)\)$/, name)
  }
  const pair = readFileSync(new URL('../bin/bgos-pair.mjs', import.meta.url), 'utf8')
  assert.match(pair, /aclTimeoutMs: aclLimitMs\(elapsed\(\)\)/, 'a pairing passes the time that is left')
})
