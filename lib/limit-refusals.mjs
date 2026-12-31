/**
 * Whom Claude refused at a usage limit, and until when: one list for each agent, kept on the limit watch's record
 * (lib/watcher-limit.mjs, `refusals`). Every question the watch asks about a login ("is the one signed in now at its
 * limit?", "whose limit was that stop?") is answered from this list, and never from what is still in reach of the
 * transcript at that moment.
 *
 * A refusal is written down at the first look after it. ONE rule says how long it counts: until its own reset and
 * RESET_GRACE_MS after it, or until the same login has answered again. Where Claude gave no reset its end is a guess: as long as
 * such a limit may last, or until the reset that Claude gives with a later refusal of the same login. Nothing else ends it earlier:
 * no other refusal, no longer transcript, and none that cannot be read.
 *
 * Who it was, by one way names of this list's own, never an account's id, an email or a stamp of Claude Code's. The session's own
 * id is kept as it is: without it nobody could ask later whether that request ran on the person who signs in then.
 *   who      the person, inside one session: Claude Code marks each request with sha256("<session id>:<account id>");
 *   person   the same person in every session, once the account file named them while this list knew the refusal;
 *   login    the very login, with its organization, where the account file proved it (lib/watcher-limit.mjs refusalsNow).
 *
 * Plain JavaScript, node builtins only, no file and no clock of its own.
 */

import { createHash } from 'node:crypto'

import { RESET_GRACE_MS } from './limit-screen.mjs'
import { LIMIT_HOLD_AFTER_RESET_MS, limitResetsAtMs, limitUntilMs } from './watcher-checkup.mjs'

/**
 * @typedef {{ atMs: number, untilMs: number, resetsAtMs: number | null, sentAtMs: number | null, session: string | null,
 *   who: string | null, settled: boolean, person: string | null, login: string | null, leftAtMs: number | null, workedAtMs?: number, answered: boolean }} Refusal
 *   `sentAtMs`, `session`, `who`: of the request that was refused, null where there is none. `settled`: the session had been
 *   on that person for SETTLED_MS by then. `answered`: that login has answered since. `leftAtMs`: only of a proven `login`: since
 *   when another organization of that person was signed in, as the first look that saw it there dates it. `workedAtMs`: only there too:
 *   when that person was answered first since, where nobody can say that it was on that login.
 * @typedef {{ atMs: number, sentAtMs: number, session: string, who: string }} Answer `sentAtMs`: of the request it answers.
 */

const sha = (text) => createHash('sha256').update(text).digest('hex')
const name = (kind, of) => `${kind}:${sha(`limit-refusal:${of}`).slice(0, 32)}`
const NAME_RE = { who: /^who:[0-9a-f]{32}$/, person: /^person:[0-9a-f]{32}$/, login: /^on:[0-9a-f]{32}$/ }
const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null)
const iso = (ms) => new Date(ms).toISOString()
const isoMs = (value) => {
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN
  return Number.isFinite(ms) ? ms : null
}

/** This list's name of a login (lib/limit-wake-record.mjs loginTokenOf), or null. */
export const refusedLoginName = (login) => (typeof login === 'string' ? name('on', login) : null)
const personName = (id) => name('person', id)
/** The person a request carries, or null: none, or a stamp of a kind not known here. */
const whoOf = (stamp) => (typeof stamp === 'string' && /^[0-9a-f]{64}$/.test(stamp) ? name('who', stamp) : null)

/** A refusal comes right after its request (about a second on 2.1.35x, 2.2 s at most over 398 limits since
 *  2.1.325): one sent longer before the limit than this is not the request it refused. */
const REFUSED_REQUEST_MS = 10_000
/** The agent's daemon reads the login every 30 s: a request sent this long before a stop is from before any sign in it
 *  had not seen at the stop yet. */
const SETTLED_MS = 60_000

/**
 * Every refusal at a usage limit in a transcript, in its order, and who was answered last before each and after them, and when. `read` takes its lines, all
 * at once or one part after another, from the first one on; `found` says what was in them.
 * @returns {{ read: (lines: string) => void, found: () => { refusals: Refusal[], answers: Answer[] } }}
 */
