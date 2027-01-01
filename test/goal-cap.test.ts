/**
 * The two stops the daemon holds, as a pure decision.
 *
 * Claude Code has its own competing pause and retry loop, with its own words
 * ("Goal paused, goal checks kept finding it unmet this turn"), and it runs in
 * interactive sessions, which every BGOS agent is. The daemon's stop wins and
 * is the only one the owner sees: the runtime's pause is just another quiet
 * turn to this module, and when one of these two rules trips the shell clears
 * the native goal so the runtime's loop cannot resume behind the owner's back.
 *
 * Mutations these tests are proven against (task C1):
 *   - trip the cap above the budget instead of at it -> the cap test goes red
 *   - trip the stall at two in a row                 -> the streak test red
 *   - compare the raw reason text                    -> the wording test red
 *   - drop the closed guard                          -> the never stopped test red
 *
 * And the uncapped Keep working goal (KC, 2026-09-28: no turn cap by default):
 *   - gate the stall on the cap again                -> the uncapped stall test red
 *   - drop the keepWorking guard                     -> the typed goal test red
 *   - trip the cap on a missing cap                  -> the no turn_cap test red
 *
 * And the same finding in other words (30 Dec):
 *   - compare the sentence only                      -> the 25 findings test red
 *   - let a moved count pass, in digits or in words  -> the count tests red
 *   - let a changed word or a changed order pass     -> the real progress tests red
 *   - stop whatever the agent did in between         -> the worked test red
 *   - excuse a background job for ever               -> the ten checks test red
 */

import { strict as assert } from 'node:assert'
import { test } from 'node:test'

import {
  GOAL_JOB_CHECKS,
  GOAL_STALL_STREAK,
  decideGoalStop,
  goalQuietAfter,
  normalizeGoalReason,
  sameReasonStreak,
  type GoalCapInput,
  type GoalQuiet,
} from '../lib/goal-cap.ts'
import type { GoalDid } from '../lib/goal-status.ts'

const REASON = 'The file gate.txt has not been created yet.'

const armed = (over: Partial<GoalCapInput> = {}): GoalCapInput => ({
  armed: true,
  closed: false,
  checks: 0,
  turnCap: 20,
  keepWorking: true,
  reasons: [],
  ...over,
})

test('the cap trips at exactly the budget and never before it', () => {
  assert.equal(decideGoalStop(armed({ checks: 18 })), null)
  assert.equal(decideGoalStop(armed({ checks: 19 })), null, 'one check short is not the limit')

  const stopped = decideGoalStop(armed({ checks: 20 }))
  assert.equal(stopped?.kind, 'turn_cap')
  assert.equal(stopped?.text, 'Stopped at 20 turns, the limit you set')

  const over = decideGoalStop(armed({ checks: 41, turnCap: 40 }))
  assert.equal(over?.kind, 'turn_cap')
  assert.equal(over?.text, 'Stopped at 40 turns, the limit you set', 'the owner own number, not a constant')
})

test('three checks in a row that found the same thing stop the goal, and two do not', () => {
  assert.equal(GOAL_STALL_STREAK, 3)
  assert.equal(sameReasonStreak([]), 0)
  assert.equal(sameReasonStreak([REASON]), 1)
  assert.equal(sameReasonStreak([REASON, REASON]), 2)
  assert.equal(sameReasonStreak(['something else', REASON, REASON]), 2, 'the streak is the trailing run')

  assert.equal(decideGoalStop(armed({ checks: 2, reasons: [REASON, REASON] })), null, 'two in a row is not a stall')

  const stalled = decideGoalStop(armed({ checks: 3, reasons: [REASON, REASON, REASON] }))
  assert.equal(stalled?.kind, 'no_progress')
  assert.equal(stalled?.text, 'Stopped after 3 checks with no progress')

  const moved = decideGoalStop(
    armed({ checks: 4, reasons: [REASON, REASON, REASON, 'It now fails on the second line instead.'] }),
  )
  assert.equal(moved, null, 'a changed reason resets the streak, because that IS progress')
})

test('a reason is compared after trimming, collapsing whitespace and lowercasing', () => {
  assert.equal(normalizeGoalReason('  The File   Gate.txt\n was NOT found  '), 'the file gate.txt was not found')
  assert.equal(normalizeGoalReason(''), '')

  const sameThingSaidThreeWays = [
    REASON,
    `  ${REASON.toUpperCase()}  `,
    REASON.replace(/ /g, '\n  '),
  ]
  assert.equal(sameReasonStreak(sameThingSaidThreeWays), 3)

  const stalled = decideGoalStop(armed({ checks: 3, reasons: sameThingSaidThreeWays }))
  assert.equal(stalled?.kind, 'no_progress', 'the same finding reworded is still the same finding')
})

