import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

type Ticket = { pid: number; ticket: number | null; name: string }
type Scope = { missionId: number; goalId: number }
/** `sentAt` is when the write went out; a receipt from plugin 0.90.41 or
 * earlier has none, and its file time stands in (the receipt is renamed into
 * place just before its write is sent and rewritten only when it fails). */
type Receipt = { token: string; pid: number; working: boolean; uncertain: boolean; sentAt?: number }
const activeReceipts = new Set<string>()

/** How long after it was sent a write that never answered can still land on
 * the server. The request's own deadline is 30 seconds and the edge in front
 * of the backend closes a connection at 60, so this is a wide margin. Inside
 * it the write may still be in flight, and nothing drops its fence. After it
 * the next write of either value lifts the fence before it is sent. */
export const MISSION_WORKING_WRITE_SETTLE_MS = 5 * 60_000
/** With no write at all, a fence older than this owes no clear any more: the
 * server reads a mark that was not sent again within 30 minutes as not
 * working, so even a landed `true` has ended. */
export const MISSION_WORKING_WRITE_EXPIRY_MS = 30 * 60_000

type Fence = { raw: string | null; receipt: Receipt | null; sentAt: number }

/** The goal's fence, or null when there is none. An unreadable receipt is
 * still a fence; an unknown send time (NaN) never settles and never lapses. */
