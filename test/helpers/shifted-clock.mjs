// Loaded first in a daemon under test (bun --preload). Its wall clock runs ahead of the real one by the number of
// milliseconds written in TEST_CLOCK_OFFSET_FILE, reread every 25 ms, so a test can let minutes pass at once.
// Timers stay real: only what the daemon reads as the time moves.
import { readFileSync } from 'node:fs'

const RealDate = Date
let offset = 0
const read = () => {
  try { offset = Number(readFileSync(process.env.TEST_CLOCK_OFFSET_FILE, 'utf8')) || 0 } catch { /* keep the last one */ }
}
read()
setInterval(read, 25).unref()

globalThis.Date = class Date extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(RealDate.now() + offset)
    else super(...args)
  }
  static now() { return RealDate.now() + offset }
}
