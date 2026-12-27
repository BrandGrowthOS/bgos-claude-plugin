// Only fields that the CLI or switcher measured can reach the usage POST.
import { createHash } from 'node:crypto'

export const usageId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const windows = [
  ['five_hour', 'five_hour'], ['seven_day', 'week'],
  ['seven_day_opus', 'model', 'opus'], ['seven_day_sonnet', 'model', 'sonnet'],
]
const explicitlyDisabled = ['org_level_disabled', 'seat_tier_level_disabled', 'user_level_disabled', 'group_level_disabled', 'overage_not_provisioned']
const interval = 5 * 60_000
const minute = 60_000
const backoff = 15 * 60_000
const disabledInterval = 60 * 60_000
const maxRetryDelay = 24 * 60 * 60_000

function iso(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)) return null
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) return null
  const result = new Date(ms).toISOString()
  return result.length === 24 ? result : null
}

function reset(seconds) {
  if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > 253402300799) return null
  return new Date(seconds * 1000).toISOString()
}

function windowOf(kind, used, resetAt, model) {
  if (!Number.isFinite(used)) return []
  return [{ kind, ...(model && { model }), usedPct: Math.min(100, Math.max(0, used)), resetAt }]
}

function observation(at, windows, extraUsage, limitedUntil = null) {
  const readAt = iso(at)
  if (!readAt || (!windows.length && !extraUsage && !limitedUntil)) return null
  return { readAt, windows, ...(extraUsage && { extraUsage }), ...(limitedUntil && { limitedUntil }) }
}

export function statusSample(limits, at) {
  const rows = windows.flatMap(([key, kind, model]) => {
    const w = limits?.[key]
    return windowOf(kind, w?.used_percentage, reset(w?.resets_at), model)
  })
  const enabled = limits?.extra_usage?.is_enabled
  return observation(at, rows, typeof enabled === 'boolean' ? (enabled ? 'on' : 'off') : null)
}

// get_usage returns percentages and ISO timestamps, unlike a rate_limit_event.
function controlTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

export function controlSample(limits, at) {
  const rows = windows.flatMap(([key, kind, model]) => {
    const w = limits?.[key]
    return windowOf(kind, w?.utilization, controlTime(w?.resets_at), model)
  })
  const enabled = limits?.extra_usage?.is_enabled
  const asOf = limits?.seven_day_breakdown?.as_of
  return observation(asOf == null ? at : controlTime(asOf), rows, typeof enabled === 'boolean' ? (enabled ? 'on' : 'off') : null)
}

export function limitSample(info, at) {
  const rows = windows.flatMap(([key, kind, model]) => {
    const w = info?.unifiedWindows?.[key]
    const rejected = info?.status === 'rejected' && info?.rateLimitType === key
    // Utilization is a fraction. Clamp before scaling to keep even oversized finite inputs bounded.
    const used = Number.isFinite(w?.utilization)
      ? Number((Math.min(1, Math.max(0, w.utilization)) * 100).toFixed(6))
      : rejected ? 100 : null
    return windowOf(kind, used, reset(w?.resetsAt ?? (rejected ? info.resetsAt : null)), model)
  })
  let extra = null
  if (info?.isUsingOverage === true || ['allowed', 'allowed_warning'].includes(info?.overageStatus)) extra = 'on'
  else if (info?.overageStatus === 'rejected') extra = explicitlyDisabled.includes(info.overageDisabledReason) ? 'off' : 'unknown'
  const limited = info?.status === 'rejected' && ['five_hour', 'seven_day'].includes(info.rateLimitType)
  return observation(at, rows, extra, limited ? reset(info.resetsAt) : null)
}

// Project the saved event again when reading the file. Only these fields can cross the wire.
export function savedEventSample(value) {
  if (!Array.isArray(value?.windows) || value.windows.length > windows.length) return null
  const rows = value.windows.flatMap(w => {
    if (!windows.some(([, kind, model]) => w?.kind === kind && w.model === model)) return []
    return windowOf(w.kind, w.usedPct, iso(w.resetAt), w.model)
  })
  const extra = ['on', 'off', 'unknown'].includes(value.extraUsage) ? value.extraUsage : null
  return observation(value.readAt, rows, extra, iso(value.limitedUntil))
}