export function refusalReader() {
  /** The last request, and since when the session has been on its person. */
  let last = null
  let since = null
  /** That request was refused: an answer after it is to another one, which this transcript does not show. */
  let refusedLast = false
  const refusals = []
  const answers = new Map()
  const readLine = (line) => {
    if (!line.includes('"api-request"') && !line.includes('"assistant"')) return
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      return
    }
    const atMs = isoMs(entry?.timestamp)
    if (entry?.type === 'api-request') {
      const request = { atMs, session: text(entry.sessionId), who: whoOf(entry.account) }
      if (!(since && request.who !== null && request.who === last.who && request.session === last.session)) since = { atMs }
      last = request
      refusedLast = false
    } else if (entry?.type !== 'assistant' || atMs === null) {
      return
    } else if (entry.error === 'rate_limit') {
      const beforeMs = last?.atMs == null ? -1 : atMs - last.atMs
      const request = beforeMs >= 0 && beforeMs <= REFUSED_REQUEST_MS && last.session !== null ? last : null
      refusedLast = true
      refusals.push({
        atMs, untilMs: limitUntilMs(entry, atMs), resetsAtMs: limitResetsAtMs(entry), sentAtMs: request?.atMs ?? null, session: request?.session ?? null, who: request?.who ?? null,
        settled: request?.who != null && since.atMs !== null && since.atMs <= atMs - SETTLED_MS, person: null, login: null, leftAtMs: null, answered: false,
      })
    } else if (entry.isApiErrorMessage !== true && entry.isSidechain !== true && entry.message?.model !== '<synthetic>' && last?.who && last.session) {
      // The last one before each refusal: a later answer says nothing of whether the reset that came between was a new limit's.
      const key = `${last.session}:${last.who}:${refusals.length}`
      if (!(answers.get(key)?.atMs > atMs)) answers.set(key, { atMs, sentAtMs: refusedLast ? atMs : (last.atMs ?? atMs), session: last.session, who: last.who })
    }
  }
  return {
    read: (lines) => lines.split('\n').forEach(readLine),
    found: () => ({ refusals, answers: [...answers.values()] }),
  }
}
/** The same for a transcript that is here as a whole. @param {string | null} transcript @returns {{ refusals: Refusal[], answers: Answer[] }} */
export function refusalsIn(transcript) {
  const reader = refusalReader()
  reader.read(String(transcript ?? ''))
  return reader.found()
}

/** Did this refused request, or answered one, run on the person with this account id? */
export const ranOn = (one, id) => Boolean(one?.who) && one.who === whoOf(sha(`${one.session}:${id}`))
/** The refusal at this moment, or null. @param {Refusal[]} refusals @returns {Refusal | null} */
export const refusalAt = (refusals, atMs) => refusals.findLast((one) => one.atMs === atMs) ?? null
/** Does this refusal still count at `now`? The one rule (above). */
export const stands = (one, now) => !one.answered && now - one.untilMs < RESET_GRACE_MS
/** Were these two refusals the same person's? Null: nobody can say. */
export function samePerson(a, b) {
  if (!a?.who || !b?.who) return null
  if (a.session === b.session) return a.who === b.who
  return a.person && b.person ? a.person === b.person : null
}
/** Were they one login's? Two refusals of one person are, unless both are proven, and for two of them. */
const oneLogin = (a, b) => samePerson(a, b) === true && !(a.login && b.login && a.login !== b.login)
/** The first later refusal of this one's login that has a reset, where this one came with none and the guess for it still stood. Null: this
 *  one has its own, or Claude gave none yet, or that login has answered since: then the limit of this one is over, and a reset that
 *  comes later is that of another. It ends this one at the latest (joined). `isSure`: which of them count. */
const laterReset = (one, refusals, isSure = (_later) => true) =>
  one.resetsAtMs !== null || one.answered ? null : (refusals.find((later) => later.atMs > one.atMs && later.atMs - one.untilMs < RESET_GRACE_MS && later.resetsAtMs !== null && oneLogin(one, later) && isSure(later)) ?? null)
/** The refusal that gave the very reset of this one, so that what was made for this one goes by it (resetsSince). Once another organization of
 *  that person was signed in (`leftAtMs`), or answered them for all anybody can say (`workedAtMs`), a refusal that names no more than
 *  the person may be of that one: only a proven one counts from then on. And not even that one where they were answered, and no other
 *  organization of theirs may have been signed in by then: the answer was this login's, so its limit is over. */
const resetGiven = (one, refusals) => laterReset(one, refusals, (later) => {
  const [left, answered] = [one.leftAtMs, one.workedAtMs].map((atMs) => (typeof atMs === 'number' && later.atMs >= atMs ? atMs : null))
  return later.login !== null ? answered === null || (left !== null && left <= answered) : left === null && answered === null
})
/** The last of these ends. `guessOf`: the time of the refusal it is the guess for, or null where Claude gave that reset. Of two ends at
 *  one time the one it did give. */