test('a goal that is closed, cleared or uncapped is never stopped by this daemon', () => {
  const full = { checks: 40, reasons: [REASON, REASON, REASON, REASON] }

  assert.equal(
    decideGoalStop(armed({ ...full, closed: true })),
    null,
    'a met or impossible verdict ended it, so there is nothing left to stop',
  )
  assert.equal(
    decideGoalStop(armed({ ...full, armed: false })),
    null,
    'a cleared goal stops counting',
  )
  // DECISION RECORD, moved on purpose (KC, 2026-09-28). This used to read
  // "uncapped is never stopped" with keepWorking implied: a goal with no cap
  // was a goal a person typed. Keep working now runs with no cap by default,
  // so "no cap" no longer means "nobody asked". The person's own goal is the
  // one with NEITHER, and it is still never stopped.
  assert.equal(
    decideGoalStop(armed({ ...full, turnCap: null, keepWorking: false })),
    null,
    'both stops are the owner Keep working instruction; a goal a person typed in their own terminal has no cap and this daemon never stops it',
  )
  for (const cap of [0, -3, 1.5, Number.NaN]) {
    assert.equal(
      decideGoalStop(armed({ ...full, turnCap: cap, keepWorking: false })),
      null,
      `a cap of ${cap} is not a limit`,
    )
  }
})

test('an uncapped Keep working goal still stops when three checks find the same thing', () => {
  const stalled = decideGoalStop(armed({ checks: 3, turnCap: null, reasons: [REASON, REASON, REASON] }))
  assert.equal(stalled?.kind, 'no_progress', 'the stall stop is the one protection left without a cap')
  assert.equal(stalled?.text, 'Stopped after 3 checks with no progress')

  assert.equal(
    decideGoalStop(armed({ checks: 2, turnCap: null, reasons: [REASON, REASON] })),
    null,
    'and two in a row is still not a stall',
  )
  for (const cap of [0, -3, 1.5, Number.NaN]) {
    assert.equal(
      decideGoalStop(armed({ checks: 3, turnCap: cap, reasons: [REASON, REASON, REASON] }))?.kind,
      'no_progress',
      `a cap of ${cap} is no cap, and the stall still runs`,
    )
  }
})

test('an uncapped Keep working goal is never stopped for its turns, however many', () => {
  const reasons = Array.from({ length: 500 }, (_, i) => `finding ${i}`)
  assert.equal(
    decideGoalStop(armed({ checks: 500, turnCap: null, reasons })),
    null,
    'no number was chosen, so there is no turn_cap stop; a goal that keeps moving keeps going',
  )
})

test('a person typed goal with a stall is left alone only when it has no cap', () => {
  const stalledReasons = [REASON, REASON, REASON]
  assert.equal(
    decideGoalStop(armed({ checks: 3, turnCap: null, keepWorking: false, reasons: stalledReasons })),
    null,
    'nobody asked this daemon to hold a goal a person typed',
  )
  // A cap is only ever set from the owner's Keep working, so a capped goal
  // keeps both rules exactly as before this change.
  assert.equal(
    decideGoalStop(armed({ checks: 3, turnCap: 20, keepWorking: false, reasons: stalledReasons }))?.kind,
    'no_progress',
  )
})

test('the cap is answered before the stall, because it is the number the owner chose', () => {
  const both = decideGoalStop(armed({ checks: 20, reasons: [REASON, REASON, REASON] }))
  assert.equal(both?.kind, 'turn_cap')
})

// ── One finding in other words ───────────────────────────────────────────────
//
// The checker is a model: it writes its finding anew every time. In 264 pairs
// of neighbouring checks read from real sessions not two were equal, so a stop
// that waits for the same sentence never came: 25 checks in 44 minutes, all of
// them "waiting on the owner". Every finding below is invented.

/** 25 checks, one finding: the price list waits for the owner's yes. */
const WAITING_25 = [
  'The price list is ready, but the owner has not approved it yet.',
  'Not satisfied: the new price list still needs the owner to approve it.',
  'No approval from the owner is shown, so the price list cannot go out.',
  'Still waiting for the owner to sign off on the price list.',
  'The assistant sent the price list to the owner and has no answer yet.',
  'The goal asks for a published price list, and it is held until the owner says yes.',
  'The owner has not replied about the price list, so nothing was published.',
  'The price list remains a draft because the owner has not confirmed it.',
  'Publishing is blocked on the owner, who has yet to approve the price list.',
  'The transcript shows a finished price list and no go ahead from the owner.',
  'The condition is not met. The owner must approve the price list first.',
  'The assistant says it is waiting on the owner before the price list is published.',
  'There is still no decision from the owner about the price list.',
  'The price list was not published, since approval by the owner is outstanding.',
  'Not yet: the owner has the price list and has not signed it off.',
  'Nothing changed. The price list needs a yes from the owner.',
  'The owner did not answer the question about the price list.',
  'The price list is complete but unpublished, pending the approval of the owner.',
  'The assistant asked the owner again whether the price list is fine, without a reply.',
  'Approval of the price list is missing, and only the owner can give it.',
  'The price list cannot be published until the owner agrees.',
  'The goal is open because the owner has not accepted the price list.',
  'The assistant holds the price list back until the owner confirms.',
  'The owner is still silent on the price list, so the condition fails.',
  'Without the approval of the owner the price list stays unpublished.',
]

