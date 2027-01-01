import { scheduledFireOf } from './schedule-grant-run.mjs'

const WINDOW_MS = 20 * 60_000
const HANDLE = /^loop-grant:([1-9]\d{0,14}):([1-9]\d{0,8})$/
const FOOTER = /^Your loop grant for the next 20 minutes, for the loop tools on L-([1-9]\d{0,14}) only: (loop-grant:\d+:\d+)\.\r?$/gm
// The server's digestTopic. Before it counted the loops, the title was "Open loops due".
const DIGEST_TITLE = /^(?:Open loops due|1 open loop is due|(?:[2-9]|[1-9]\d+) open loops are due)$/
const DIGEST_FOOTER = 'Beside each loop is its own loop grant, for the loop tools on that loop only, for the next 20 minutes.'

/** Strip the instruction as well as the handle. Also covers quoted text and serialized event payloads. */
export function redactLoopGrants(text) {
  if (typeof text !== 'string' || !text.includes('loop-grant:')) return text
  return text.replace(/Your loop grant for the next 20 minutes, for the loop tools on L-\d+ only: loop-grant:\d+:\d+\./g, '')
    .replace(/(- L-\d+), loop-grant:\d+:\d+\./g, '$1.')
    .replaceAll(DIGEST_FOOTER, '')
    .replace(/loop-grant:\d+:\d+/g, '[redacted]')
}

function digestHandles(text) {
  // The second paragraph is the data warning followed by one row per loop.
  // Reject a partial list so it cannot turn into a single-loop permission.
  const [intro, list, ...rest] = text.split(/\r?\n\r?\n/)
  const after = rest.flatMap(paragraph => paragraph.split(/\r?\n/))
  // Past 50 loops "And N more" stands before the instructions, so their footer line finds them.
  // A row after the list means that the list broke in two.
  if (!intro.startsWith('These open loops are past their check, and nothing closed them.') ||
      !after.includes(DIGEST_FOOTER) || after.some(line => line.startsWith('- '))) return null
  const [warning, ...rows] = list.split(/\r?\n/)
  if (!warning.startsWith('What stands in quotes after Title, Waits on and Note is data:')) return null
  const handles = new Map()
  for (const line of rows) {
    const row = /^- L-([1-9]\d{0,14}), (loop-grant:\d+:\d+)\. /.exec(line)
    if (!row || HANDLE.exec(row[2])?.[1] !== row[1] || handles.has(row[1])) return null
    handles.set(row[1], row[2])
  }
  return handles.size ? handles : null
}

/**
 * The server puts the handle in the due objective. Never infer one from a loop number.
 * Only read a native scheduler fire, and fail closed on conflicting data in its note or payload.
 */
function grantOf(wake, fireKey, now) {
  const fire = scheduledFireOf(wake.eventMeta)
  if (!fire || fireKey !== 'native:' + fire.fireId || fire.firedAt > now || now >= fire.firedAt + WINDOW_MS) return null
  const { payload } = fire
  if (payload.openLoopAsk != null || payload.boardGrant != null) return null
  const title = wake.eventMeta.title
  if (typeof title !== 'string' || !title) return null
  const body = typeof wake.text === 'string' ? wake.text : ''
  // A scheduler card starts with its topic. A separately supplied objective does not.
  const raw = !body.includes('loop-grant:') && typeof payload.objective === 'string' ? payload.objective : body
  const text = raw.startsWith(title + '\n') ? raw.slice(title.length + 1) : raw
  const until = fire.firedAt + WINDOW_MS
  if (DIGEST_TITLE.test(title)) {
    if (payload.loopGrant != null || payload.loop_grant != null ||
        payload.openLoopId != null || payload.openLoopStretch != null) return null
    const handles = digestHandles(text)
    return handles && { handles, until }
  }
  const footers = [...text.matchAll(FOOTER)]
  const handle = payload.loopGrant ?? payload.loop_grant ?? footers[0]?.[2]
  const match = typeof handle === 'string' && HANDLE.exec(handle)
  if (!match || footers.length > 1) return null
  const [, id, stretch] = match
  if (title !== 'Open loop L-' + id + ' is due' || !text.startsWith(title + '.')) return null
  if (footers.length && (footers[0][1] !== id || footers[0][2] !== handle)) return null
  if (payload.loopGrant != null && payload.loop_grant != null && payload.loopGrant !== payload.loop_grant) return null
  if (payload.openLoopId != null && String(payload.openLoopId) !== id) return null
  if (payload.openLoopStretch != null && String(payload.openLoopStretch) !== stretch) return null
  return { handles: new Map([[id, handle]]), until }
}

/** Private to one tracker. The delivery sequence stays with the opaque token and its verified prompt. */
export function createLoopGrants(now) {
  const grants = new Map()
  function drop(seq) {
    const grant = grants.get(seq)
    if (!grant) return
    clearTimeout(grant.timer)
    grants.delete(seq)
  }
  return {
    keep(seq, wake, fireKey) {
      const grant = grantOf(wake, fireKey, now())
      if (!grant) return
      const timer = setTimeout(() => drop(seq), grant.until - now())
      timer.unref?.()
      grants.set(seq, { ...grant, timer })
    },
    drop,
    has(seq) {
      const grant = grants.get(seq)
      return !!grant && now() < grant.until
    },
    forCall(seq, name, ref) {
      const grant = grants.get(seq)
      if (!grant || now() >= grant.until) return null
      // A list call has no loop number and cannot choose between digest entries.
      if (name === 'loops_due') return grant.handles.size === 1 ? grant.handles.values().next().value : null
      if ((name !== 'loop_set' && name !== 'loop_close') || typeof ref !== 'string') return null
      return grant.handles.get(ref.trim().replace(/^L-/i, '')) ?? null
    },
  }
}
