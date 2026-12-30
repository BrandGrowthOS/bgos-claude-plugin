/**
 * Whom Claude refused, and until when (lib/limit-refusals.mjs): one list, one rule. What the watch makes of it is in
 * test/watcher-limit-switch-after.test.ts.
 *
 * Run: npx tsx --test test/limit-refusals.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

import { endOf, lastEnd, mergeRefusals, ranOn, refusalsForRecord, refusalsIn, refusalsOf, refusedLoginName, refusedThrough, resetsSince, samePerson, stands } from '../lib/limit-refusals.mjs'

const [MIN, HOUR] = [60_000, 3_600_000]
const AT = Date.parse('2026-12-23T12:00:00.000Z')
const RESET = AT + 48 * HOUR
const iso = (ms: number) => new Date(ms).toISOString()
const stamp = (id: string, session = 's1') => createHash('sha256').update(`${session}:${id}`).digest('hex')
const request = (ms: number, id: string | null, session = 's1') => JSON.stringify({ type: 'api-request', timestamp: iso(ms), sessionId: session, ...(id ? { account: stamp(id, session) } : {}) })
const refused = (ms: number, resetsAtMs: number | null = RESET, text = 'You have hit your limit') =>
  JSON.stringify({ type: 'assistant', timestamp: iso(ms), error: 'rate_limit', isApiErrorMessage: true, message: { model: '<synthetic>', content: [{ type: 'text', text }] }, ...(resetsAtMs !== null ? { quotaLimits: { resetsAt: resetsAtMs / 1000 } } : {}) })
const answer = (ms: number, over: object = {}) => JSON.stringify({ type: 'assistant', timestamp: iso(ms), message: { model: 'synthetic-model', content: [] }, ...over })
const seenIn = (...lines: string[]) => refusalsIn(lines.join('\n'))
const none = { refusals: [], answers: [] }
const merge = (o: Partial<Parameters<typeof mergeRefusals>[0]>) => mergeRefusals({ kept: [], seen: none, now: AT + MIN, login: null, current: null, stops: [], ...o })

test('a refusal names the person of the request right before it, and nobody where there is none, it is older than ten seconds, or it has no session', () => {
  const [one] = seenIn(request(AT - 1000, 'ann'), refused(AT)).refusals
  assert.deepEqual([one!.atMs, one!.untilMs, one!.resetsAtMs, one!.sentAtMs, one!.session], [AT, RESET, RESET, AT - 1000, 's1'])
  assert.deepEqual([ranOn(one, 'ann'), ranOn(one, 'bob'), ranOn(null, 'ann')], [true, false, false])
  assert.match(one!.who!, /^who:[0-9a-f]{32}$/)
  for (const lines of [[refused(AT)], [request(AT - 11_000, 'ann'), refused(AT)], [request(AT - 1000, null), refused(AT)], [JSON.stringify({ ...JSON.parse(request(AT - 1000, 'ann')), sessionId: '' }), refused(AT)]]) assert.equal(seenIn(...lines).refusals[0]!.who, null)
})

test('settled: the session was on that person for a minute by then, and on nobody else in between', () => {
  const settled = (...lines: string[]) => seenIn(...lines, request(AT - 1000, 'ann'), refused(AT)).refusals[0]!.settled
  assert.deepEqual([settled(), settled(request(AT - 59_000, 'ann')), settled(request(AT - MIN, 'ann')), settled(request(AT - 5 * MIN, 'ann'), request(AT - 30_000, 'bob'))], [false, false, true, false])
})

test('until when it counts: its own reset and a minute; with none five hours, or seven days for a weekly or a monthly limit', () => {
  const lasts = (resetsAtMs: number | null, text?: string) => {
    const [one] = seenIn(refused(AT, resetsAtMs, text)).refusals
    return [one!.untilMs - AT, stands(one!, one!.untilMs + MIN - 1), stands(one!, one!.untilMs + MIN)]
  }
  assert.deepEqual(lasts(AT + 2 * HOUR, 'your weekly limit'), [2 * HOUR, true, false])
  assert.deepEqual(lasts(null, 'your session limit'), [5 * HOUR, true, false])
  assert.deepEqual(lasts(null, 'your weekly limit'), [168 * HOUR, true, false])
  assert.deepEqual(lasts(null, 'your monthly spend limit'), [168 * HOUR, true, false])
})

test('an answer ends the refusals of the login that got it: not a later one, not another person\'s, and no error, helper agent or synthetic line is an answer', () => {
  const kept = seenIn(request(AT - 1000, 'ann'), refused(AT), request(AT + 1000, 'bob'), refused(AT + 2000)).refusals
  const after = (...lines: string[]) => merge({ kept, seen: { ...seenIn(...lines), refusals: [] }, current: AT + 2000, stops: [AT] }).map((one) => one.answered)
  assert.deepEqual(after(request(AT + 3000, 'ann'), answer(AT + 4000)), [true, false])
  assert.deepEqual(after(request(AT + 1500, 'bob'), answer(AT + 1900)), [false, false])
  for (const over of [{ isSidechain: true }, { isApiErrorMessage: true }, { message: { model: '<synthetic>' } }]) assert.deepEqual(after(request(AT + 3000, 'ann'), answer(AT + 4000, over)), [false, false])
})

test('a person has one name in every session once they were signed in while the refusal was known; two organizations of theirs stay two logins', () => {
  const [first] = merge({ kept: [], seen: seenIn(request(AT - 1000, 'ann'), refused(AT)), login: { id: 'ann', name: 'on:x' }, current: AT })
  const other = (login: { id: string; name: string } | null) => merge({ seen: seenIn(request(AT + 1000, 'ann', 's2'), refused(AT + 2000)), login, current: AT + 2000 })[0]!
  assert.deepEqual([samePerson(first, other({ id: 'ann', name: 'on:x' })), samePerson(first, other(null)), samePerson(first, null)], [true, null, null])
  // Refused on one organization, answered on the other one, which is signed in now: the first is refused still.
  const [mine, theirs] = [refusedLoginName('login-1'), refusedLoginName('login-2')]
  const answered = (name: string | null) => merge({ kept: [{ ...first!, login: mine }], seen: { ...seenIn(request(AT + 1000, 'ann'), answer(AT + 2000)), refusals: [] }, login: { id: 'ann', name }, stops: [AT] })[0]!.answered
  assert.deepEqual([answered(theirs), answered(mine)], [false, true])
  // An answer in a new session is one of that login too: the refusal has that person's name for every session.
  const kept = merge({ seen: seenIn(request(AT - 1000, 'ann'), refused(AT)), login: { id: 'ann', name: mine } })
  const inNew = (id: string) => merge({ kept, seen: seenIn(request(AT + 1000, id, 's2'), answer(AT + 2000)), login: { id, name: id === 'ann' ? mine : theirs }, stops: [AT] })[0]!.answered
  assert.deepEqual([inNew('ann'), inNew('bob')], [true, false])
})

test('what stays: each login\'s refusal that lasts longest, the one the agent stands on, and those the record asks about until an hour after their end', () => {
  const seen = seenIn(request(AT - 1000, 'ann'), refused(AT), request(AT + 1000, 'ann'), refused(AT + 2000, AT + 2 * HOUR), request(AT + 3000, 'bob'), refused(AT + 4000), request(AT + 5000, 'bob'), refused(AT + 6000))
  const times = (o: object) => merge({ seen, ...o }).map((one) => (one.atMs - AT) / 1000)
  assert.deepEqual(times({}), [0, 2, 6], 'the shorter one came later: both, for it says nothing of the longer one. The longer one came later: only that')
  assert.deepEqual(times({ now: AT + 3 * HOUR }), [0, 6])
  assert.deepEqual(times({ stops: [AT + 4000] }), [0, 2, 4, 6])
  assert.deepEqual(times({ now: RESET + 59 * MIN, stops: [AT + 4000] }), [4])
  assert.deepEqual(times({ now: RESET + HOUR, stops: [AT + 4000] }), [])
  // The refusal a restart was tried for stays as long as its login was refused at that try: for longer than by itself.
  const tried = [{ atMs: AT + 1000, untilMs: 0 }, { atMs: AT + 2000, untilMs: RESET + 5 * HOUR }]
  assert.deepEqual(times({ now: RESET + 5 * HOUR, stops: [AT + 2000], tried }), [2])
  assert.deepEqual(times({ now: RESET + 5 * HOUR, stops: [AT + 2000] }), [])
  assert.deepEqual(times({ now: RESET + 6 * HOUR, stops: [AT + 2000], tried }), [])
  assert.deepEqual(times({ now: RESET + 24 * HOUR, current: AT + 6000 }), [6])
  // Refused every hour for a week: the list does not grow.
  const many = Array.from({ length: 168 }, (_, i) => [request(AT + i * 1000 * 20, 'ann'), refused(AT + i * 1000 * 20 + 1000)]).flat()
  assert.equal(merge({ seen: seenIn(...many), now: AT + HOUR }).length, 1)
})

test('the record gives back what was written, and nothing a damaged entry says', () => {
  const list = merge({ seen: seenIn(request(AT - 1000, 'ann'), refused(AT), refused(AT + 60_000, null)), login: { id: 'ann', name: 'on:x' }, current: AT + 60_000 })
  const written = JSON.parse(JSON.stringify(refusalsForRecord(list)))
  assert.deepEqual(refusalsOf({ refusals: written }), list)
  assert.deepEqual(Object.keys(written[1]), ['at', 'until'])
  for (const value of [undefined, null, 'x', {}, [null], ['x'], [{ at: iso(AT) }], [{ until: iso(AT) }]]) assert.deepEqual(refusalsOf({ refusals: value }), [])
  const [one] = refusalsOf({ refusals: [{ ...written[0], who: 'ann', person: 'who:' + '0'.repeat(32), login: 'on:1', settled: true, answered: 'yes' }] })
  assert.deepEqual([one!.who, one!.person, one!.login, one!.settled, one!.answered], [null, null, null, false, false])
  assert.equal(refusalsOf({ refusals: [{ ...written[0], session: undefined }] })[0]!.who, null, 'a person inside no session is nobody')
})

test('no em or en dashes in this test', async () => {
  const { readFileSync } = await import('node:fs')
  assert.doesNotMatch(readFileSync(new URL(import.meta.url), 'utf8'), new RegExp('[\\u2013\\u2014]'))
})

test('a reset is a time as the check up reads one: none, milliseconds or a number no clock can hold is a refusal without a reset', () => {
  for (const bad of [0, -5, RESET, 1e20]) {
    const line = JSON.stringify({ ...JSON.parse(refused(AT, null)), quotaLimits: { resetsAt: bad } })
    const [one] = seenIn(line).refusals
    assert.deepEqual([one!.resetsAtMs, one!.untilMs], [null, AT + 5 * HOUR], String(bad))
    assert.doesNotThrow(() => refusalsForRecord([one!]))
  }
})

test('an answer ends a refusal of a proven login only while that very login is signed in, and was before the request: a request names no organization', () => {
  const [x, y] = [{ id: 'ann', name: 'on:' + 'a'.repeat(32) }, { id: 'ann', name: 'on:' + 'b'.repeat(32) }]
  const proven = { ...seenIn(request(AT - 1000, 'ann'), refused(AT)).refusals[0]!, login: x.name }
  const seen = { ...seenIn(request(AT + 9 * MIN, 'ann'), answer(AT + 10 * MIN)), refusals: [] }
  const ask = (kept: any[], login: any) => merge({ kept, seen, login, now: AT + 20 * MIN, current: AT })
  const left = ask([proven], { ...y, sinceMs: AT + 5 * MIN })
  assert.deepEqual([left[0]!.answered, left[0]!.leftAtMs], [false, AT + 5 * MIN], 'the other organization is signed in')
  assert.equal(ask(left, null)[0]!.answered, false, 'nobody is')
  assert.equal(ask(left, { id: 'bob', name: 'on:' + 'c'.repeat(32), sinceMs: AT + 15 * MIN })[0]!.answered, false, 'a third login is')
  assert.equal(ask(left, { ...x, sinceMs: AT + 15 * MIN })[0]!.answered, false, 'back on it, after that answer')
  assert.equal(ask(left, { ...x, sinceMs: AT + 8 * MIN })[0]!.answered, true, 'back on it, before that request')
  // Nobody else was seen in between.
  assert.equal(ask([proven], { ...x, sinceMs: AT - 60 * MIN })[0]!.answered, true, 'signed in all along')
  assert.equal(ask([proven], { ...x, sinceMs: null })[0]!.answered, true, 'no date in the file')
  assert.equal(ask([proven], { ...x, sinceMs: AT + 15 * MIN })[0]!.answered, false, 'signed in after that answer: the Helper was off, and the other organization may have answered')
  for (const minutes of [5, 15]) assert.equal(ask([proven], { id: 'bob', name: 'on:' + 'c'.repeat(32), sinceMs: AT + minutes * MIN })[0]!.answered, false, 'somebody else is signed in by now')
  assert.deepEqual(refusalsOf({ refusals: refusalsForRecord(left) }), left)
  // Two answers since the last look, and the file of the other organization is dated between them or after both: its profile was
  // fetched again. Nobody can say that the first one was the refused login's.
  const both = { ...seenIn(request(AT + 2 * MIN, 'ann'), answer(AT + 3 * MIN), request(AT + 9 * MIN, 'ann'), answer(AT + 10 * MIN)), refusals: [] }
  assert.equal(merge({ kept: [proven], seen: both, login: { ...y, sinceMs: AT + 5 * MIN }, now: AT + 20 * MIN, current: AT })[0]!.answered, false)
  assert.equal(merge({ kept: [proven], seen: both, login: { ...y, sinceMs: AT + 15 * MIN }, now: AT + 20 * MIN, current: AT })[0]!.answered, false)
  // The account file cannot be read at this look.
  assert.equal(merge({ kept: [proven], seen: both, login: null, now: AT + 20 * MIN, current: AT })[0]!.answered, false)
  assert.equal(merge({ kept: [{ ...proven, login: null }], seen: both, login: null, now: AT + 20 * MIN, current: AT })[0]!.answered, true, 'not known which login it was')
  // Back on it, with no date in the file, or with the one it had before: a saved login that was put back.
  assert.equal(ask(left, { ...x, sinceMs: null })[0]!.answered, false)
  assert.equal(ask(left, { ...x, sinceMs: AT - 60 * MIN })[0]!.answered, false)
  assert.equal(ask(ask([proven], { ...y, sinceMs: AT - 90 * MIN }), { ...x, sinceMs: AT - 60 * MIN })[0]!.answered, false, 'both of them')
  // An answer with no request of its own: not dated by the one that was refused.
  const alone = { ...seenIn(request(AT - 1000, 'ann'), refused(AT), answer(AT + 10 * MIN)), refusals: [] }
  assert.equal(merge({ kept: left, seen: alone, login: null, now: AT + 20 * MIN, current: AT })[0]!.answered, false)
  for (const [minutes, answered] of [[8, true], [12, false]] as const) assert.equal(merge({ kept: left, seen: alone, login: { ...x, sinceMs: AT + minutes * MIN }, now: AT + 20 * MIN, current: AT })[0]!.answered, answered, `back on it after ${minutes} minutes`)
})

test('round 16: with no reset, a refusal lasts as long as its own words or its kind say, also where the words are one string', () => {
  const line = (content: unknown, type?: string) =>
    JSON.stringify({ type: 'assistant', timestamp: iso(AT), error: 'rate_limit', isApiErrorMessage: true, message: { model: '<synthetic>', content }, ...(type ? { apiErrorParams: { rate_limit_info: { rateLimitType: type } } } : {}) })
  const hours = (content: unknown, type?: string) => (seenIn(line(content, type)).refusals[0]!.untilMs - AT) / HOUR
  const parts = (text: string) => [{ type: 'text', text }]
  for (const content of ['You have hit your weekly limit', parts('You have hit your weekly limit'), 'You have hit your monthly limit']) assert.equal(hours(content), 168)
  for (const content of ['You have hit your session limit', parts('You have hit your limit'), undefined, null, 7, [null, 'weekly', { type: 'image' }]]) assert.equal(hours(content), 5)
  for (const type of ['seven_day', 'seven_day_opus', 'seven_day_sonnet', 'weekly', 'monthly']) assert.equal(hours('You have hit your limit', type), 168, type)
  for (const type of ['five_hour', 'overage', '']) assert.equal(hours('You have hit your limit', type), 5, type)
  assert.equal(hours('You have hit your weekly limit', 'five_hour'), 168, 'the longer of the two')
})

test('round 17: a refusal with no reset gives way to a later one of the same login that has a reset: from then on it lasts no longer than that one, on the record too', () => {
  const guess = (id: string | null, session = 's1') => [request(AT - 1000, id, session), refused(AT, null, 'You have hit your weekly limit')]
  const real = AT + 2 * HOUR
  const ends = (o: Partial<Parameters<typeof mergeRefusals>[0]>) => merge({ current: null, stops: [AT], ...o }).map((one) => (one.untilMs - AT) / HOUR)
  assert.deepEqual(ends({ seen: seenIn(...guess('ann')) }), [168], 'alone it lasts as long as such a limit may')
  assert.deepEqual(ends({ seen: seenIn(...guess('ann'), request(AT + MIN, 'ann'), refused(AT + MIN + 1000, real)), now: AT + 2 * MIN }), [2, 2])
  // Known from an earlier look, in another session, and read back from the record later.
  const kept = merge({ seen: seenIn(...guess('ann')), login: { id: 'ann', name: 'on:x' }, current: AT })
  const later = merge({ kept, seen: seenIn(request(AT + MIN, 'ann', 's2'), refused(AT + MIN + 1000, real)), login: { id: 'ann', name: 'on:x' }, now: AT + 2 * MIN, current: AT + MIN + 1000, stops: [AT] })
  assert.deepEqual(later.map((one) => one.untilMs), [real, real])
  assert.deepEqual(refusalsOf({ refusals: refusalsForRecord(later) }).map((one) => one.untilMs), [real, real])
  // It does not where the later one is another person's, or names nobody, has no reset either, or ends later than the guess.
  for (const [second, resetsAtMs, hours] of [['bob', real, 168], [null, real, 168], ['ann', null, 168], ['ann', AT + 200 * HOUR, 168]] as const) assert.equal(ends({ seen: seenIn(...guess('ann'), request(AT + MIN, second), refused(AT + MIN + 1000, resetsAtMs)), now: AT + 2 * MIN })[0], hours, String(second))
  // Two organizations of one person, both proven, are two logins.
  const [one] = kept
  const two = { ...seenIn(request(AT + MIN, 'ann'), refused(AT + MIN + 1000, real)).refusals[0]!, person: one!.person }
  const on = (login: string | null) => merge({ kept: [{ ...one!, login: 'on:1' }, { ...two, login }], now: AT + 2 * MIN, stops: [AT] })[0]!.untilMs
  assert.deepEqual([on('on:2'), on('on:1'), on(null)], [AT + 168 * HOUR, real, real])
  // Nor does an earlier one that has a reset end a later one with none, or the other way round.
  assert.deepEqual(ends({ seen: seenIn(request(AT - 1000, 'ann'), refused(AT, real), request(AT + MIN, 'ann'), refused(AT + MIN, null)), now: AT + 2 * MIN, stops: [AT, AT + MIN] }), [2, 5 + 1 / 60])
  assert.deepEqual(ends({ seen: seenIn(request(AT - 1000, 'ann'), refused(AT, AT + 9 * HOUR), request(AT + MIN, 'ann'), refused(AT + MIN + 1000, null)), now: AT + 2 * MIN })[0], 9)
  // So an end that Claude gave stays on the list when a later one with none may last longer, and what was proven for it with it.
  const monday = merge({ seen: seenIn(request(AT - 1000, 'ann'), refused(AT, AT + 90 * HOUR)), login: { id: 'ann', name: 'on:x' }, current: AT })
  const guessed = merge({ kept: monday, seen: seenIn(request(AT + MIN, 'ann'), refused(AT + MIN + 1000, null, 'You have hit your weekly limit')), login: { id: 'ann', name: 'on:x' }, now: AT + 2 * MIN, current: AT + MIN + 1000, stops: [] })
  assert.deepEqual(guessed.map((one) => [Math.round((one.untilMs - AT) / HOUR), one.person !== null]), [[90, true], [168, true]])
  const short = merge({ kept: guessed, seen: seenIn(request(AT + 3 * MIN, 'ann'), refused(AT + 3 * MIN + 1000, AT + HOUR)), login: { id: 'ann', name: 'on:x' }, now: AT + 4 * MIN, current: AT + 3 * MIN + 1000, stops: [] })
  assert.equal(Math.max(...short.map((one) => one.untilMs)), AT + 90 * HOUR)
})

test('round 16: until when a login is refused, by all of its refusals that count: not one of another person, of a login proven to be another one, or one that was answered', () => {
  const list = seenIn(request(AT - 1000, 'ann'), refused(AT), request(AT + 1000, 'ann'), refused(AT + 2000, AT + 2 * HOUR), request(AT + 3000, 'bob'), refused(AT + 4000, RESET + HOUR)).refusals
  const [week, short] = list
  assert.equal(refusedThrough(short!, list), RESET)
  assert.equal(refusedThrough(short!, [short!, list[2]!]), AT + 2 * HOUR, 'another person')
  assert.equal(refusedThrough(short!, [{ ...week!, answered: true }, short!]), AT + 2 * HOUR, 'answered')
  assert.equal(refusedThrough({ ...short!, login: 'on:1' }, [{ ...week!, login: 'on:2' }]), AT + 2 * HOUR, 'two organizations, both proven')
  assert.equal(refusedThrough({ ...short!, login: 'on:1' }, [week!]), RESET, 'nothing says which one')
})

test('round 18: a refusal that came with no reset has the one Claude gave with a later refusal of that login, while the guess for it stood: also where that is later than the guess', () => {
  const words = 'your session limit'
  const since = (...later: string[]) => resetsSince([AT], { kept: [], seen: seenIn(request(AT - 1000, 'ann'), refused(AT, null, words), ...later), login: null }).get(AT)
  const next = (ms: number, resetsAtMs: number | null, id = 'ann') => [request(ms - 1000, id), refused(ms, resetsAtMs, words)]
  assert.deepEqual(since(...next(AT + HOUR, AT + 2 * HOUR)), { givenMs: AT + 2 * HOUR, throughMs: AT + 2 * HOUR })
  assert.deepEqual(since(...next(AT + HOUR, RESET)), { givenMs: RESET, throughMs: RESET }, 'later than the five hours of the guess')
  assert.deepEqual(since(...next(AT + HOUR, AT + 2 * HOUR), ...next(AT + 90 * MIN, RESET)), { givenMs: AT + 2 * HOUR, throughMs: AT + 2 * HOUR }, 'the first one')
  assert.equal(since(...next(AT + HOUR, AT + 2 * HOUR, 'bob')), undefined, 'another person')
  assert.equal(since(...next(AT + HOUR, null)), undefined, 'no reset either')
  assert.equal(since(...next(AT + 6 * HOUR, RESET)), undefined, 'after the guess was over')
  const before = seenIn(request(AT - HOUR - 1000, 'ann'), refused(AT - HOUR, RESET), request(AT - 1000, 'ann'), refused(AT, null, words), ...next(AT + HOUR, AT + 2 * HOUR))
  assert.deepEqual(resetsSince([AT, AT - HOUR], { kept: [], seen: before, login: null }), new Map([[AT, { givenMs: AT + 2 * HOUR, throughMs: RESET }]]), 'its week was used up before that, and that refusal has a reset of its own')
  assert.deepEqual(resetsSince([], { kept: [], seen: before, login: null }), new Map())
})

test('round 19: a refusal that came with no reset, and its login answered since: that limit is over, so the reset Claude gives with a later refusal is not its own', () => {
  const words = 'your weekly limit'
  const first = [request(AT - 1000, 'ann'), refused(AT, null, words)]
  const later = [request(AT + 3 * HOUR - 1000, 'ann'), refused(AT + 3 * HOUR, RESET)]
  const given = (lines: string[], kept: ReturnType<typeof refusalsOf> = []) => resetsSince([AT], { kept, seen: seenIn(...lines), login: null }).get(AT)
  assert.deepEqual(given([...first, ...later]), { givenMs: RESET, throughMs: RESET }, 'it never answered')
  assert.equal(given([...first, request(AT + HOUR, 'ann'), answer(AT + HOUR + 1000), ...later]), undefined, 'it did')
  assert.deepEqual(given([...first, request(AT + HOUR, 'bob'), answer(AT + HOUR + 1000), ...later]), { givenMs: RESET, throughMs: RESET }, 'another person did')
  assert.equal(given(later, [{ ...seenIn(...first).refusals[0]!, answered: true }]), undefined, 'it did, by the record: the transcript does not show that any more')
  const { refusals } = seenIn(...first, ...later)
  const until = (answered: boolean) => merge({ kept: [{ ...refusals[0]!, answered }], seen: { refusals, answers: [] }, now: AT + 3 * HOUR + MIN, current: AT + 3 * HOUR, stops: [AT] }).map((one) => one.untilMs)
  assert.deepEqual([until(false), until(true)], [[RESET, RESET], [AT + 168 * HOUR, RESET]])
})

test('round 19: another organization of that person was signed in since: from then on only a refusal that is proven to be of the same login gives its reset to one that came with none', () => {
  const [one, later] = seenIn(request(AT - 1000, 'ann'), refused(AT, null, 'your weekly limit'), request(AT + 3 * HOUR - 1000, 'ann'), refused(AT + 3 * HOUR, RESET)).refusals
  const given = (leftAtMs: number | null, login: string | null) => resetsSince([AT], { kept: [{ ...one!, login: 'on:1', leftAtMs }, { ...later!, login }], seen: none, login: null }).has(AT)
  assert.deepEqual([given(null, null), given(null, 'on:1'), given(null, 'on:2')], [true, true, false])
  assert.deepEqual([given(AT + HOUR, null), given(AT + HOUR, 'on:1'), given(AT + HOUR, 'on:2')], [false, true, false])
  assert.deepEqual([given(AT + 4 * HOUR, null), given(AT + 4 * HOUR, 'on:2')], [true, false], 'signed in only after that refusal')
  assert.equal(given(AT + 3 * HOUR, null), false, 'signed in at that very moment')
  const [first] = merge({ kept: [{ ...one!, login: 'on:1', leftAtMs: AT + HOUR }, later!], seen: none, now: AT + 3 * HOUR + MIN, current: AT + 3 * HOUR, stops: [AT] })
  assert.deepEqual([first!.untilMs, endOf(first!, [first!, later!])], [RESET, { untilMs: RESET, guessOf: null }], 'it may be that login\'s all the same, so it waits no longer than until then')
})

test('round 19: that person was answered since, and nobody can say on which login: a later refusal gives its reset only where it is proven to be of the same one, also once the answer is out of the transcript', () => {
  const lines = [request(AT + HOUR, 'ann'), answer(AT + HOUR + 1000), request(AT + 3 * HOUR - 1000, 'ann'), refused(AT + 3 * HOUR, RESET)]
  const [first] = seenIn(request(AT - 1000, 'ann'), refused(AT, null, 'your weekly limit')).refusals
  const mine = refusedLoginName('login-1')
  const kept = [{ ...first!, login: mine }]
  const given = (list: ReturnType<typeof refusalsOf>, seen: ReturnType<typeof seenIn> = none) => resetsSince([AT], { kept: list, seen, login: null }).has(AT)
  assert.equal(given(kept, seenIn(...lines.slice(2))), true, 'nobody was answered')
  assert.equal(given(kept, seenIn(...lines)), false)
  assert.equal(given(kept, seenIn(...lines, request(AT + 4 * HOUR, 'ann'), answer(AT + 4 * HOUR + 1000))), false, 'and answered again after that refusal')
  const at = { now: AT + 3 * HOUR + MIN, current: AT + 3 * HOUR, stops: [AT] }
  const next = refusalsOf({ refusals: refusalsForRecord(merge({ kept, seen: seenIn(...lines), ...at })) })
  assert.deepEqual(next.map((one) => [one.answered, one.untilMs]), [[false, RESET], [false, RESET]], 'refused still, and no longer than until that reset')
  const sure = (leftAtMs: number | null) => given(next.map((one) => ({ ...one, login: mine, leftAtMs })))
  assert.deepEqual([given(next), sure(AT + HOUR), sure(null)], [false, true, false], 'also not where no other organization of theirs was signed in: then it was this login that was answered')
  assert.deepEqual(refusalsForRecord(next).map((one) => ('answered' in one ? one.answered : undefined)), [iso(AT + HOUR + 1000), undefined])
  assert.equal(given(next, seenIn(request(AT + 4 * HOUR, 'ann'), answer(AT + 4 * HOUR + 1000))), false, 'the first answer counts, and not the last one')
  assert.equal(given(kept, seenIn(...lines.slice(2), request(AT + 4 * HOUR, 'ann'), answer(AT + 4 * HOUR + 1000))), true, 'answered only after that refusal')
})

test('round 20: that person was answered since, and no other organization of theirs had been signed in by then: the answer was that login\'s, so its limit is over, and the reset of its next refusal is another limit\'s, however sure that one is', () => {
  const [one, later] = seenIn(request(AT - 1000, 'ann'), refused(AT, null, 'your weekly limit'), request(AT + 3 * HOUR - 1000, 'ann'), refused(AT + 3 * HOUR, RESET)).refusals
  const given = (leftAtMs: number | null, workedAtMs: number | undefined, login: string | null) =>
    resetsSince([AT], { kept: [{ ...one!, login: 'on:1', leftAtMs, ...(workedAtMs !== undefined ? { workedAtMs } : {}) }, { ...later!, login }], seen: none, login: null }).has(AT)
  const answeredAt = AT + 2 * HOUR
  assert.deepEqual([given(null, answeredAt, 'on:1'), given(null, answeredAt, null)], [false, false])
  assert.equal(given(answeredAt + 1, answeredAt, 'on:1'), false, 'the other one was signed in only after that answer')
  assert.deepEqual([given(answeredAt, answeredAt, 'on:1'), given(AT + HOUR, answeredAt, 'on:1')], [true, true], 'it may have been the other one that was answered: then the first one is at the same limit still')
  assert.equal(given(null, AT + 4 * HOUR, 'on:1'), true, 'answered only after that refusal')
  assert.equal(given(null, AT + 3 * HOUR, 'on:1'), false, 'answered at that very moment')
})

test('round 20: that person was answered twice while nobody could tell which login was signed in, and then it is seen to be the refused one, and to have been there all along: its next answer ends the limit', () => {
  const mine = { id: 'ann', name: refusedLoginName('login-1')! }
  const kept = merge({ seen: seenIn(request(AT - 1000, 'ann'), refused(AT)), login: mine, current: AT }).map((one) => ({ ...one, login: mine.name }))
  const unseen = [request(AT + HOUR, 'ann'), answer(AT + HOUR + 1000), request(AT + 2 * HOUR, 'ann'), answer(AT + 2 * HOUR + 1000)]
  const at = { now: AT + 5 * HOUR, stops: [AT] }
  const look = (list: any[], lines: string[], login: any = null) => refusalsOf({ refusals: refusalsForRecord(merge({ kept: list, seen: { ...seenIn(...lines), refusals: [] }, login, ...at })) })
  const after = look(look(kept, unseen.slice(0, 2)), unseen)
  assert.deepEqual([after[0]!.answered, after[0]!.workedAtMs, after[0]!.leftAtMs], [false, AT + HOUR + 1000, AT + HOUR + 1000], 'from the first of them on nothing is certain')
  const next = (sinceMs: number) => look(after, [...unseen, request(AT + 4 * HOUR, 'ann'), answer(AT + 4 * HOUR + 1000)], { ...mine, sinceMs })[0]!.answered
  assert.deepEqual([next(AT - HOUR), next(AT + 3 * HOUR), next(AT + 4 * HOUR + 1)], [true, true, false])
})

test('round 18: whose guess the end of a login\'s refusals is: of the last of them to end, where that came with no reset and Claude gave none since', () => {
  const of = (...lines: string[]) => {
    const { refusals } = seenIn(request(AT - 1000, 'ann'), ...lines)
    return endOf(refusals[0]!, refusals)
  }
  assert.deepEqual(of(refused(AT, RESET)), { untilMs: RESET, guessOf: null })
  assert.deepEqual(of(refused(AT, null, 'your session limit')), { untilMs: AT + 5 * HOUR, guessOf: AT })
  assert.deepEqual(of(refused(AT, null, 'your session limit'), request(AT + 1000, 'ann'), refused(AT + 2000, RESET)), { untilMs: RESET, guessOf: null })
  assert.deepEqual(of(refused(AT, AT + HOUR), request(AT + 1000, 'ann'), refused(AT + 2000, null, 'your weekly limit')), { untilMs: AT + 2000 + 168 * HOUR, guessOf: AT + 2000 })
  assert.deepEqual(of(refused(AT, null, 'your weekly limit'), request(AT + 1000, 'ann'), refused(AT + 2000, null, 'your session limit')), { untilMs: AT + 168 * HOUR, guessOf: AT }, 'the first one, for that is the longer')
  assert.deepEqual(of(refused(AT, null, 'your session limit'), request(AT + 1000, 'ann'), refused(AT + 2000, AT + 5 * HOUR)), { untilMs: AT + 5 * HOUR, guessOf: null }, 'both at one time')
  assert.deepEqual(lastEnd([{ untilMs: RESET, guessOf: AT }, { untilMs: RESET, guessOf: null }]), { untilMs: RESET, guessOf: null }, 'the one Claude gave, of two at one time')
})