/** One finding again, and nobody to wait for: the same thing keeps failing. */
const FAILING = [
  'The invoice export fails because the template file is missing.',
  'Not satisfied: exporting the invoice ends in an error about a missing template.',
  'The export of the invoice stopped again, the template could not be found.',
  'No invoice was exported. The error says that the template file does not exist.',
  'The assistant ran the invoice export and it broke on the missing template.',
]

/** The check at which a run of findings is stopped, 0 when it never is. */
const stoppedAt = (reasons: readonly string[], over: Partial<GoalCapInput> = {}): number => {
  for (let n = 1; n <= reasons.length; n++) {
    const stop = decideGoalStop(armed({ turnCap: null, checks: n, reasons: reasons.slice(0, n), ...over }))
    if (stop !== null) {
      assert.equal(stop.kind, 'no_progress')
      return n
    }
  }
  return 0
}

test('25 reworded findings that say the same thing stop at the third check, in any order', () => {
  assert.equal(WAITING_25.length, 25)
  assert.equal(new Set(WAITING_25.map(normalizeGoalReason)).size, 25, 'no two are the same sentence')
  assert.equal(stoppedAt(WAITING_25), 3)
  // Wherever in the run the count starts: no lucky first three.
  const starts = WAITING_25.map((_, k) => stoppedAt([...WAITING_25.slice(k), ...WAITING_25.slice(0, k)]))
  assert.deepEqual(starts, WAITING_25.map(() => 3))
  assert.equal(stoppedAt(FAILING), 3, 'the same thing failing again is a stall too')
})

test('a number that only counts the waiting is not progress', () => {
  assert.equal(stoppedAt([
    'After 14 checks the file from the printer has not arrived.',
    'After 15 checks the file from the printer has not arrived.',
    'After 16 checks the file from the printer has not arrived.',
  ]), 3)
  assert.equal(stoppedAt([
    'The owner was reminded 2 times and has not approved the poster. It is 14:05 now.',
    'The owner was reminded 3 times and has not approved the poster. It is 14:35 now.',
    'The owner was reminded 4 times and has not approved the poster. It is 15:05 now.',
  ]), 3)
})

