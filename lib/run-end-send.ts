/**
 * Sending the `end_run` report: a refusal is told as a refusal, a lost answer
 * is not.
 *
 * Why. The server can end the run and its answer can still be lost (no answer
 * in time, a dropped connection, a gateway 502/503/504, a fault after the run
 * was already marked ended). Telling the agent "it is still open, so reply as
 * usual" then gives the owner a message for a run recorded as No change.
 *
 * So a lost answer is asked once more. The route is idempotent: a repeat
 * answers `{ ended: false, outcome }` with the FIRST outcome and changes
 * nothing. When the second ask is lost too, the agent is told the result is
 * not known and to call end_run again, which is just as safe.
 *
 * The post and the sleep are passed in, so tests drive it without a clock.
 * Its sibling for the schedule create is ./schedule-send.ts.
 */

/** How long to wait before the one second ask, as the schedule create waits. */
export const RUN_END_REASK_DELAY_MS = 750

/** What the agent reads when no ask got a usable answer. The run may have ended. */
export const RUN_END_UNKNOWN_TEXT =
  'The server gave no answer that could be read, so it is not known whether the run ended. ' +
  'Call end_run again with the same arguments: repeating it is safe. If that gives no answer either, reply as usual.'

export type RunEndSendResult = { ok: true; result: unknown } | { ok: false; error: string }

export interface RunEndSendOptions {
  /** One attempt, the same request each time. Throws httpFailure (a `status`) for an answered refusal. */
  post: () => Promise<unknown>
  sleep?: (ms: number) => Promise<void>
  log?: (line: string) => void
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * No status means nothing readable came back. A 5xx is a gateway that never
 * got the answer or a server that failed part way, so neither says the run is
 * still open. Only a lower status is the server saying no.
 */
function isLostAnswer(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status
  return typeof status !== 'number' || status >= 500
}

export async function sendRunEnd(opts: RunEndSendOptions): Promise<RunEndSendResult> {
  const sleep = opts.sleep ?? defaultSleep
  const log = opts.log ?? (() => {})
  for (let ask = 1; ; ask++) {
    try {
      return { ok: true, result: await opts.post() }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (!isLostAnswer(err)) {
        return { ok: false, error: `The run was not ended: ${message}. It is still open, so reply as usual.` }
      }
      log(`end_run: no usable answer to ask ${ask} of 2: ${message}`)
      if (ask === 2) return { ok: false, error: RUN_END_UNKNOWN_TEXT }
      await sleep(RUN_END_REASK_DELAY_MS)
    }
  }
}