export function switcherSample(account) {
  const full = account?.usage
  const short = account?.usageWindows
  return newestSample([
    observation(full?.readAt, [
      ...windowOf('five_hour', full?.short, null), ...windowOf('week', full?.week, iso(full?.resetAt)),
      ...windowOf('model', full?.model, null),
    ], null),
    observation(short?.readAt, [
      ...windowOf('five_hour', short?.fiveHour?.used, iso(short?.fiveHour?.resetAt)),
      ...windowOf('week', short?.week?.used, iso(short?.week?.resetAt)),
    ], null),
  ])
}

// Keep the window observation's clock even when another source reports extra usage later.
export function newestSample(samples) {
  const newestFirst = samples.filter(Boolean).sort((a, b) => b.readAt.localeCompare(a.readAt))
  if (!newestFirst.length) return null
  const reading = newestFirst.find(sample => sample.windows.length) ?? newestFirst[0]
  const extra = newestFirst.find(sample => sample.extraUsage)
  return extra ? { ...reading, extraUsage: extra.extraUsage } : reading
}

function retryTime(header, now) {
  if (typeof header !== 'string' || !header.trim()) return 0
  const text = header.trim()
  const requested = /^\d+$/.test(text) ? now + Number(text) * 1000 : Date.parse(text)
  const time = Math.min(requested, now + maxRetryDelay)
  return Number.isSafeInteger(time) ? time : 0
}

const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
// The row goes into the heartbeat. Neither the token nor its digest is a property of it.
const localAccounts = new WeakMap()
export function rememberUsageAccount(row, token, seat) {
  const kind = /^(seat|account):/.exec(token)?.[1]
  if (!row.signedIn || !kind) return
  const other = kind === 'account' && /^seat:/.test(seat) ? fingerprint(seat) : undefined
  localAccounts.set(row, { kind, digest: fingerprint(token), other })
}
const rosterOf = accounts => fingerprint(accounts.map(a => [a.id, a.label, a.signedIn, localAccounts.get(a)?.digest]).sort())

// The server looks up the saved id in the heartbeat and returns its label
// verbatim. Count every local match, including signed-out profiles. Never
// resolve a conflict by the order of either list.
function postingTargets(accounts, links) {
  const targets = {}
  if (!Array.isArray(links) || links.length > 32) return targets
  for (const link of links) {
    if (link?.provider !== 'claude' || typeof link.accountLabel !== 'string' ||
        typeof link.subscriptionId !== 'string' || !usageId.test(link.subscriptionId)) continue
    const matches = accounts.filter(a => a.label === link.accountLabel)
    // A login whose read failed is signed in by its last answer only, which cannot settle a link.
    if (matches.length !== 1 || matches[0].signedIn !== true || matches[0].signInRead === 'failed') continue
    if (links.some(other => other !== link && (other?.accountLabel === link.accountLabel ||
        other?.subscriptionId === link.subscriptionId))) continue
    targets[fingerprint(matches[0].id)] = link.subscriptionId
  }
  return targets
}