/** A time that goes by, told in the ways it is told. */
const TIME_WENT_BY = `
The assistant has waited # and the owner has not approved the poster.
After # the owner has not approved the poster.
The owner has been silent about the poster for more than #.
The owner was asked about the poster # ago.
By now # have passed and the owner has not approved the poster.
Another # have gone by and the owner has not approved the poster.
The assistant let # go by and the owner has not approved the poster.
The poster is # without an answer from the owner.
It has been # since the owner was asked about the poster.
The question about the poster is # old and the owner has not answered it.
No approval of the poster came from the owner in the last #.
The render of the poster has been running #.
The owner has had # to answer about the poster.
There were # of silence from the owner about the poster.
The assistant shows # of inactivity and the owner has not approved the poster.
The assistant has waited a total of # and the owner has not approved the poster.
The question about the poster was sent to the owner # earlier and there is no approval.
The owner was asked # before this check and has not approved the poster.
The agent is # into the wait and the owner has not approved the poster.
The approval of the poster by the owner is # overdue.
The approval of the poster by the owner is # late.
The waiting time for the approval of the poster is now #.
The wait for the approval of the poster is up to #.
The assistant spent # on standby and the owner has not approved the poster.
The assistant slept # and the owner has not approved the poster.
The assistant paused # and the owner has not approved the poster.
The owner has # left to approve the poster.
After # finished pages of the poster still wait for the owner.
There are # left before the deadline and the owner has not approved the poster.
After # of polling the owner has not approved the poster.
The assistant shows # of monitoring and the owner has not approved the poster.
There were # of repeated checks and the owner has not approved the poster.
The assistant did # of nothing and the owner has not approved the poster.
There were # of silence from the owner about the poster, and no page was translated.
There were # of waiting for the recorded interview, and the owner has not approved the poster.
Already # of the two hours are gone and the owner has not approved the poster.
There were # of delay and the owner has not approved the poster.
The assistant had # of idle time and the owner has not approved the poster.
The owner will need # more to approve the poster.
The owner may need # for the poster and has not approved it.
The owner needs # to review the poster and has not approved it.
The assistant needs # to record the poster talk and the owner has not approved the poster.
The build of the poster has been red # and the owner has not approved it.
Another # have lapsed and the owner has not approved the poster.
The assistant lingered # and the owner has not approved the poster.
The next look at the poster is scheduled # from now, the owner has not approved it.
The office of the owner has been closed # and nobody approved the poster.
There are # left on the clock and the owner has not approved the poster.
The owner has # left to finish the review of the poster.
The new poster video is # old and the owner has not approved the poster.
The interview was # ago and the owner has not approved the poster.
The new poster video has been # with the owner and is not approved.
The poster has been marked ready # and the owner has not approved it.
Nobody looked at the film, # have passed and the owner has not approved the poster.
The wait for the recording is now # and the owner has not approved the poster.
It has been #, the film is not approved by the owner.
For the film # have passed and the owner has not approved it.
The owner has not looked at the video: # so far.
There were # of silence after the video was edited, and the owner has not approved the poster.
There were # of silence since the interview was recorded, and the owner has not approved the poster.
There were # of idle time. The edited video is still not approved by the owner.
The assistant did # of polling, the translated page is still not approved by the owner.
There were # of waiting on the recorded interview, and the owner has not approved the poster.
There were # of waiting until the video is cut by the owner.
After # of waiting the subtitled film is still not approved by the owner.
There were # of waiting: the report is written and the owner has not approved it.
Already # of the week are gone and the owner has not approved the poster.
Already # of the two hour lecture break are over and the owner has not approved the poster.
Already # of the 3 hour video call have passed and the owner has not approved the poster.
The poster was edited, # passed and the owner has not approved it.
The page is translated and # have gone by without approval from the owner.
The page is translated and # passed with no approval from the owner.
The video is recorded and # have been spent waiting for approval by the owner.
The poster is written, # and no word from the owner.
The wait for the owner is now #. Recorded talks are not approved.
The video was edited # before this check and the owner has not approved it.
There were # of waiting \u2014 the report is written and the owner has not approved it.
There were # of waiting - the report is written and the owner has not approved it.
The page is translated (# now) and the owner has not approved it.`.trim().split('\n')

test('a time that only went by is not progress, however it is told', () => {
  for (const told of TIME_WENT_BY) {
    for (const times of [
      ['10 minutes', '25 minutes', '40 minutes'],
      ['1 hour and 10 minutes', '1 hour and 15 minutes', '1 hour and 20 minutes'],
      ['1 hour 50 minutes', '2 hours 5 minutes', '2 hours 20 minutes'],
      ['an hour and 5 minutes', '2 days, 3 hours', '3 days and 4 hours'],
      ['10 min', '25 min', '40 min'],
      ['50 mins', '1 hr 5 mins', '2 hrs 20 min'],
      ['10min', '25min', '40min'],
      ['50m', '1h 5m', '2h20m'],
      ['40 sec', '1 min 20 secs', '2 mins 5 secs'],
      ['2 months', '3 months', '4 months'],
    ]) assert.equal(stoppedAt(times.map((time) => told.replace('#', time))), 3, told.replace('#', times[1]!))
  }
})

/** The same times, where the finding says what was made of them. */
const TIME_OF_WORK = `
Only # have been transcribed.
Only # had been subtitled when the turn ended.
So far # have been completed, the goal is two hours.
The interview: # have been transcribed.
Transcribed: #.
The transcript covers # and has to cover two hours.
The assistant has finished #, the goal is two hours.
The job has now processed #, two hours are needed.
The transcript is finished up to #.
The subtitles are ready up to #.
The edit is finished to #, the goal is two hours.
Only # of the two-hour recording have been transcribed.
The assistant has # of the two hour recording on paper.
Only # of the 2 hour 30 minute recording are transcribed.
Only # of the two hours are transcribed.
Only # of the opening speech at the yearly meeting of the whole company are transcribed.
Only # of the talk about the new product are now transcribed.
Only # of the call with the customer are transcribed.
Only # of raw material were cut.
Only # of the webinar are done.
Only # of narration are ready.
Only # of the keynote are fully transcribed.`.trim().split('\n')

test('a time that measures the work is progress, however it is told', () => {
  for (const told of TIME_OF_WORK) {
    for (const times of [['10 minutes', '25 minutes', '40 minutes'], ['10 min', '25 min', '40 min'], ['50m', '1h 5m', '2h20m']]) {
      const reasons = times.map((time) => told.replace('#', time))
      assert.equal(stoppedAt(reasons, { quietChecks: 2, idleChecks: 2 }), 0, reasons[1])
    }
  }
})

