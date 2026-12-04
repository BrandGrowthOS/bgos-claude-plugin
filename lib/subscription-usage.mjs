// Only fields that the CLI or switcher measured can reach the usage POST.
export const usageId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const windows = [
  ['five_hour', 'five_hour'], ['seven_day', 'week'],
  ['seven_day_opus', 'model', 'opus'], ['seven_day_sonnet', 'model', 'sonnet'],
]
const explicitlyDisabled = ['org_level_disabled', 'seat_tier_level_disabled', 'user_level_disabled', 'group_level_disabled', 'overage_not_provisioned']
const interval = 5 * 60_000
const backoff = 15 * 60_000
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

/** Run beside the watcher. Reserve the read before starting it, including an empty read. */
export function createUsagePublisher({ post, now = Date.now, log, previous = {}, save = (_value) => {} }) {
  const loadedAt = now()
  const due = new Map()
  let capped = false
  for (const [id, time] of Object.entries(previous)) {
    if (!usageId.test(id) || !Number.isSafeInteger(time) || time <= loadedAt) continue
    const until = Math.min(time, loadedAt + maxRetryDelay)
    due.set(id, until)
    if (until < time) capped = true
  }
  // Write the repaired deadline once so another restart cannot extend it by a day.
  if (capped) save(Object.fromEntries(due))
  const pending = new Set()
  const defer = (id, until) => {
    for (const [key, time] of due) if (time <= now()) due.delete(key)
    due.set(id, until)
    save(Object.fromEntries(due))
  }
  return (id, read) => {
    if (!usageId.test(id) || pending.has(id) || now() < (due.get(id) ?? 0)) return
    pending.add(id)
    defer(id, now() + interval)
    void Promise.resolve().then(async () => {
      const sample = await read()
      if (!sample) return
      const res = await post({ subscriptionId: id, provider: 'claude', source: 'helper', ...sample })
      if (res.ok) return
      const at = now()
      defer(id, Math.max(at + backoff, retryTime(res.retryAfter, at)))
      if (res.status !== 404) log('Usage post deferred')
    }).catch(() => {
      defer(id, now() + backoff)
      log('Usage post deferred')
    }).finally(() => pending.delete(id))
  }
}
