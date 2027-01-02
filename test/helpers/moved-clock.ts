/**
 * Loaded into a daemon before server.ts (`bun --preload`): its clock runs as the real one does, and is as many ms ahead as the file
 * $TEST_CLOCK_AHEAD says. So a test makes minutes pass, as a computer that slept sees them. Timers and deadlines stay real.
 */
import { readFileSync } from 'node:fs'

const path = process.env.TEST_CLOCK_AHEAD!
const RealDate = Date
let ahead = 0
const read = () => {
  const ms = Number(readFileSync(path, 'utf8'))
  if (Number.isFinite(ms)) ahead = ms
}
read()
setInterval(read, 50).unref()

globalThis.Date = class extends RealDate {
  constructor(...args: unknown[]) {
    if (args.length) super(...(args as [number]))
    else super(RealDate.now() + ahead)
  }
  static now() {
    return RealDate.now() + ahead
  }
} as DateConstructor
