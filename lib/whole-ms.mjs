/**
 * The one place where a time limit becomes a number a timer, a request or a
 * child process takes.
 *
 * A limit worked out from `performance.now()` holds a part of a millisecond,
 * and `AbortSignal.timeout` and a child's `timeout` THROW on such a number.
 * The code around them reads that as a request with no answer, so a pairing
 * that worked ended as failed (found twice). bin/bgos-pair.mjs,
 * lib/vault-host.mjs and lib/vault-host-auto.mjs therefore start every timer,
 * request limit and child limit through here (test/whole-ms.test.ts).
 *
 * Plain JavaScript, node builtins only. No em or en dashes in this file.
 */

/** The longest timer there is: setTimeout fires a longer one at once. */
const LONGEST_MS = 2 ** 31 - 1

/**
 * Whole milliseconds, rounded down, never below zero.
 * @param {number} ms
 * @returns {number}
 */
export function wholeMs(ms) {
  const whole = Math.floor(ms)
  return whole > 0 ? Math.min(whole, LONGEST_MS) : 0
}

/**
 * The signal that ends a request after `ms`.
 * @param {number} ms
 * @returns {AbortSignal}
 */
export const timeLimit = (ms) => AbortSignal.timeout(wholeMs(ms))

/**
 * The `timeout` of a child process. At least 1, because 0 means no limit there.
 * @param {number} ms
 * @returns {number}
 */
export const childLimit = (ms) => Math.max(1, wholeMs(ms))

/**
 * Wait for `ms`.
 * @param {number} ms
 * @returns {Promise<void>}
 */
export const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, wholeMs(ms)) })