test('a count of something that starts like a short time is a count', () => {
  for (const things of ['menu pages', 'hotel pages', 'sections', 'minutiae', 'hrefs']) {
    const reasons = [3, 5, 8].map((n) => `Only ${n} ${things} are translated.`)
    assert.equal(stoppedAt(reasons, { quietChecks: 2, idleChecks: 2 }), 0, things)
  }
})

/** Real progress, in the sentence a checker keeps and in other words. */
const PROGRESS: Record<string, readonly string[]> = {
  'a count goes up': [
    'Only 3 of 10 product pages are translated.',
    'Only 4 of 10 product pages are translated.',
    'Only 6 of 10 product pages are translated.',
    'Only 9 of 10 product pages are translated.',
  ],
  'a count goes up, reworded each time': [
    'Only 3 of 10 product pages are translated.',
    'Not satisfied: the transcript shows 5 translated product pages and the goal needs 10.',
    'The assistant has translated 8 product pages, so 2 of the 10 are missing.',
    'One product page is left, 9 of 10 are translated.',
  ],
  'a count in words': [
    'The poem is too short, with two lines written where the goal asks for eight.',
    'The poem is too short, with three lines written where the goal asks for eight.',
    'The poem is too short, with five lines written where the goal asks for eight.',
    'The poem is too short, with seven lines written where the goal asks for eight.',
  ],
  'a count of ten, told another way each time': [
    'French pages ready: 3 of 10.',
    'Now 5 of 10 pages are in French.',
    'The French pages stand at 8 of 10.',
  ],
  'checks that pass are a count too': [
    'The release is not ready: 3 checks passed and the rest are red.',
    'The release is not ready: 5 checks passed and the rest are red.',
    'The release is not ready: 8 checks passed and the rest are red.',
  ],
  'minutes of work go up': [
    'Only 10 minutes of the interview are transcribed.',
    'Now 25 minutes of the interview are transcribed, and the goal asks for all of it.',
    'The assistant has transcribed 40 minutes of the interview so far.',
    'The first 55 minutes of the interview are transcribed.',
  ],
  'minutes that are left go down': [
    'There are 40 minutes left to subtitle in the film.',
    'There are 25 minutes left to subtitle in the film.',
    'There are 10 minutes left to subtitle in the film.',
  ],
  'minutes of a film are done': [
    'The film has subtitles for 10 minutes of its length.',
    'The film has subtitles for 25 minutes of its length.',
    'The film has subtitles for 40 minutes of its length.',
  ],
  'minutes go up in a time of hours and minutes': [
    'The assistant has transcribed 1 hour and 5 minutes.',
    'The assistant has transcribed 1 hour and 25 minutes.',
    'The assistant has transcribed 1 hour and 45 minutes.',
  ],
  'hours go up in a time of hours and minutes': [
    'By now 2 hours and 5 minutes are transcribed.',
    'By now 3 hours and 5 minutes are transcribed.',
    'By now 4 hours and 5 minutes are transcribed.',
  ],
  'minutes are told as done in many ways': [
    'The podcast has 10 minutes recorded, and the owner wants an hour.',
    'The transcript covers 25 minutes.',
    'The assistant has transcribed 40 minutes so far.',
    'By now 1 hour and 5 minutes are transcribed.',
  ],
  'a recording grows': [
    'The transcription of the interview has reached 10 minutes.',
    'The interview is transcribed up to 25 minutes.',
    'The transcript of the interview is at 40 minutes.',
    'The interview now has a transcript with a length of 55 minutes.',
  ],
  'minutes of a talk go up': [
    'Only 10 minutes of the talk are transcribed.',
    'Only 25 minutes of the talk are transcribed.',
    'Only 40 minutes of the talk are transcribed.',
  ],
  'minutes of a two hour recording go up': [
    'Only 10 minutes of the two hour recording are transcribed, so the transcript of the recording is not complete.',
    'Only 25 minutes of the two hour recording are transcribed, so the transcript of the recording is not complete.',
    'Only 40 minutes of the two hour recording are transcribed, so the transcript of the recording is not complete.',
  ],
  'minutes of a recording go up, its length written with a dash': [
    'The assistant has 10 minutes of the two-hour recording on paper.',
    'The assistant has 25 minutes of the two-hour recording on paper.',
    'The assistant has 40 minutes of the two-hour recording on paper.',
  ],
  'minutes of something with a longer name go up': [
    'So far 10 minutes of the long opening speech are transcribed.',
    'So far 25 minutes of the long opening speech are transcribed.',
    'So far 40 minutes of the long opening speech are transcribed.',
  ],
  'minutes are complete': [
    'The interview is not transcribed in full: 10 minutes are complete.',
    'The interview is not transcribed in full: 25 minutes are complete.',
    'The interview is not transcribed in full: 40 minutes are complete.',
  ],
  'a video gets shorter': [
    'The video is too long, the assistant has cut the video down to 40 minutes.',
    'The video is too long, the assistant has cut the video down to 25 minutes.',
    'The video is too long, the assistant has cut the video down to 10 minutes.',
  ],
  'minutes of a recording exist': [
    'Subtitles now exist for the first 10 minutes of the film.',
    'The assistant has added subtitles to 25 minutes of the film.',
    'The film is subtitled for the first 40 minutes of its length.',
  ],
  'a count goes up beside the number of checks': [
    'After 1 check 3 product pages have a German text.',
    'After 2 checks 5 product pages have a German text.',
    'After 3 checks 8 product pages have a German text.',
  ],
  'days of a plan go up': [
    'The trip plan covers 2 days of the week.',
    'The trip plan covers 4 days of the week.',
    'The trip plan covers 5 days of the week.',
  ],
  'a count goes up beside a time': [
    'After 20 minutes 3 product pages have a German text.',
    'After 40 minutes 5 product pages have a German text.',
    'After 60 minutes 8 product pages have a German text.',
  ],
  'the list of what is left gets shorter': [
    'The icons for search, profile, basket and help have not been drawn.',
    'The icons for search, basket and help have not been drawn.',
    'The icons for search and help have not been drawn.',
    'The icon for help has not been drawn.',
  ],
  'one thing is done and the next is named': [
    'The login page fails in the browser check.',
    'The login page passes now but the checkout page fails in the browser check.',
    'The checkout page passes now but the profile page fails in the browser check.',
    'The profile page passes now but the orders page fails in the browser check.',
  ],
  'the same things, but more of them are done': [
    'The switches are configured, while the printers and the backup line are not.',
    'The switches and the printers are configured, while the backup line is not.',
    'The switches, the printers and the backup line are configured.',
  ],
  'the work moves a stage on': [
    'The fix is written, but the owner has not confirmed that the export works.',
    'The fix is merged, but the owner has not confirmed that the export works.',
    'The fix is deployed, but the owner has not confirmed that the export works.',
  ],
  'the same person is waited for while other work gets done': [
    'The designer has not approved the palette. In the meantime the assistant finished the buttons.',
    'The designer has not approved the palette. In the meantime the assistant finished the form fields.',
    'The designer has not approved the palette. In the meantime the assistant finished the dialogs.',
  ],
  'it fails for a new reason': [
    'The import stops with an error about the file encoding.',
    'The import stops with an error about the date format.',
    'The import stops with an error about a duplicate email.',
  ],
}