function readFence(path: string): Fence | null {
  let raw: string
  try { raw = readFileSync(path, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  let receipt: Receipt | null = null
  try { receipt = JSON.parse(raw) } catch { /* corrupt: still fenced */ }
  let sentAt = typeof receipt?.sentAt === 'number' && Number.isFinite(receipt.sentAt) ? receipt.sentAt : NaN
  if (Number.isNaN(sentAt)) {
    try { sentAt = statSync(path).mtimeMs } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    }
  }
  return { raw, receipt, sentAt }
}

/** Inside the gate a fence that cannot be read (not missing: a folder, or no
 * permission) is still a fence, of unknown time. It refuses a new `true` and
 * never settles, but a clear goes through, as in 0.90.41. Its `raw` is null,
 * so nothing rewrites it. */
function readFenceInGate(path: string): Fence | null {
  try { return readFence(path) } catch { return { raw: null, receipt: null, sentAt: NaN } }
}

const fenceAge = (fence: Fence, now: number) => now - fence.sentAt
const fenceLapsed = (fence: Fence, now: number) => fenceAge(fence, now) >= MISSION_WORKING_WRITE_EXPIRY_MS
const fenceSettled = (fence: Fence, at: number) => fenceAge(fence, at) >= MISSION_WORKING_WRITE_SETTLE_MS

function removeFence(path: string): void {
  try { unlinkSync(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

/** The refusal the agent reads, with when the goal can be marked again. It is
 * only ever given inside the unknown write's settle time. */
function fencedRefusal(fence: Fence, now: number): Error {
  const age = fenceAge(fence, now)
  const advice = Number.isFinite(age)
    ? ` Mark it again in ${Math.max(1, Math.ceil((MISSION_WORKING_WRITE_SETTLE_MS - age) / 60_000))} min or later.`
    : ''
  return Object.assign(new Error(`This goal has an unconfirmed write; a later selection cannot safely replace it yet.${advice}`),
    { workingWriteFenced: true })
}

/** PID liveness alone cannot distinguish a queue owner from a reused PID.
 * An unreadable start identity is unknown, never proof that a writer died. */
function processIncarnation(pid: number): string | null {
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const start = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[19]
      const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
      return start && /^\d+$/.test(start) && boot ? `${boot}:${start}` : null
    }
    const value = process.platform === 'win32'
      ? execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`],
      { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
      : execFileSync('ps', ['-p', String(pid), '-o', 'lstart='],
        { encoding: 'utf8', timeout: 1000, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    return value || null
  } catch { return null }
}

function goalDirectory(root: string, scope?: Scope): string {
  if (scope && (!Number.isSafeInteger(scope.missionId) || scope.missionId <= 0 ||
    !Number.isSafeInteger(scope.goalId) || scope.goalId <= 0)) throw new Error('Invalid working-mark scope.')
  return scope ? join(root, `${scope.missionId}-${scope.goalId}`) : root
}

/** Call only inside the goal's write gate. Successful manual writes replace
 * the generation so other daemons can retire their old automatic ownership. */
export function createMissionWorkingGeneration(root: string) {
  return {
    read(scope: Scope): string {
      try { return readFileSync(join(goalDirectory(root, scope), 'generation'), 'utf8') } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
        throw error
      }
    },
    advance(scope: Scope): string {
      const path = join(goalDirectory(root, scope), 'generation')
      const generation = randomUUID()
      writeFileSync(`${path}.tmp`, generation, { mode: 0o600 })
      renameSync(`${path}.tmp`, path)
      return generation
    },
  }
}

/** An unknown write remains a cleanup obligation, even after an acknowledged
 * clear, while the original server operation could still commit: until a
 * write sent after MISSION_WORKING_WRITE_SETTLE_MS lifts its fence, or it
 * lapses at MISSION_WORKING_WRITE_EXPIRY_MS. */
export function hasUnconfirmedWorkingWrite(root: string, scope: Scope, now: () => number = Date.now): boolean {
  let fence: Fence | null
  try {
    fence = readFence(join(goalDirectory(root, scope), 'unconfirmed-write'))
  } catch {
    return true
  }
  if (!fence) return false
  if (fenceLapsed(fence, now())) return false
  return !fence.receipt || fence.receipt.uncertain || !activeReceipts.has(fence.receipt.token)
}

/** A pairing-local bakery queue. Each writer only updates its own unique file.
 * Hold the ticket until HTTP settles so a delayed old clear cannot overtake
 * its successor. Live writers are never evicted on a wall-clock deadline.
 *
 * A write that never answered leaves a fence. While that write could still
 * land, the fence refuses a new `true` and outlives any clear. Once it has
 * settled, the next write of either value lifts the fence before it is sent.
 * A write still in flight holds its ticket, so nothing reaches its fence.
 * `now` is the fence clock; the queue wait is real time.
 */
export function createMissionWorkingWriteLock(root: string, options: { waitMs?: number; now?: () => number } = {}) {
  const now = options.now ?? Date.now
  const incarnation = processIncarnation(process.pid)
  const readTickets = (directory: string): Ticket[] => {
    const tickets: Ticket[] = []
    for (const name of readdirSync(directory).filter(name => name.endsWith('.json'))) {
      const path = join(directory, name)
      let record: { pid?: unknown; ticket?: unknown; incarnation?: unknown }
      try {
        record = JSON.parse(readFileSync(path, 'utf8'))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw new Error('Working-mark write queue is unreadable.')
      }
      if (!Number.isSafeInteger(record.pid) || Number(record.pid) <= 0 ||
        (record.incarnation != null && (typeof record.incarnation !== 'string' || !record.incarnation)) ||
        (record.ticket !== null && (!Number.isSafeInteger(record.ticket) || Number(record.ticket) <= 0))) {
        throw new Error('Working-mark write queue is invalid.')
      }
      const pid = Number(record.pid)
      let obsolete = false
      try {
        process.kill(pid, 0)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
          obsolete = true
        }
        // EPERM or an unknown probe failure is not proof of death.
      }
      const current = pid === process.pid ? incarnation : processIncarnation(pid)
      if (record.incarnation && current && record.incarnation !== current) obsolete = true
      if (obsolete) {
        // Unique names are never reused. Receipts are independent and stay put.
        try { unlinkSync(path) } catch (removeError) {
          if ((removeError as NodeJS.ErrnoException).code !== 'ENOENT') throw removeError
        }
        continue
      }
      tickets.push({ pid, ticket: record.ticket as number | null, name })
    }
    return tickets
  }

  return async <T>(work: () => Promise<T>, scope?: Scope, working = true): Promise<T> => {
    // Each invocation owns its path, including when callers share the factory.
    const target = goalDirectory(root, scope)
    return run(target, work, working)
  }

  async function run<T>(directory: string, work: () => Promise<T>, working: boolean): Promise<T> {
    if (!incarnation) throw new Error('Working-mark process identity is unavailable.')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const name = `${process.pid}-${randomUUID()}.json`
    const path = join(directory, name)
    const temp = `${path}.tmp`
    const publish = (ticket: number | null) => {
      writeFileSync(temp, JSON.stringify({ pid: process.pid, incarnation, ticket }), { mode: 0o600 })
      renameSync(temp, path)
    }
    const deadline = Date.now() + (options.waitMs ?? 30_000)
    try {
      publish(null)
      const ticket = Math.max(0, ...readTickets(directory).map(record => record.ticket ?? 0)) + 1
      if (!Number.isSafeInteger(ticket)) throw new Error('Working-mark write queue is full.')
      publish(ticket)
      for (;;) {
        const waiting = readTickets(directory).some(record => record.name !== name && (
          record.ticket === null || record.ticket < ticket || (record.ticket === ticket && record.name < name)
        ))
        if (!waiting) {
          const fence = join(directory, 'unconfirmed-write')
          // Holding the first ticket means no live writer of this goal is
          // mid-request, so a fence here belongs to a write that already
          // ended without an answer, or to a process that died sending it.
          let prior = readFenceInGate(fence)
          const at = now()
          // A send time in the future means the wall clock stepped back
          // since. That send has happened, so now is a late bound for it:
          // the fence dates from now and waits 5 minutes, not the step. A
          // file time, standing in for an older receipt's send time, can run
          // a fraction of a millisecond ahead of the clock; that is no step.
          if (prior && prior.sentAt > at + 1_000) {
            const kept: Receipt = { ...(prior.receipt ?? { token: name, pid: process.pid, working }), uncertain: true, sentAt: at }
            writeFileSync(temp, JSON.stringify(kept), { mode: 0o600 })
            renameSync(temp, fence)
            prior = { raw: JSON.stringify(kept), receipt: kept, sentAt: at }
          }
          // Once that write has settled it has landed or never will, so the
          // write about to go out is the last word on the server, whatever
          // its value. It carries its own receipt below: answered, its owner
          // holds the mark; lost, the receipt is the new fence. Only inside
          // the settle time is a `true` refused and a clear sent fenced.
          if (prior && fenceSettled(prior, at)) {
            try {
              removeFence(fence)
              prior = null
            } catch { /* the fence stays, and so does its refusal */ }
          }
          const fenced = prior !== null
          if (prior && working) throw fencedRefusal(prior, now())
          // Persist BEFORE sending a write, so a timeout or process death
          // cannot let a later mark overtake an unknown remote operation.
          const sentAt = now()
          const receipt: Receipt = { token: name, pid: process.pid, working, uncertain: false, sentAt }
          if (!fenced) {
            activeReceipts.add(name)
            writeFileSync(temp, JSON.stringify(receipt), { mode: 0o600 })
            renameSync(temp, fence)
          }
          let acknowledged = false
          try {
            const result = await work()
            acknowledged = true
            return result
          } catch (error) {
            const outcome = error as { status?: unknown; workingWriteNotSent?: boolean }
            acknowledged = typeof outcome?.status === 'number' || outcome?.workingWriteNotSent === true
            if (!fenced && !acknowledged) {
              writeFileSync(temp, JSON.stringify({ ...receipt, uncertain: true }), { mode: 0o600 })
              renameSync(temp, fence)
            } else if (prior && prior.raw !== null && !acknowledged && readFenceInGate(fence)?.raw === prior.raw) {
              // A clear that went out under the fence and got no answer is an
              // unknown write too: the fence now dates from it, so no later
              // write and no lapse can come before it could land. Its value
              // is the newest unknown one; the token stays the first write's.
              const kept: Receipt = prior.receipt ? { ...prior.receipt, working, uncertain: true, sentAt } : { ...receipt, uncertain: true }
              writeFileSync(temp, JSON.stringify(kept), { mode: 0o600 })
              renameSync(temp, fence)
            }
            throw error
          } finally {
            // An answered write's own receipt goes. A clear sent under the
            // fence leaves it for a write after the settle time. A receipt
            // that cannot be removed stays and settles like a lost write's;
            // it never turns this answered write into a failure.
            if (!fenced && acknowledged) {
              try {
                if (readFence(fence)?.receipt?.token === name) removeFence(fence)
              } catch { /* the receipt stays as a fence */ }
            }
          }
        }
        if (Date.now() >= deadline) throw new Error('Working-mark write queue timed out.')
        await delay(10)
      }
    } finally {
      activeReceipts.delete(name)
      for (const own of [temp, path]) {
        try { unlinkSync(own) } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
    }
  }
}
