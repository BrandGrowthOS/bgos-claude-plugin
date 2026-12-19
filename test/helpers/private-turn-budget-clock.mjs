// Loaded only in the hook child. Advance its process clock by the requested
// sleeps. The parent's registered kill timer and all file operations stay real.
import { readFileSync, writeFileSync, writeSync } from 'node:fs'

const { markerPath, startMs, receiptAfterMs } = JSON.parse(process.env.TEST_HOOK_CLOCK)
const sleeps = []
let now = startMs
let sent = false

Object.defineProperty(performance, 'now', {
  value() {
    // Publish the daemon's receipt on the first poll at or after its due time.
    if (!sent && receiptAfterMs !== null && now - startMs >= receiptAfterMs) {
      const { live, turnId, sessionId } = JSON.parse(readFileSync(markerPath, 'utf8'))
      if (!live) throw new Error('expected a live marker before the wait')
      writeFileSync(`${markerPath}.ready`, JSON.stringify({ turnId, sessionId }))
      sent = true
    }
    return now
  },
})

globalThis.setTimeout = (callback, ms, ...args) => {
  sleeps.push(ms)
  now += ms
  return setImmediate(callback, ...args)
}

process.once('exit', () => writeSync(1, JSON.stringify({ sleeps, sent })))
