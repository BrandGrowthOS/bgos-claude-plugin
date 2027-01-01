/**
 * Do three findings of the goal checker say the same thing in other words?
 *
 * The checker is a model and writes its finding anew after every turn. In 264
 * pairs of neighbouring checks read from real sessions not two were equal, so
 * a stall stop that waits for the same sentence three times never came: a goal
 * that waited on its owner was checked 25 times in 44 minutes. This module is
 * the reading that stop needs (lib/goal-cap.ts decides with it).
 *
 * Three questions, in this order, each of the last three findings against the
 * other two:
 *
 *   1. Did a count move? "3 of 10 pages" and "5 of 10 pages" are progress
 *      whatever else the finding says. A number that only counts the waiting
 *      (checks, attempts, reminders) or tells the time is no count, and a time
 *      is one only where the words beside it say what was done with it: "25
 *      minutes are transcribed", not "25 minutes ago".
 *   2. Are they about the same thing? The words that carry the finding, with
 *      the checker's own phrases ("not satisfied", "the transcript shows") and
 *      small words left out, share at least two in all three, and those are at
 *      least a fifth of the shortest.
 *   3. Only when it is NOT known that the agent did nothing at all (`idle` false): is
 *      a small change in a sentence that otherwise stays put the news? "The
 *      login page fails" and "the checkout page fails" are one sentence with
 *      its news in one word. Findings written that close together count as the
 *      same only when no carrying word came, went or changed places. The word
 *      lists are English, so in another language the answer here is no.
 *
 * Words alone cannot do this. "Still stuck on the login test" and "tried five
 * more things, the login test still fails" read alike, and in a blind set of
 * progress told in new words each time every setting of question 2 took a third
 * or more of it for a stall. What the agent DID is in the transcript beside
 * the checks, so the lane counts that (lib/goal-status.ts) and lib/goal-cap.ts
 * asks this module only about checks the agent did nothing new between.
 *
 * Pure: words in, yes or no out.
 */

const words = (text: string): ReadonlySet<string> => new Set(text.trim().split(/\s+/))

/** Words that carry no finding. */
const SMALL = words(`a about after again all already also although am an and another any anything are as at be because
  been before being both but by can cannot could did do does doing done down due during each either else even ever every
  far few first for from further had has have having he hence her here hers him his how however i if in instead into is it its itself just
  last least less like many may me might more most much must my neither never next no none nor not nothing now of off on
  once one's only onto or other our out over own per please quite rather same she should since so some something soon still such than
  that the their them then there therefore these they this those though through thus to together too under until up upon
  us very via was we were what when where whether which while who whom whose why will with within without would yet you
  your isn wasn aren weren hasn haven hadn doesn didn don won couldn wouldn shouldn ll re ve`)

/** The checker's own way of speaking, and the words every wait is told in. */
const SPEECH = words(`according actual actually appear appears appeared ask asked asking asks assistant agent call called
  claim claimed claims condition conditions confirms consider considered count counts current currently define defined
  definition demonstrate demonstrated demonstrates describe described describes end ended ending ends evidence explicit
  explicitly far final finding findings fulfil fulfilled fulfills goal goals include included includes indicate indicated
  indicates indication insufficient item items latest mention mentioned mentions message messages met meet meets model
  note noted notes present proof prove proved proven proves read reads recent remain remained remaining remains report
  reported reporting reports require required requirement requirements requires requiring said satisfied satisfy say
  saying says see seen show showed showing shown shows so state stated states stating stop stopped stopping stops
  sufficient tell tells transcript transcripts turn turns unmet unsatisfied verification verified verify
  await awaited awaiting awaits block blocked blocker blocking blocks came come comes depend dependent depending depends
  gave get gets getting give given gives giving go goes going gone got held hold holding holds lack lacking lacks leave
  leaves left made make makes making miss misses missing need needed needing needs open outstanding pending put puts
  receive received receives take taken takes unresolved wait waited waiting waits`)