export const lastEnd = (ends) => ends.reduce((last, end) => (end.untilMs > last.untilMs || (end.untilMs === last.untilMs && end.guessOf === null) ? end : last))
/** Until when the login of this refusal is refused, by all on the list that count: for an hour, while its week is used up too. */
export const refusedThrough = (one, refusals) => endOf(one, refusals).untilMs
/** The same, with whether that is a guess (lastEnd). */
export const endOf = (one, refusals) =>
  lastEnd([one, ...refusals.filter((other) => !other.answered && oneLogin(one, other))].map((other) => ({ untilMs: other.untilMs, guessOf: other.resetsAtMs === null && resetGiven(other, refusals) === null ? other.atMs : null })))

/** The list as the record holds it. What is damaged there says nothing: a refusal with no time is none, a name of a kind not
 *  known here is no name. @returns {Refusal[]} */
export function refusalsOf(record) {
  const found = []
  for (const one of Array.isArray(record?.refusals) ? record.refusals : []) {
    const [atMs, untilMs] = [isoMs(one?.at), isoMs(one?.until)]
    if (atMs === null || untilMs === null) continue
    const named = (kind) => (typeof one[kind] === 'string' && NAME_RE[kind].test(one[kind]) ? one[kind] : null)
    const who = text(one.session) !== null ? named('who') : null
    found.push({
      atMs, untilMs, resetsAtMs: isoMs(one.resets), sentAtMs: isoMs(one.sent), session: text(one.session), who,
      settled: who !== null && one.settled === true, person: named('person'), login: named('login'), leftAtMs: named('login') !== null ? isoMs(one.left) : null, answered: one.answered === true,
      ...(named('login') !== null && isoMs(one.answered) !== null ? { workedAtMs: isoMs(one.answered) } : {}),
    })
  }
  return found.sort((a, b) => a.atMs - b.atMs)
}

/** The same list for the record. @param {Refusal[]} refusals */
export const refusalsForRecord = (refusals) =>
  refusals.map((one) => ({
    at: iso(one.atMs),
    until: iso(one.untilMs),
    ...(one.resetsAtMs !== null ? { resets: iso(one.resetsAtMs) } : {}),
    ...(one.sentAtMs !== null ? { sent: iso(one.sentAtMs) } : {}),
    ...(one.session !== null ? { session: one.session } : {}),
    ...(one.who !== null ? { who: one.who } : {}),
    ...(one.settled ? { settled: true } : {}),
    ...(one.person !== null ? { person: one.person } : {}),
    ...(one.login !== null ? { login: one.login } : {}),
    ...(one.leftAtMs !== null ? { left: iso(one.leftAtMs) } : {}),
    // A time in place of `true`: that person was answered then, and nobody can say that it was on this login.
    ...(one.answered ? { answered: true } : typeof one.workedAtMs === 'number' ? { answered: iso(one.workedAtMs) } : {}),
  }))

/**
 * What was written down by the guess for a refusal (`times`: when it was refused) goes by the reset instead that Claude gave since then
 * with a later one of that login (resetGiven). For each that has one: `givenMs`, that reset, and `throughMs`, until when the login is
 * refused by that, or by a longer one from before it (refusedThrough). In as mergeRefusals.
 * @returns {Map<number, { givenMs: number, throughMs: number }>}
 */
export function resetsSince(times, { kept, seen, login }) {
  const list = times.length > 0 ? joined({ kept, seen, login }) : []
  return new Map(times.flatMap((atMs) => {
    const one = refusalAt(list, atMs)
    const by = one === null ? null : resetGiven(one, list)
    if (by === null) return []
    const before = list.filter((other) => other.atMs < atMs && other.resetsAtMs !== null && !other.answered && oneLogin(one, other)).map((other) => other.untilMs)
    return [[atMs, { givenMs: by.untilMs, throughMs: Math.max(by.untilMs, ...before) }]]
  }))
}