for (const [name, reasons] of Object.entries(PROGRESS)) {
  test(`real progress never stops: ${name}`, () => {
    assert.equal(stoppedAt(reasons), 0)
  })
}

test('an agent that worked between the checks is never stopped for a reworded finding', () => {
  // Words cannot tell "still stuck" from "tried five more things": the lane
  // reads from the transcript whether anything was done, and that decides.
  const reasons = WAITING_25.slice(0, 3)
  assert.equal(decideGoalStop(armed({ reasons, quietChecks: 0 })), null, 'worked just before this check')
  assert.equal(decideGoalStop(armed({ reasons, quietChecks: 1 })), null, 'and before the one before it')
  assert.equal(decideGoalStop(armed({ reasons, quietChecks: 2 }))?.kind, 'no_progress')
  assert.equal(
    decideGoalStop(armed({ reasons: [REASON, REASON, REASON], quietChecks: 0 }))?.kind,
    'no_progress',
    'the very same sentence three times stops as it always did',
  )
})

test('an agent known to have done nothing is stopped though a word or two of the finding changed', () => {
  const swapped = [
    'The poster is ready and the owner has not approved it.',
    'The poster is finished and the owner has not approved it.',
    'The poster is complete and the owner has not approved it.',
  ]
  assert.equal(stoppedAt(swapped), 0, 'with nothing known about the work, a changed word may be the news')
  assert.equal(stoppedAt(swapped, { quietChecks: 2, idleChecks: 2 }), 3)
  assert.equal(stoppedAt(swapped, { quietChecks: 2 }), 0, 'one that looked again may have seen it change')
  for (const count of ['a count goes up', 'a count in words', 'a count of ten, told another way each time', 'minutes of work go up',
    'minutes that are left go down', 'minutes of a film are done', 'days of a plan go up', 'a count goes up beside a time',
    'a count goes up beside the number of checks']) {
    assert.equal(stoppedAt(PROGRESS[count]!, { quietChecks: 2, idleChecks: 2 }), 0, `${count}: progress, whoever moved it`)
  }
})