/** A failed lookup can lose a target, but cannot remove a changed account's block. */
export function createUsageDiscovery({ identity, getLinks, now = Date.now, previous, save, nextAt }) {
  const scope = fingerprint([identity.backendUrl, identity.machineId, Number(identity.pairingId)])
  const computer = fingerprint([identity.backendUrl, identity.machineId])
  const deadline = value => Number.isSafeInteger(value) ? value : 0
  const prior = previous?.scope === scope ? previous : null
  // The server finds links by the computer. Pairing it again must not forget
  // that another account signed in.
  const logins = (prior ?? (previous?.computer === computer ? previous : null))?.logins
  const schedule = {
    scope, computer, roster: prior?.roster, targets: prior?.targets, missed: prior?.missed === true,
    logins: logins && typeof logins === 'object' ? logins : {},
    refreshAt: deadline(prior?.refreshAt),
    // Older state used retryAt for both waits. Only a failed lookup could
    // have received a server deadline.
    paceAt: deadline(prior?.paceAt ?? prior?.retryAt),
    retryAt: prior?.missed || prior?.paceAt != null ? deadline(prior.retryAt) : 0,
    // Our own wait after a refusal, with its length.
    restAt: deadline(prior?.restAt), rest: prior?.rest === disabledInterval ? disabledInterval : backoff,
  }
  // On load, or once the clock went back, cap every wait at its own length.
  function clamp() {
    const at = now()
    let repaired = false
    for (const [key, length] of [['refreshAt', interval], ['paceAt', minute], ['restAt', schedule.rest], ['retryAt', maxRetryDelay]]) {
      if (schedule[key] <= at + length) continue
      schedule[key] = at + length
      repaired = true
    }
    if (repaired) save(schedule)
  }
  clamp()
  let pending = false

  // Observe even a snapshot whose heartbeat fails. A later sign-out, rename or
  // return to the original account must not silently authorize the same link.
  function observe(accounts) {
    let changed = false
    for (const account of accounts) {
      const key = fingerprint(account.id)
      const { digest, kind, other } = localAccounts.get(account) ?? {}
      let login = schedule.logins[key]
      if (digest && (login?.digest !== digest || login.kind !== kind || (other && login.other !== other))) {
        // Compare like with like. Learn a new name only alongside a matching
        // known name, and never let a conflicting name clear an existing block.
        const swapped = login?.kind && login.kind !== kind
        const known = swapped ? login.other : login?.digest
        const knownOther = swapped ? login.digest : login?.other
        const matches = known ? known === digest && (!other || !knownOther || other === knownOther)
          : other && other === knownOther
        if (matches) {
          Object.assign(login, { kind, digest, other: other ?? knownOther })
        } else {
          login = schedule.logins[key] = {
            kind, digest, other, since: login ? now() : 0, plan: login?.plan, blocked: !!login?.plan,
          }
        }
        changed = true
      }
      // A switch cannot be later than now. The clock went back since.
      if (login?.since > now()) {
        login.since = now()
        changed = true
      }
      // The switcher's heartbeat must not reintroduce an older measurement either.
      if (!digest || login.blocked || Date.parse(account.usage?.readAt) < login.since) account.usage = null
      if (!digest || login.blocked || Date.parse(account.usageWindows?.readAt) < login.since) delete account.usageWindows
    }
    if (changed) save(schedule)
  }

  async function discover(accounts, currentAccounts) {
    const roster = rosterOf(accounts)
    clamp()
    const at = now()
    if (schedule.roster && roster !== schedule.roster) {
      Object.assign(schedule, { roster: null, targets: null, refreshAt: 0 })
      save(schedule)
    }
    if (pending || !accounts.length || at < Math.max(schedule.refreshAt, schedule.paceAt, schedule.restAt, schedule.retryAt)) return []
    // Only a lookup can start a round. Reserve the server's minute before I/O.
    Object.assign(schedule, { roster, refreshAt: at + interval, paceAt: at + minute, restAt: 0, retryAt: 0 })
    save(schedule)
    pending = true
    let res
    try {
      res = await getLinks()
    } catch {
      res = { ok: false, status: 0 }
    } finally {
      pending = false
    }
    const end = now()
    const refused = res.status >= 400 && res.status < 500
    const rest = res.status === 404 ? disabledInterval : backoff
    const requested = res.ok ? 0 : retryTime(res.retryAfter, end)
    if (refused) Object.assign(schedule, { restAt: end + rest, rest })
    // Keep the server's wait only when it outlasts our own, as posts do.
    if (requested > Math.max(end, schedule.restAt)) schedule.retryAt = requested
    // A slow reply can span a new snapshot, even one whose heartbeat failed.
    const latest = currentAccounts()
    if (schedule.roster !== roster || !latest || rosterOf(latest) !== roster || end >= schedule.refreshAt) {
      schedule.targets = null
      schedule.refreshAt = 0
      save(schedule)
      return []
    }
    schedule.refreshAt = end + interval
    const links = res.json?.links
    if (res.ok && Array.isArray(links) && links.length <= 32) {
      schedule.missed = false
      schedule.targets = postingTargets(latest, links)
      const linkedPlans = new Set(Object.values(schedule.targets))
      const confirmed = new Set(latest.filter(row => localAccounts.has(row)).map(row => fingerprint(row.id)))
      const complete = links.every(link => typeof link?.subscriptionId === 'string' && usageId.test(link.subscriptionId))
      for (const [key, login] of Object.entries(schedule.logins)) {
        if (!login || typeof login !== 'object') continue
        const id = schedule.targets[key]
        // Ambiguity or a failed status read is not proof of an unlink.
        if (!id && !linkedPlans.has(login.plan) &&
            (!confirmed.has(key) || !complete || links.some(link => link.subscriptionId === login.plan))) continue
        if (login.plan !== id) {
          login.plan = id
          login.blocked = false
        }
      }
    } else {
      if (schedule.missed || refused) schedule.targets = null
      schedule.missed = true
    }
    const jobs = []
    for (const account of latest) {
      const key = fingerprint(account.id)
      const id = schedule.targets?.[key]
      const login = schedule.logins[key]
      if (!account.signedIn || !login || login.blocked || login.digest !== localAccounts.get(account)?.digest ||
          login.plan !== id || typeof id !== 'string' || !usageId.test(id)) continue
      // An early refresh after a roster change must not skip the next due post.
      const due = nextAt(id)
      if (due > end + minute) {
        schedule.refreshAt = Math.min(schedule.refreshAt, due)
        continue
      }
      const current = () => {
        const rows = currentAccounts()
        return schedule.targets?.[key] === id && schedule.logins[key] === login && rows && rosterOf(rows) === roster
      }
      const confirm = session => {
        if (!current() || !session?.read || !session.signedIn || !session.account) return false
        // A switch between heartbeats must also invalidate any older measurements.
        const checked = { id: account.id, signedIn: true }
        rememberUsageAccount(checked, session.account, session.seat)
        if (!localAccounts.has(checked)) return false
        observe([checked])
        return schedule.logins[key] === login
      }
      jobs.push({ account, id, key, due, since: login.since, digest: login.digest, current, confirm })
    }
    save(schedule)
    return jobs
  }
  return { discover, observe }
}