/**
 * The list from now on: what was kept, and what the transcript shows (`seen`), as one.
 * `login`: the login signed in now, its account id, this list's name of it, and since when, by its file's date, or null. It gives a
 * refusal of that person their name for every session. An answer to a person ends their refusals. But a request names no
 * organization, so it ends a refusal of a proven login only while that very login is signed in, and was before the request.
 * Once another one of theirs was seen signed in (`leftAtMs`) it must have been signed in again since: a saved login that was
 * put back with the date its file had before says nothing of that.
 * What stays: a refusal that still counts, unless a later one of the same login counts for as long (one that Claude gave a reset
 * does not go for one whose end is a guess: that may be cut short by the next); the one the agent stands on now (`current`, its
 * time); and those at `stops` (times), which the record still asks about, until an hour after their end, or for as long as the
 * agent stands on a refusal that came before it. The end of the one the tries of a restart were made for is that of all its login
 * had then (`tried`, refusedThrough).
 * @param {{ tried?: { atMs: number, untilMs: number }[], kept: Refusal[], seen: { refusals: Refusal[], answers: Answer[] }, now: number, login: { id: string, name: string | null, sinceMs?: number | null } | null, current: number | null, stops: number[] }} input
 * @returns {Refusal[]}
 */
export function mergeRefusals({ kept, seen, now, login, current, stops, tried = [] }) {
  const list = joined({ kept, seen, login })
  const sameLogin = (a, b) => a.session === b.session && a.who === b.who && a.login === b.login
  return list.filter((one, i) => {
    if (one.atMs === current) return true
    const endMs = Math.max(one.untilMs, ...tried.filter(({ atMs }) => atMs === one.atMs).map(({ untilMs }) => untilMs))
    const over = now - endMs >= LIMIT_HOLD_AFTER_RESET_MS
    if (stops.includes(one.atMs) && (!over || (current !== null && current - endMs < RESET_GRACE_MS))) return true
    if (over) return false
    return stands(one, now) && one.who !== null && !list.some((other, j) => j > i && sameLogin(one, other) && stands(other, now) && other.untilMs >= one.untilMs && !(one.resetsAtMs !== null && other.resetsAtMs === null))
  })
}
/** Every refusal that was kept or is seen, in its order, with its person, whether it was answered, and its end as far as Claude gave it. */
function joined({ kept, seen, login }) {
  /** @type {Map<number, Refusal>} */
  const all = new Map()
  for (const one of seen.refusals) all.set(one.atMs, one)
  for (const one of kept) {
    // The transcript may begin between the refusal and its request by now.
    const again = all.get(one.atMs)
    all.set(one.atMs, again?.who && !one.who ? { ...again, person: one.person, login: one.login, leftAtMs: one.leftAtMs, answered: one.answered } : one)
  }
  const list = [...all.values()].sort((a, b) => a.atMs - b.atMs).map((one) => ({ ...one, person: one.person ?? (login && ranOn(one, login.id) ? personName(login.id) : null) }))
  for (const one of list) {
    if (one.login === null || login === null || login.name === null || one.person !== personName(login.id) || one.login === login.name) continue
    // Left at an answer means that nobody saw another one signed in (below). Now one is seen: left before that answer, for certain.
    if (one.leftAtMs !== null && one.leftAtMs === one.workedAtMs) one.leftAtMs--
    one.leftAtMs ??= Math.max(login.sinceMs ?? 0, one.atMs)
  }
  /** Is the login of this refusal the one signed in now, and was it when this answer was asked for? */
  const onIt = (one, sentAtMs) => {
    if (login === null || one.login !== login.name) return false
    if (typeof login.sinceMs !== 'number') return one.leftAtMs === null
    return login.sinceMs <= sentAtMs && (one.leftAtMs === null || one.leftAtMs === one.workedAtMs || login.sinceMs > one.leftAtMs)
  }
  for (const answer of seen.answers) {
    const isNow = login !== null && ranOn(answer, login.id)
    for (const one of list) {
      if (one.atMs > answer.atMs || !((one.session === answer.session && one.who === answer.who) || (isNow && one.person === personName(login.id)))) continue
      if (one.login === null || onIt(one, answer.sentAtMs)) one.answered = true
      else {
        // Was the login signed in now there already when that was asked? Else it may have been another organization of theirs, for a moment that
        // nobody saw: noted as left at that very answer.
        if (one.workedAtMs === undefined && !(typeof login?.sinceMs === 'number' && login.sinceMs <= answer.sentAtMs)) one.leftAtMs ??= answer.atMs
        one.workedAtMs ??= answer.atMs
      }
    }
  }
  // Claude gave no reset with it, but did with a later one of that login: that is the limit it is at. Where that one may be of the other
  // organization of that person too: a guess can be days too long, and a login that is refused until then still says so once more.
  for (const one of list) one.untilMs = Math.min(one.untilMs, laterReset(one, list)?.untilMs ?? one.untilMs)
  return list
}