test('two reworded findings are not three, and an unrelated finding breaks the run', () => {
  assert.equal(stoppedAt(WAITING_25.slice(0, 2)), 0)
  assert.equal(stoppedAt([WAITING_25[0]!, FAILING[0]!, WAITING_25[1]!, FAILING[1]!]), 0)
  assert.equal(stoppedAt(['', '', 'x']), 0, 'findings with nothing to compare say nothing')
})

test('a job of its own excuses an agent for ten checks, and work starts that again', () => {
  const after = (quiet: GoalQuiet, times: number, seen: { did: GoalDid; job: boolean }) => {
    for (let i = 0; i < times; i++) quiet = goalQuietAfter(quiet, seen)
    return quiet.checks
  }
  const start = { checks: 0, idle: 0, excused: 0 }
  const tired = { checks: 5, idle: 5, excused: 10 }
  assert.equal(after(start, 2, { did: 'nothing', job: false }), 2)
  assert.equal(after(start, GOAL_JOB_CHECKS, { did: 'nothing', job: true }), 0)
  assert.equal(after(start, GOAL_JOB_CHECKS + 2, { did: 'nothing', job: true }), 2, 'a dev server never ends')
  assert.deepEqual(goalQuietAfter(tired, { did: 'new', job: true }), start)
  // A job that comes and goes is no new patience each time.
  let quiet: GoalQuiet = start
  for (let i = 0; i < 2 * GOAL_JOB_CHECKS + 2; i++) quiet = goalQuietAfter(quiet, { did: 'again', job: i % 2 === 0 })
  assert.equal(quiet.checks, 3)
  assert.equal(quiet.idle, 0, 'looking again is not doing nothing')
  assert.equal(goalQuietAfter(tired, { did: 'nothing', job: false }).idle, 6)
})

test('an agent that looks the same way again is stopped for one finding, and not for one that moves', () => {
  const looks = { quietChecks: 2, idleChecks: 0 }
  for (let from = 0; from + 3 <= WAITING_25.length; from++) {
    assert.equal(stoppedAt(WAITING_25.slice(from, from + 3), looks), 3, WAITING_25[from])
  }
  assert.equal(
    stoppedAt([
      'The pull request is open: lint passed, the unit tests are running.',
      'The pull request is open: the unit tests passed, the browser tests are running.',
      'The pull request is open: the browser tests passed, the deploy is running.',
    ], looks), 0, 'the same command each time, and each time it showed more',
  )
})

const OTHER_LANGUAGES: Record<string, { waits: string[]; moves: string[] }> = {
  Russian: {
    waits: ['Владелец ещё не одобрил прайс-лист.', 'Прайс-лист ждёт одобрения владельца.', 'Нет одобрения прайс-листа от владельца.'],
    moves: [
      'Страница входа ещё не проходит проверку в браузере.',
      'Вход уже работает, но страница оплаты ещё не проходит проверку.',
      'Оплата работает, но страница профиля ещё не проходит проверку в браузере.',
    ],
  },
  German: {
    waits: [
      'Die Preisliste ist fertig, aber der Inhaber hat sie noch nicht freigegeben.',
      'Es fehlt noch die Freigabe der Preisliste durch den Inhaber.',
      'Der Inhaber hat die Preisliste noch nicht bestätigt.',
    ],
    moves: [
      'Die Login-Seite ist noch nicht fertig und die Tests sind rot.',
      'Der Login geht jetzt, aber die Bezahlseite ist noch nicht fertig.',
      'Die Bezahlseite ist fertig, die Profilseite ist noch nicht getestet.',
    ],
  },
}

test('in a language whose small words are not known, only an agent that did nothing at all is stopped', () => {
  for (const [language, { waits, moves }] of Object.entries(OTHER_LANGUAGES)) {
    assert.equal(stoppedAt(waits, { quietChecks: 2, idleChecks: 2 }), 3, `${language}: it only waits`)
    assert.equal(stoppedAt(moves, { quietChecks: 2, idleChecks: 0 }), 0, `${language}: it looked again, and saw progress`)
    assert.equal(stoppedAt(moves), 0, `${language}: and with nothing known about the agent`)
    assert.equal(stoppedAt([waits[0]!, waits[0]!, waits[0]!]), 3, `${language}: one sentence three times stops as before`)
  }
  assert.equal(stoppedAt([
    'Переведено 3 из 10 страниц каталога.',
    'Переведено 5 из 10 страниц каталога.',
    'Переведено 8 из 10 страниц каталога.',
  ], { quietChecks: 2, idleChecks: 2 }), 0, 'a count is a count in any language')
})