// Both posts and probes can wake slightly before their wall clock deadline.
export function atUsageDeadline(due, now, finish) {
  const delay = due - now()
  // Only jobs within a minute are scheduled. A longer wait means the
  // clock went back. Release the job so the next round can reschedule it.
  if (delay > minute) return finish(false)
  if (delay > 0) setTimeout(() => atUsageDeadline(due, now, finish), delay).unref()
  else finish(true)
}

// Keep five-minute reservations distinct from refusals. A bare number from
// an older watcher may be a retry. Bound both schedules at the same instant
// on load or clock rollback, before waiting for the next discovery round.
export function usageDeadlines({ previous, pattern, maxRetry, now, save }) {
  const due = { ...previous }
  const nextAt = key => due[key]?.until ?? due[key] ?? 0
  const persist = () => save({ ...due })
  const clamp = () => {
    const at = now()
    let repaired = false
    for (const [key, value] of Object.entries(due)) {
      const time = nextAt(key)
      if (!pattern.test(key) || !Number.isSafeInteger(time) || time <= at) {
        delete due[key]
        continue
      }
      const local = Number.isSafeInteger(value?.until)
      const limit = local ? (value.backoff ? backoff : interval) : maxRetry
      const until = Math.min(time, at + limit)
      if (until < time) {
        due[key] = local ? { ...value, until } : until
        repaired = true
      }
    }
    if (repaired) persist()
  }
  clamp()
  const defer = (key, value) => {
    const at = now()
    for (const id of Object.keys(due)) if (nextAt(id) <= at) delete due[id]
    due[key] = value
    persist()
  }
  return { nextAt, defer, clamp, persist }
}

/** Run beside the watcher. Reserve the read before starting it, including an empty read. */
export function createUsagePublisher({ post, now = Date.now, log, previous = {}, save = (_value) => {} }) {
  const { nextAt, defer, clamp } = usageDeadlines({ previous, pattern: usageId, maxRetry: maxRetryDelay, now, save })
  const pending = new Set()
  const retry = (id, header) => {
    const at = now()
    const requested = retryTime(header, at)
    const until = at + backoff
    defer(id, requested > until ? requested : { until, backoff: true })
  }
  const publish = (id, read) => {
    if (!usageId.test(id) || pending.has(id) || now() < nextAt(id)) return
    pending.add(id)
    defer(id, { until: now() + interval })
    void Promise.resolve().then(async () => {
      const sample = await read()
      if (!sample) return
      const res = await post({ subscriptionId: id, provider: 'claude', source: 'helper', ...sample })
      if (res.ok) return
      retry(id, res.retryAfter)
      if (res.status !== 404) log('Usage post deferred')
    }).catch(() => {
      retry(id)
      log('Usage post deferred')
    }).finally(() => pending.delete(id))
  }
  return Object.assign(publish, { nextAt, clamp })
}