/** Different words for one thing a finding says, over and over. */
const SAME: ReadonlyMap<string, string> = new Map(
  Object.entries({
    approve: `accept acceptance accepted accepts agree agreed agreement agrees approval approvals approve approved
      approves approving authorisation authorise authorised authorization authorize authorized clearance confirm
      confirmation confirmed confirming consent decide decided decides decision greenlight okay ok permission permit sign
      signature signed signing signoff signs verdict yes`,
    reply: `answer answered answering answers feedback heard replied replies reply replying respond responded responding
      responds response responses silence silent unanswered`,
    fail: `break breaking breaks broke broken crash crashed crashes crashing error errors fail failed failing fails
      failure failures`,
    owner: 'human operator owner user',
  }).flatMap(([one, all]) => all.trim().split(/\s+/).map((word) => [word, one] as const)),
)

/** Behind a date or a time: "on 3/12 the owner", not "on 1/20 approvals" and not "at 14.05 GB". */
const NO_UNIT = `\\b(?!/\\d| ?%| (?:of|more)\\b| (?!(?:${[...SMALL].join('|')})\\b)[a-z])`

/** Written as two words, read as one. */
const PHRASES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bsign(?:s|ed|ing)?(?: (?:it|them|this|that))?[\s-]off\b/g, 'approve'],
  [/\bgo[\s-]ahead\b|\bgreen light\b|\bthumbs up\b/g, 'approve'],
  [/\btim(?:e|es|ed|ing)[\s-]?out\b/g, 'timeout'],
  // "25 min", "1 hr 5 mins", "2h20m".
  [/(?<=\d) ?(?:hrs?|h)(?![a-z])/g, 'hours'],
  [/(?<=\d) ?(?:mins?|m)(?![a-z])/g, 'minutes'],
  [/(?<=\d) ?secs?(?![a-z])/g, 'seconds'],
  // The time and the date say when, never how far.
  [/\b\d{4}-\d{2}-\d{2}(?:t[\d:.]+z?)?\b|\b\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?\s*(?:z|utc|am|pm)?\b/g, ' '],
  [/\b\d{1,2}(?:\.\d{2})?\s*(?:am|pm|utc)\b/g, ' '],
  [new RegExp(`(?<=\\b(?:as of|by|due|on|since|until) )\\d{1,2}/\\d{1,2}${NO_UNIT}`, 'g'), ' '],
  // "At 14.05 the owner", but "the loss is at 12.41".
  [new RegExp(`(?<=\\bas of |(?<!\\b(?:are|is|now|stands|still|was) )\\bat )(?:[01]\\d|2[0-3])\\.[0-5]\\d${NO_UNIT}`, 'g'), ' '],
  // "Attempt 1/3" counts the waiting.
  [/(?<=\b(?:attempt|poll|reminder|retry|try|turn) #?)\d+\/\d+\b|\b\d+\/\d+(?= (?:attempts|polls|reminders|retries|tries|turns)\b)/g, ' '],
  // "1/20" is "1 of 20". Three parts are a date or a path.
  [/(?<![\w./-])(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)(?![\w/-]|\.\d)/g, '$1 of $2'],
]

const NUMBERS: ReadonlyMap<string, number> = new Map(
  `zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen
  eighteen nineteen twenty`.split(/\s+/).map((word, n) => [word, n]),
)

/** What a number beside it counts is the waiting, not the work. */
const WAITING_UNITS = words(`attempt attempts check checks iteration iterations poll polls reminder reminders retries retry
  round rounds time times tries try`)
/** A time beside a number went by, unless the words next to it, small ones left out, say that it is work. A wait is told
 *  in too many ways to list, and one that is read as work never ends, so it is the work that has to be named: "25
 *  minutes are transcribed", "25 minutes of the film", "the recording has reached 25 minutes", "left to subtitle". */
const TIMES = words('day days hour hours minute minutes month months second seconds week weeks')
/** Work that a time measures, as it is told once it is done. */
const MADE = words(`animated annotated captioned covered covers cut dubbed edited encoded exported filmed mastered mixed narrated
  recorded rendered shot subtitled transcribed translated written`)
const DONE = words('complete completed done finished processed produced ready reviewed')
/** "are transcribed", "have been cut", "is now done": told of the work. "The edited video" only says which video. */
const IS_DONE = new RegExp(`\\b(?:are|been|is|was|were)(?: (?:all|already|now|[a-z]+ly))? (?:${[...MADE, ...DONE].join('|')})\\b`)
/** "The assistant has finished 25 minutes", but not "the poster was finished 25 minutes ago". */
const HAS_DONE = new RegExp(`\\b(?:had|has|have)(?: (?:already|now))? (?:${[...DONE].join('|')})$`)
/** The same, still to do: "left to transcribe". */
const TO_MAKE = new Set([...MADE].map(stem))
/** What is as long as the work on it is far. */
const MATERIAL = words(`animation audio audiobook course episode film footage interview lecture length movie podcast recording song
  soundtrack tape transcript transcription video voiceover week`)
const WENT_BY_BEFORE = words('after every for in since within')
const WENT_BY_BEHIND = words('ago away before behind earlier elapsed gone lapsed late later old overdue passed since spent went without')
const WENT_BY = words('elapsed gone lapsed over passed spent')
/** A new thing is told behind these. */
const NEXT_THING = words('after and because before but nobody not since so then until when while')
const BETWEEN = words(`a about already almost an and another any are around at be down even first had has have is its just last
  least left more nearly no now of only over reached remain remaining roughly so some stands than that the this to up was were whole`)
/** Unless they are checks that pass. */
const RESULT = /^(?:complete|completed|done|fail|failed|green|ok|pass|passed|passes|passing|red|succeed|succeeded)$/

const numberOf = (word: string | undefined): number | null =>
  word === undefined ? null : /^\d+(?:\.\d+)?$/.test(word) ? Number(word) : (NUMBERS.get(word) ?? null)

/** A word without its ending, enough to read "render", "renders" and "rendering" as one. */
function stem(word: string): string {
  if (word.length < 5 || /\d/.test(word)) return word
  // Other alphabets: their endings are not known here, and the front of a word says what it is about.
  if (/[^\u0000-\u024f]/.test(word)) return [...word].slice(0, 5).join('')
  let out = word
    .replace(/ations?$/, 'at')
    .replace(/itions?$/, 'it')
    .replace(/ies$/, 'y')
    .replace(/(?:ing|ed|es|s|e)$/, '')
  if (/([bdgklmnprt])\1$/.test(out)) out = out.slice(0, -1)
  return out.length >= 3 ? out : word
}

const carried = (word: string): string => SAME.get(word) ?? stem(word)

interface Finding {
  /** Every word, in order. */
  all: string[]
  /** The words that carry the finding, in the order they first came. */
  carrying: Set<string>
  /** Each number, under the word beside it, and "3 of 10" under its 10 as well. */
  counts: Map<string, Set<number>>
}

function readFinding(raw: string): Finding {
  let text = String(raw ?? '').toLowerCase().replace(/[\u2018\u2019]/g, "'")
  for (const [pattern, word] of PHRASES) text = text.replace(pattern, ` ${word} `)
  const all: string[] = []
  /** The words that a comma, a full stop, a dash or the like stands behind. */
  const ends = new Map<number, string>()
  for (const [, word, mark] of text.matchAll(/([\p{L}\p{M}\p{N}]+(?:[._/-][\p{L}\p{M}\p{N}]+)*)(?:\s*([,.;:!?()\u2013\u2014]|-(?=\s)))?/gu)) {
    if (mark) ends.set(all.length, mark)
    all.push(word!)
  }
  const carrying = new Set<string>()
  const counts = new Map<string, Set<number>>()
  /** Where the nearest word on one side is that a number can belong to, at most four away; -1 for none. */
  const beside = (at: number, step: 1 | -1): number => {
    for (let k = at + step, tries = 0; tries < 4 && k >= 0 && k < all.length; k += step, tries++) {
      if (numberOf(all[k]) === null && !SMALL.has(all[k]!)) return k
    }
    return -1
  }
  /** Where the next word is that is not a small one, in the same part of the sentence; -1 for none. */
  const past = (at: number, step: 1 | -1): number => {
    for (let k = at; ; ) {
      const mark = ends.get(step === 1 ? k : k - 1)
      // "Transcribed: 25 minutes" is one thing.
      if (mark !== undefined && (step === 1 || mark !== ':')) return -1
      k += step
      // "Have been transcribed" is told of the work, "has been 25 minutes with the owner" is not.
      if (!BETWEEN.has(all[k] ?? '') && !(step === 1 && all[k] === 'been')) return k
    }
  }
  /** Is the time from the number at `n` to its unit work. */
  const worked = (n: number, unit: number): boolean => {
    let [from, to] = [n, unit]
    // "2 hours and 5 minutes" is one time, and so is "an hour and 5 minutes".
    const next = (at: number, step: 1 | -1): number => at + (all[at + step] === 'and' ? 2 * step : step)
    while (TIMES.has(all[next(from, -1)] ?? '')) from = next(from, -1) - 1
    while (numberOf(all[next(to, 1)]) !== null && TIMES.has(all[next(to, 1) + 1] ?? '')) to = next(to, 1) + 1
    const [left, right] = [past(from, -1), past(to, 1)]
    const [before, behind] = [all[left] ?? '', all[right] ?? '']
    if (all[to + 1] === 'of') {
      // "of the two hour recording", "of the opening speech are transcribed", up to where the next thing is told.
      const of: string[] = []
      for (let k = to + 2; k < all.length && !NEXT_THING.has(all[k]!); k++) {
        of.push(all[k]!)
        if (ends.has(k)) break
      }
      if (of.some((word) => WENT_BY.has(word))) return false
      // How long it is comes first: "two hour", "120 minute", "two-hour". The week of "2 days of the week" is the thing itself.
      const long = (word: string, i: number): boolean =>
        numberOf(word) !== null || (TIMES.has(word) && numberOf(of[i - 1]) !== null) || TIMES.has(/-([a-z]+)$/.exec(word)?.[1] ?? '')
      const what = of.find((word, i) => !BETWEEN.has(word) && !long(word, i))
      return MATERIAL.has(what ?? '') || IS_DONE.test(of.join(' '))
    }
    if (WENT_BY_BEFORE.has(before) || WENT_BY_BEHIND.has(behind)) return false
    if (MADE.has(before)) return true
    if (all[right - 1] === 'to') return /^(?:left|remain)/.test(all[to + 1]!) && TO_MAKE.has(stem(behind))
    if (MADE.has(behind) || DONE.has(behind)) return true
    // "Finished up to 25 minutes", "has finished 25 minutes".
    if (DONE.has(before) && (all[from - 1] === 'to' || HAS_DONE.test(all.slice(Math.max(0, left - 2), left + 1).join(' ')))) return true
    // "The film has 25 minutes", not "for the film 25 minutes" and not "the wait for the film is 25 minutes".
    return left < from - 1 && MATERIAL.has(before) && all[past(left, -1)] !== 'for'
  }
  /** Does the number count the waiting. In "after 2 checks 5 pages" the checks have a number of their own. */
  const countsWaiting = (at: number, before: number, after: number): boolean => {
    if (all[at + 1] === 'of') return false
    if (TIMES.has(all[after] ?? '')) return !worked(at, after)
    if (all[at - 1] === 'of') return false
    const unit = WAITING_UNITS.has(all[after] ?? '') || (WAITING_UNITS.has(all[before] ?? '') && numberOf(all[before - 1]) === null)
    return unit && !all.slice(at + 1, at + 4).some((near) => RESULT.test(near))
  }
  const count = (what: string, n: number): void => {
    counts.set(what, (counts.get(what) ?? new Set()).add(n))
  }
  all.forEach((word, at) => {
    const n = numberOf(word)
    if (n === null) {
      if (!SMALL.has(word) && !SPEECH.has(word) && !TIMES.has(word)) carrying.add(carried(word))
      return
    }
    const [before, after] = [beside(at, -1), beside(at, 1)]
    if (countsWaiting(at, before, after)) return
    for (const [side, near] of [['before', before], ['after', after]] as const) {
      if (near >= 0) count(`${side} ${carried(all[near]!)}`, n)
    }
    if (all[at + 1] !== 'of') return
    const total = all.slice(at + 2, at + 4).map(numberOf).find((m) => m !== null)
    if (total !== undefined) count(`of ${total}`, n)
  })
  return { all, carrying, counts }
}

/** The same thing is counted in both, and each has a number of it the other has not: 3 of 10, then 4 of 10. */
function countMoved(a: Finding, b: Finding): boolean {
  for (const [what, before] of a.counts) {
    const now = b.counts.get(what)
    if (now !== undefined && [...before].some((n) => !now.has(n)) && [...now].some((n) => !before.has(n))) return true
  }
  return false
}

/** How much of two findings is the same words in the same order, 0 to 1. */
function wordForWord(a: readonly string[], b: readonly string[]): number {
  let row = new Array<number>(b.length + 1).fill(0)
  for (const word of a) {
    const next = [0]
    for (let j = 0; j < b.length; j++) next.push(word === b[j] ? row[j]! + 1 : Math.max(row[j + 1]!, next[j]!))
    row = next
  }
  return a.length + b.length === 0 ? 1 : (2 * row[b.length]!) / (a.length + b.length)
}

/** Written this close together, two findings are one sentence with a word changed. Halfway: findings written anew
 *  reach 0.36, and progress told in the sentence before it starts at 0.72. */
const ONE_SENTENCE = 0.54
/** The part of the shortest finding all three must share. */
const SHARED_PART = 0.2
/** The part of the words that must be in the lists above before small differences can be read. English findings have
 *  0.46 and more, those in five other languages 0.27 and less: there a "not yet" would pass for what a finding is about. */
const KNOWN_PART = 0.36
/** A finding is read up to here; a real one runs to 1200 characters. */
const FINDING_READ_MAX = 4000

/**
 * Do these findings say the same thing, though not in the same words. `idle`
 * is true when the agent is KNOWN to have done nothing at all between them.
 */
export function sameFindingReworded(findings: readonly string[], idle: boolean): boolean {
  const read = findings.map((text) => readFinding(String(text ?? '').slice(0, FINDING_READ_MAX)))
  const first = read[0]
  if (first === undefined || read.length < 2) return false
  if (read.some((a, i) => read.slice(i + 1).some((b) => countMoved(a, b)))) return false

  const shared = [...first.carrying].filter((word) => read.every((f) => f.carrying.has(word)))
  const shortest = Math.min(...read.map((f) => f.carrying.size))
  // Two words, or all a finding of one or two words has: "waiting on the owner".
  if (shared.length < Math.min(2, Math.max(1, shortest - 1))) return false
  if (shared.length / shortest < SHARED_PART) return false
  if (idle) return true

  const all = read.flatMap((f) => f.all)
  const known = all.filter((word) => SMALL.has(word) || SPEECH.has(word) || SAME.has(word))
  if (known.length / all.length < KNOWN_PART) return false
  const oneSentence = read.slice(1).every((f, i) => wordForWord(read[i]!.all, f.all) >= ONE_SENTENCE)
  if (!oneSentence) return true
  const order = [...first.carrying].join(' ')
  return read.every((f) => [...f.carrying].join(' ') === order)
}