test('short findings in plain English are read as English', () => {
  assert.equal(stoppedAt([
    'Price list awaiting owner approval.',
    'Owner approval of price list pending.',
    'Price list not approved by owner.',
  ], { quietChecks: 2, idleChecks: 0 }), 3)
})

test('a fraction or a decimal that moves is a count, and the same one three times is not', () => {
  const idle = { quietChecks: 2, idleChecks: 2 }
  const pages = (n: string) => `Processed ${n} pages. Still waiting for publication.`
  const video = (n: string) => `Processed ${n} minutes of video, owner approval is pending.`
  for (const [told, moving] of [
    [pages, ['1/20', '2/20', '3/20']],
    [pages, ['1.5/20', '2/20', '2.5/20']],
    [video, ['1.5', '2.5', '3.5']],
    [(n: string) => `Still waiting on ${n} approvals.`, ['1/20', '2/20', '3/20']],
    [(n: string) => `Still waiting on ${n} more approvals.`, ['1/20', '2/20', '3/20']],
    [(n: string) => `Round ${n} is done, the next one waits for its data.`, ['1/20', '2/20', '3/20']],
    [(n: string) => `The training waits for iteration ${n} to end.`, ['300/1000', '400/1000', '500/1000']],
    [(n: string) => `The validation loss hangs at ${n}, not yet below the target.`, ['2.41', '2.24', '2.08']],
    [(n: string) => `The validation loss is at ${n}, not yet below the target.`, ['12.41', '12.24', '12.08']],
    [(n: string) => `The assistant is working on ${n} of the price pages.`, ['1/20', '2/20', '3/20']],
    [(n: string) => `The upload hangs at ${n} GB, the line is slow.`, ['12.10', '12.20', '12.30']],
    [(n: string) => `The upload hangs at ${n}%, the line is slow.`, ['12.10', '12.20', '12.30']],
    [(n: string) => `The upload is at ${n}% and waits for the slow line.`, ['12.1', '12.2', '12.3']],
  ] as const) {
    assert.equal(stoppedAt(moving.map(told), idle), 0, moving.join(', '))
    assert.equal(stoppedAt(moving.map(told)), 0, moving.join(', '))
    assert.equal(stoppedAt([0, 1, 2].map((i) => `${told(moving[0])}${' '.repeat(i)} Nothing else.`), idle), 3, moving[0])
  }
  assert.equal(stoppedAt([
    'Processed 3/20 pages. Still waiting for publication.',
    'Still waiting for publication: 3/20 pages are processed.',
    'Publication is still awaited, and 3/20 pages were processed.',
  ], idle), 3)
})

test('a date or a clock time is no count, however it is written', () => {
  const idle = { quietChecks: 2, idleChecks: 2 }
  for (const when of [
    ['On 3/12/2027', 'On 4/12/2027', 'On 5/12/2027'],
    ['On 3.12.2027', 'On 4.12.2027', 'On 5.12.2027'],
    ['On 3/12', 'On 4/12', 'On 5/12'],
    ['As of 3/12', 'As of 4/12', 'As of 5/12'],
    ['At 14.05', 'At 14.35', 'At 15.05'],
    ['As of 14.05', 'As of 14.35', 'As of 15.05'],
    ['At 14.05 UTC', 'At 14.35 UTC', 'At 15.05 UTC'],
    ['As of 10.15 am', 'As of 10.45 am', 'As of 11.15 am'],
    ['At 2 pm', 'At 3 pm', 'At 4 pm'],
    ['At 14:05', 'At 14:35', 'At 15:05'],
  ]) assert.equal(stoppedAt(when.map((at) => `${at} the owner has not approved the price list.`), idle), 3, when[0])
})

test('a fraction that counts the waiting is no progress', () => {
  for (const told of [
    (n: number) => `Reminder ${n}/10 was sent, the owner has not approved the price list.`,
    (n: number) => `Attempt ${n}/10: the owner has not approved the price list.`,
    (n: number) => `Turn ${n}/20: the owner has not approved the price list.`,
    (n: number) => `After ${n}/10 attempts the owner has not approved the price list.`,
  ]) {
    // It did nothing, or the same as the time before.
    for (const idleChecks of [2, 0]) assert.equal(stoppedAt([1, 2, 3].map(told), { quietChecks: 2, idleChecks }), 3, `${told(1)} ${idleChecks}`)
  }
})

test('one turn is told as one turn', () => {
  assert.equal(decideGoalStop(armed({ turnCap: 1, checks: 1 }))!.text, 'Stopped at 1 turn, the limit you set')
  assert.equal(decideGoalStop(armed({ turnCap: 2, checks: 2 }))!.text, 'Stopped at 2 turns, the limit you set')
})
