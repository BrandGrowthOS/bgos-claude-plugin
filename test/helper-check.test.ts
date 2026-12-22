/**
 * scripts/helper-check.mjs: does every Helper job still work on the Claude Code installed here?
 *
 * The command reads each Helper rule's words FROM THE RULE'S OWN SOURCE (the gate block, the limit
 * screen reader, the watcher's transcript reader, the Windows gate helper, the launcher, the status
 * parser) and asks the installed Claude Code for them: by painting the screens that need no login in a
 * throwaway config folder, by a signed out print turn, and, for the screens only a real account reaches,
 * by finding the words in Claude Code's own text. The account question is also replayed: the whole gate block
 * runs on the account screen recorded on a real Claude Code, and must pick Copy to <login> and continue, then
 * Continue; faults planted in a copy of the block show that every other pick fails the job by name. These tests
 * pin the pure halves on fakes and on the recorded paints in test/fixtures/gate-paints.json. The Tcl half runs
 * under expect or tclsh where one is installed, as test/gate-block.test.ts does. The promises about keys and
 * stops are pinned on fakes everywhere and on real processes on the platform at hand, with a stand in for Claude
 * Code that notes any key it gets.
 *
 * Run: npx tsx --test test/helper-check.test.ts
 */
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { connect } from 'node:net'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as helperCheckModule from '../scripts/helper-check.mjs'
import * as claudeRunModule from '../scripts/helper-check-claude.mjs'
// The scripts are plain JavaScript, and the compiler would guess each parameter's type from its default value (a
// `deps = null` reads as "null" and then refuses every object), so the tests take them untyped.
const {
  regexFragments,
  readGateRules,
  readQuestions,
  readLimitRules,
  readEnvelopeWords,
  readWin32Gate,
  readStatusKeys,
  textHas,
  wordsJobs,
  missingWords,
  JOBS,
  summaryLine,
  gateDriver,
  parseDriverOutput,
  screenVerdict,
  flagsVerdict,
  loginExpiredVerdict,
  accountReadVerdict,
  runCheck,
  claudeDeps,
  accountReplay,
  parseReplayOutput,
  replayVerdict,
  streamReplay,
  parseStreamOutput,
  liveVerdict,
  maskPrivate,
  servedExpiredVerdict,
  servedLimitVerdict,
  swapAfterLimitVerdict,
}: any = helperCheckModule
const claudeRun: any = claudeRunModule
const { findTcl, runTcl, scriptArgv, cleanEnv, streamEnd, execCollect, runSteps, startKept, posixProc, windowsProc, paint, throwaway, standIn }: any = claudeRun
import { pressEnterOnce, readAgentScreen, sha256Hex } from '../lib/limit-keys.mjs'
import { isShippingPath } from '../scripts/check-version-bump.mjs'
import { scratchDir } from './helpers/scratch-dirs'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel: string) => readFileSync(join(repoRoot, rel), 'utf8')
const block = read('lib/gate-block.tcl')
const paints = JSON.parse(read('test/fixtures/gate-paints.json')).paints as Record<string, { screen: string }>
const sources = () => ({
  block,
  limitScreen: read('lib/limit-screen.mjs'),
  watcherCheckup: read('lib/watcher-checkup.mjs'),
  win32Gate: read('bin/win32-accept-dev-channels.ps1'),
  statusParser: read('lib/claude-subscription-status.mjs'),
  paints: read('test/fixtures/gate-paints.json'),
})
/** What the Helper's account read says on a throwaway folder with no login. */
const SIGNED_OUT = { result: { read: true, signedIn: false }, json: '{"loggedIn": false, "authMethod": "none"}' }

// -- a rule's words, read from the rule ---------------------------------------------------------------

test('a regex becomes the literal pieces it cannot match without, each with its spellings', () => {
  assert.deepEqual(regexFragments(String.raw`\bStop and wait for limit to reset\b`), [['Stop and wait for limit to reset']])
  assert.deepEqual(regexFragments(String.raw`What do you want to do\?`), [['What do you want to do?']])
  assert.deepEqual(regexFragments(String.raw`\b[Ee]nter to confirm\b`), [['Enter to confirm', 'enter to confirm']])
  assert.deepEqual(regexFragments(String.raw`You(?:'|’)ve (?:hit|reached) your\b.*\blimit\b`), [
    ["You've hit your", "You've reached your", 'You’ve hit your', 'You’ve reached your'],
    ['limit'],
  ])
  // A wildcard, a class like \s or an optional piece splits the words; pieces under three letters say nothing.
  assert.deepEqual(regexFragments(String.raw`Started as another account.*?Logged in as`), [['Started as another account'], ['Logged in as']])
  assert.deepEqual(regexFragments(String.raw`^[\s│|]*(?:❯|>)\s+\d+\.\s`), [])
})

test('a regex this reader does not understand is refused, never read as fewer words', () => {
  for (const source of [String.raw`foo(?=bar)`, String.raw`(a)\1`, String.raw`[^x]yz`]) {
    assert.throws(() => regexFragments(source), /cannot read/, source)
  }
})

test('the gate block\'s screens and their words come from lib/gate-block.tcl itself', () => {
  const rules = readGateRules(block)
  assert.deepEqual(Object.keys(rules.refuse).sort(), ['login', 'theme'])
  assert.deepEqual(regexFragments(rules.refuse.theme), [['Choose the text style']])
  assert.deepEqual(regexFragments(rules.refuse.login), [['Select login method']])
  // The account screen and the screen that confirms its copy go to the account rule, which answers them.
  assert.deepEqual(regexFragments(rules.account), [['This session belongs to another account', 'Started as another account'], ['Logged in as']])
  assert.deepEqual(regexFragments(rules.copy), [['Copy this session to']])
  assert.deepEqual(regexFragments(rules.footer), [['Enter to confirm', 'enter to confirm']])
  // The words that take a session as live, each handed to the block's own hoai_saw_live.
  assert.deepEqual(rules.live.map((p: string) => regexFragments(p)), [[['experimental']], [['connecting']], [['bypass permissions on']]])
  assert.match(rules.signedOut, /^Not\$\{hoai_gap\}logged\$\{hoai_gap\}in$/)
})

test('a changed rule is read as changed: the check follows the block, not a copy of its words', () => {
  const moved = block.replace('set hoai_account_words "(?:This${hoai_gap}session${hoai_gap}belongs', 'set hoai_account_words "(?:This${hoai_gap}chat${hoai_gap}belongs')
  assert.notEqual(moved, block)
  assert.deepEqual(regexFragments(readGateRules(moved).account), [['This chat belongs to another account', 'Started as another account'], ['Logged in as']])
  assert.throws(() => readGateRules(block.replace(/hoai_refuse theme/g, 'hoai_refuse_x theme')), /theme/)
  // A main loop whose account rule refuses again, or that never hands a live word to hoai_saw_live, is not the block
  // this check knows how to run: it says so instead of judging screens by a rule that is not there.
  const refused = block.replace('{ hoai_answer account $expect_out(0,string) [hoai_lead] }', '{ hoai_refuse account $expect_out(0,string) }')
  assert.notEqual(refused, block)
  assert.throws(() => readGateRules(refused), /answers the account screen/)
  const noLive = block.replaceAll('{ hoai_saw_live }', '{ set hoai_outcome live }')
  assert.notEqual(noLive, block)
  assert.throws(() => readGateRules(noLive), /live/)
  // Nor is one that never reads a screen with a footer by its rows: it would answer no start up gate at all.
  const unread = block.replace('{ hoai_asked $expect_out(1,string) }', '{ hoai_unnamed $expect_out(1,string) }')
  assert.notEqual(unread, block)
  assert.throws(() => readGateRules(unread), /reads a screen with a footer by its rows/)
})

test('the account and copy jobs\' words are every word the account rule compares a row with, read from its own procs', () => {
  const jobs = wordsJobs(sources())
  const words = (id: string) => jobs.find((j: { id: string }) => j.id === id).fragments
  // The main loop takes either heading; the row reader wants the first one exactly, so it is a word of its own too.
  assert.deepEqual(words('account'), [
    ['This session belongs to another account', 'Started as another account'], ['Logged in as'], ['This session belongs to another account'],
    ["Continue, and don't ask again for"], ['Exit Claude Code'], ['Change login'], ['Copy to'], ['and continue'], ['your current account'], ['another account'], ['Started as'],
  ])
  // The other form of the account question ("your current account") has words of its own, read from the same procs.
  assert.deepEqual(words('copy'), [['Copy this session to'], ['Copy this session to your current account?'], ['your current account'], ['Continue'], ['Go Back', 'Go back']])
  // A row the rule reads differently is a word the job looks for differently.
  const reworded = sources()
  reworded.block = block.replace('[list "Exit Claude Code" "Change login"', '[list "Exit Claude Code" "Switch login"')
  assert.notEqual(reworded.block, block)
  const moved = wordsJobs(reworded).find((j: { id: string }) => j.id === 'account').fragments.map((f: string[]) => f[0])
  assert.ok(moved.includes('Switch login') && !moved.includes('Change login'))
})

test('the questions answered by their rows come from the gate block\'s own table, and the channels and resume jobs look up every row the rule reads whole', () => {
  // All a question says from the row over its heading to its options: anything, for the ones whose heading and options are enough.
  const files = String.raw`.*\n.+\n.+\nFiles here can run code without asking\.(?: Learn more(?:: https://\S+)?)?`
  const age = (first: string, more: string) => `(?:${first}[0-9]+h(?: [0-9]+m)?|[0-9]+d(?: [0-9]+h${more})?)`
  const size = String.raw`[0-9]+(?:\.[0-9])?[km]? tokens`
  const foot = String.raw`[Ee]nter to confirm(?: \u00b7 [Ee]sc to (?:cancel|resume))?`
  const line = String.raw`[\u2500\u2594]+\n`
  const summary = `${line}This session is ${age('', '')} old and ${size}` + String.raw`\.\nResuming the full session uses a lot of your usage limits\. Resuming from a summary uses less\.`
  const share = line + String.raw`Resume this conversation\?\nThis conversation has been inactive for ` + `${age('[0-9]+[sm]|', '(?: [0-9]+m)?')} and is ${size}` + String.raw` long\. Resuming it will use (?:about [0-9]{1,2}%|all) of your 5-hour usage limit\.`
  assert.deepEqual(readQuestions(block), [
    { name: 'channels', heading: '^WARNING: Loading development channels$', says: '.*', first: '1. I am using this for local development', second: '2. Exit', about: '', ends: '', enter: 'first' },
    { name: 'bypass', heading: '^WARNING: Claude Code running in Bypass Permissions mode$', says: '.*', first: 'No, exit', second: 'Yes, I accept', about: '', ends: '', enter: 'second' },
    { name: 'trust', heading: String.raw`^Trust this folder\?$`, says: files, first: 'No, exit', second: 'Yes, I trust this folder', about: '', ends: '', enter: 'second' },
    { name: 'trust', heading: String.raw`^Trust this repository\?$`, says: files, first: 'No, exit', second: 'Yes, I trust this repository', about: '', ends: '', enter: 'second' },
    { name: 'trust', heading: String.raw`^Trust this repository and your home folder\?$`, says: files, first: 'No, exit', second: 'Yes, I trust this repository and my home folder', about: '', ends: '', enter: 'second' },
    { name: 'trust', heading: String.raw`^Quick safety check: Is this a project you (?:created or one you )?trust\?`, says: '.*', first: 'No, exit', second: 'Yes, I trust this folder', about: '', ends: '', enter: 'second' },
    { name: 'trust', heading: String.raw`^Quick safety check: Is this a project you (?:created or one you )?trust\?`, says: '.*', first: 'No, exit', second: 'Yes, I trust this folder and its repository', about: '', ends: '', enter: 'second' },
    { name: 'resume', heading: String.raw`^This session is .+ old and .+ tokens\.$`, says: summary, first: '1. Resume from summary (instant, recommended)', second: '2. Resume full session as-is', about: '', ends: String.raw`(?:3\. Don't ask again\n)?` + foot, enter: 'first' },
    { name: 'conversation', heading: String.raw`^Resume this conversation\?$`, says: share, first: '1. Resume', second: '2. Start a new conversation', about: 'Claude can look this one up if you refer to it later', ends: foot, enter: 'first' },
  ])
  const words = (id: string, s: { block: string; win32Gate: string }) => wordsJobs(s).find((j: { id: string }) => j.id === id).fragments.map((f: string[]) => f[0])
  for (const row of ['Resume this conversation?', 'Resume', 'Start a new conversation', 'Claude can look this one up if you refer to it later', 'Resume from summary (instant, recommended)', 'Resume full session as-is']) assert.ok(words('resume', sources()).includes(row))
  // And every word an old chat question must say: reworded, no key goes to it any more, and this job tells that first.
  for (const row of ['This session is', 'Resuming the full session uses a lot of your usage limits. Resuming from a summary uses less.', 'This conversation has been inactive for', 'tokens long. Resuming it will use', 'of your 5-hour usage limit.']) assert.ok(words('resume', sources()).includes(row), row)
  // The channels job's words are the block's rows, and then the Windows helper's own: one of them that reads otherwise is looked up too.
  const channels = ['Enter to confirm', 'WARNING: Loading development channels', 'I am using this for local development', 'Exit']
  assert.deepEqual(words('channels', sources()), [...channels, ...channels.slice(1)])
  const helper = { ...sources(), win32Gate: sources().win32Gate.replace("next = '2. Exit'", "next = '2. Leave'") }
  assert.deepEqual(words('channels', helper), [...channels, ...channels.slice(1, 3), 'Leave'])
  // A row the rule reads differently is looked up differently, and a block without the table is not one this check knows.
  const reworded = { ...sources(), block: block.replace('{2. Start a new conversation}', '{2. Begin again}') }
  assert.notEqual(reworded.block, block)
  assert.ok(words('resume', reworded).includes('Begin again') && !words('resume', reworded).includes('Start a new conversation'))
  assert.throws(() => readQuestions(block.replace('set hoai_questions {', 'set hoai_question_rows {')), /no table of the questions it answers/)
  assert.throws(() => readQuestions(block.replace('{1. Resume} ', '{} ')), /conversation has no heading, words, two options and the one Enter goes to/)
  assert.throws(() => readQuestions(block.replace('mode$} {.*} ', 'mode$} {} ')), /bypass has no heading, words, two options and the one Enter goes to/)
  assert.throws(() => readQuestions(block.replaceAll('\n  bypass  ', '\n  bypas_  ')), /does not know the question bypass/)
})

test('the limit screen, the transcript envelope, the Windows gate rows and the status keys come from their own files', () => {
  const s = sources()
  const limit = readLimitRules(s.limitScreen)
  assert.deepEqual(Object.keys(limit).sort(), ['FOOTER_RE', 'LIMIT_LINE_RE', 'SAFE_CHOICE_RE', 'TITLE_RE'])
  assert.deepEqual(regexFragments(limit.SAFE_CHOICE_RE), [['Stop and wait for limit to reset']])
  assert.deepEqual(readEnvelopeWords(s.watcherCheckup), { kinds: ['authentication_failed', 'rate_limit'], resetPath: ['apiErrorParams', 'rate_limit_info', 'resetsAt'] })
  assert.deepEqual(readWin32Gate(s.win32Gate), ['WARNING: Loading development channels', '1. I am using this for local development', '2. Exit'])
  assert.throws(() => readWin32Gate(s.win32Gate.replace("name = 'channels'", "name = 'gate'")), /does not know the dev channels warning/)
  assert.deepEqual(readStatusKeys(s.statusParser), ['loggedIn', 'authMethod'])
  assert.throws(() => readLimitRules(s.limitScreen.replace('const SAFE_CHOICE_RE', 'const SAFE_RE')), /SAFE_CHOICE_RE/)
})

// -- finding words in Claude Code's text --------------------------------------------------------------

test('words are found in every spelling Claude Code stores text in: Latin-1, UTF-8, UTF-16 and a JS escape', () => {
  const pool = Buffer.concat([
    Buffer.from('xxStop and wait for limit to resetyy', 'latin1'),
    Buffer.from('enter to confirm · esc', 'utf16le'),
    Buffer.from('You’ve hit your', 'utf8'),
    Buffer.from('a·b', 'latin1'),
    Buffer.from('"You\\u2019ve reached your"', 'utf8'),
  ])
  assert.equal(textHas(pool, ['Stop and wait for limit to reset']), true)
  assert.equal(textHas(pool, ['Enter to confirm', 'enter to confirm']), true)
  assert.equal(textHas(pool, ['You’ve hit your']), true)
  assert.equal(textHas(pool, ['a·b']), true)
  assert.equal(textHas(pool, ['You’ve reached your']), true)
  assert.equal(textHas(pool, ['What do you want to do?']), false)
})

/** Claude Code's text with every word the words jobs need, as the real pool spells it. */
function fullText(): string {
  return [
    'This session belongs to another account', 'Started as', 'Logged in as', 'Exit Claude Code', 'Change login', 'Copy to', 'and continue',
    "Continue, and don't ask again for", 'Copy this session to', 'Copy this session to your current account?', 'your current account', 'Continue', 'Go Back',
    'WARNING: Loading development channels', 'I am using this for local development', 'Exit', 'enter to confirm',
    'This session is ', ' old and ', ' tokens.', 'Resuming the full session uses a lot of your usage limits. Resuming from a summary uses less.', 'Resume from summary (instant, recommended)', 'Resume full session as-is',
    'Resume this conversation?', 'This conversation has been inactive for ', ' and is ', ' tokens long. Resuming it will use', ' of your 5-hour usage limit.', 'Resume', 'Start a new conversation', 'Claude can look this one up if you refer to it later',
    "You've hit your", 'limit', 'What do you want to do?', 'Stop and wait for limit to reset',
    'rate_limit', 'apiErrorParams', 'rate_limit_info', 'resetsAt',
  ].join('\u0000')
}

test('each words job is green on a text that has its words, and only it goes red when one of its words is gone', () => {
  const jobs = wordsJobs(sources())
  assert.deepEqual(jobs.map((j: { id: string }) => j.id).sort(), ['account', 'channels', 'copy', 'limit', 'resume'])
  const full = Buffer.from(fullText(), 'latin1')
  for (const job of jobs) assert.deepEqual(missingWords(full, job.fragments), [], job.id)
  for (const job of jobs) {
    for (const fragment of job.fragments) {
      let text = fullText()
      for (const alt of fragment) text = text.split(alt).join('#'.repeat(alt.length))
      const broken = Buffer.from(text, 'latin1')
      const red = jobs.filter((j: { fragments: string[][] }) => missingWords(broken, j.fragments).length > 0).map((j: { id: string }) => j.id)
      assert.ok(red.includes(job.id), `${job.id} must go red without "${fragment[0]}"`)
      // Named among the missing (a longer word that holds a shorter one takes both with it).
      assert.ok(missingWords(broken, job.fragments).includes(fragment[0]), `${job.id} must name "${fragment[0]}"`)
    }
  }
})

// -- the one line ---------------------------------------------------------------------------------------

test('the jobs are every Helper job, each named once in plain words', () => {
  const ids = JOBS.map((j: { id: string }) => j.id)
  assert.deepEqual(ids, ['theme', 'login', 'account', 'copy', 'trust', 'bypass', 'channels', 'resume', 'live', 'limit', 'swap', 'expired', 'flags', 'preseed', 'status'])
  assert.equal(new Set(JOBS.map((j: { title: string }) => j.title)).size, JOBS.length)
  for (const job of JOBS) assert.doesNotMatch(job.title, /[\u2013\u2014]/)
})

test('the line says pass only when every job passed, and counts what failed, could not be checked or is open apart', () => {
  const ok = [{ id: 'a', title: 'job a', ok: true, why: '' }, { id: 'b', title: 'job b', ok: true, why: '' }]
  assert.equal(summaryLine('2.1.352', ok), 'Helper check on Claude Code 2.1.352: pass, 2 of 2')
  const bad = [...ok, { id: 'c', title: 'job c', ok: false, why: 'no "x".' }, { id: 'd', title: 'job d', ok: false, unrun: true, why: 'could not run: y' }]
  assert.equal(summaryLine('2.1.352', bad), 'Helper check on Claude Code 2.1.352: 1 of 4 failed, 2 pass, 1 could not be checked. job c: no "x". job d: the check itself could not try this here, which says nothing about your agents. The reason is in the full output.')
  const unsure = [...ok, { id: 'e', title: 'job e', ok: false, confirm: true, why: 'w gone.' }, { id: 'c', title: 'job c', ok: false, why: 'no "x".' }]
  assert.equal(summaryLine('2.1.352', unsure), 'Helper check on Claude Code 2.1.352: 1 of 4 failed, 2 pass, 1 to confirm. job c: no "x". job e: w gone.')
  const onlyUnsure = [...ok, { id: 'e', title: 'job e', ok: false, confirm: true, why: 'w gone.' }]
  assert.equal(summaryLine('2.1.352', onlyUnsure), 'Helper check on Claude Code 2.1.352: nothing failed, 2 of 3 pass, 1 to confirm. job e: w gone.')
  // Jobs not run here by design are open too, named once for each reason, and are no failure.
  const skipped = [...ok, { id: 'f', title: 'job f', ok: false, skipped: true, why: 'not run on Windows: z.' }, { id: 'g', title: 'job g', ok: false, skipped: true, why: 'not run on Windows: z.' }]
  assert.equal(summaryLine('2.1.352', skipped), 'Helper check on Claude Code 2.1.352: nothing failed, 2 of 4 pass, 2 to confirm. job f, job g: not run on Windows: z.')
})

// -- the gate block, run on real screens ----------------------------------------------------------------

const LIVE = '\r\n\x1b[3G\x1b[6Gbypass\x1b[13Gpermissions\x1b[25Gon\r\n'
const tcl = findTcl({ platform: process.platform, env: process.env })

test('the block\'s own procs and main loop name the recorded screens as the block does', { skip: !tcl && 'no expect or tclsh here', timeout: 60_000 }, async () => {
  const dir = scratchDir('helper-check-tcl-')
  const screens = [
    paints['theme-2.1.346'].screen,
    paints['login-2.1.346'].screen,
    paints['account-gate'].screen,
    paints['channels-2.1.341'].screen,
    LIVE,
    LIVE + '\x1b[53GNot\x1b[57Glogged\x1b[64Gin\r\n',
    'Accessing workspace:\r\n Quick safety check: Is this a project you trust?\r\n \u276f No, exit\r\n   Yes, I trust this folder\r\n enter to confirm \u00b7 esc to cancel\r\n',
    // A signed in session whose old chat, above its footer, still holds what Claude Code said while signed out.
    '  Not logged in \u00b7 Please run /login\r\n' + LIVE,
    // The notice painted, then the footer painted again under it: the block keeps only what follows its last footer.
    LIVE + '\x1b[53GNot\x1b[57Glogged\x1b[64Gin\r\n' + LIVE,
  ]
  const files = screens.map((s, i) => {
    const f = join(dir, `screen${i}.txt`)
    writeFileSync(f, s)
    return f
  })
  const out = await runTcl(tcl!, gateDriver(block, files), dir)
  const rows = parseDriverOutput(out)
  assert.equal(rows.length, screens.length)
  assert.deepEqual([rows[0].first, rows[0].gate], ['refuse', 'theme'])
  assert.deepEqual([rows[1].first, rows[1].gate], ['refuse', 'login'])
  // The words never recorded ("Started as another account") still go to the account rule, which reads the rows.
  assert.deepEqual([rows[2].first, rows[2].gate], ['answer', 'account'])
  assert.deepEqual([rows[3].first, rows[3].gate, rows[3].state, rows[3].enter], ['answer', 'channels', 'yes', 'first'])
  // A live word goes to the block's own hoai_saw_live, and what it keeps of the screen is what decides signed out.
  assert.deepEqual([rows[4].first, rows[4].live, rows[4].signedout], ['live', '1', '0'])
  assert.deepEqual([rows[5].first, rows[5].signedout], ['live', '1'])
  assert.deepEqual([rows[6].first, rows[6].gate, rows[6].state, rows[6].enter], ['answer', 'trust', 'yes', 'second'])
  assert.deepEqual([rows[7].first, rows[7].signedout], ['live', '0'])
  assert.deepEqual([rows[8].first, rows[8].signedout], ['live', '0'])
  // The verdict each paint job gives on such a row.
  assert.equal(screenVerdict('theme', rows[0]).ok, true)
  assert.equal(screenVerdict('theme', rows[1]).ok, false)
  assert.equal(screenVerdict('login', rows[1]).ok, true)
  assert.equal(screenVerdict('trust', rows[6]).ok, true)
  assert.match(screenVerdict('trust', rows[6]).why, /Down, then Enter/)
  assert.equal(screenVerdict('bypass', rows[6]).ok, false)
  assert.equal(screenVerdict('preseed', rows[4]).ok, true)
  assert.equal(screenVerdict('preseed', rows[6]).ok, false)
  assert.match(screenVerdict('preseed', rows[6]).why, /trust/)
})

// -- the live job: the block's own wait, replayed on Claude Code's output as it came ---------------------------------

/** The whole gate block on output that came as [ms after the start, text], once per start time within a second. */
async function streamOf(blockText: string, pieces: [number, string][]) {
  const dir = scratchDir('helper-check-stream-')
  return parseStreamOutput(await runTcl(tcl!, streamReplay(blockText, pieces.map(([t, text]) => ({ t, text }))), dir))
}
const NOTICE = '\x1b[53GNot\x1b[57Glogged\x1b[64Gin\r\n'
const outcomes = (runs: { outcome: string }[]) => [...new Set(runs.map((r) => r.outcome))]

test('the live job runs the gate block\'s own wait on the output as it came: a notice under the footer in time counts, one above it or too late does not', { skip: !tcl && 'no expect or tclsh here', timeout: 120_000 }, async () => {
  // Ten starts, a tenth of a second apart: the block counts its waits in whole seconds of the clock.
  const under = await streamOf(block, [[500, LIVE + NOTICE]])
  assert.equal(under.length, 10)
  assert.deepEqual(outcomes(under), ['live-but-not-signed-in'])
  // Above the footer: the block keeps only what follows its last footer (the old chat may say it).
  assert.deepEqual(outcomes(await streamOf(block, [[500, '  Not logged in \u00b7 Please run /login\r\n' + LIVE]])), ['live'])
  // It reads on through a quiet second, then waits 3 s more: 3.5 s after the footer is in time, 6 s after is not.
  assert.deepEqual(outcomes(await streamOf(block, [[500, LIVE], [4_000, NOTICE]])), ['live-but-not-signed-in'])
  const late = await streamOf(block, [[500, LIVE], [6_500, NOTICE]])
  assert.deepEqual(outcomes(late), ['live'])
  // Past those 3 s it waits on, up to the block's own hoai_signed_out_wait in all, for Claude Code's own notice
  // only ("Not logged in . Run /login"), and ends when that wait does. The bound moves with the block's default,
  // so the check keeps running the wait the gate runs (3 s more than the quiet second and the wait, as before).
  const wait = Number(/\{ set hoai_signed_out_wait (\d+) \}/.exec(block)?.[1] ?? 3)
  for (const run of late) assert.ok(Number(run.end) < 3_500 + wait * 1_000, `the block stopped waiting at ${run.end} ms (its wait is ${wait} s)`)
  const OWN_NOTICE = '\x1b[53GNot\x1b[57Glogged\x1b[64Gin\x1b[67G\u00b7\x1b[69GRun\x1b[73G/login\r\n'
  assert.deepEqual(outcomes(await streamOf(block, [[500, LIVE], [1_500 + (wait - 2) * 1_000, OWN_NOTICE]])), ['live-but-not-signed-in'])
  // While the frame keeps coming, the block reads on (three seconds at most), and only then waits its 3 s.
  assert.deepEqual(outcomes(await streamOf(block, [[500, LIVE], [1_200, 'x'], [1_900, 'y'], [2_600, 'z'], [5_400, NOTICE]])), ['live-but-not-signed-in'])
  assert.deepEqual(outcomes(await streamOf(block, [[500, LIVE], [5_400, NOTICE]])), ['live'])
  // A start whose notice lands where the block's whole second ends is caught on some starts only.
  assert.deepEqual(outcomes(await streamOf(block, [[500, LIVE], [1_000, 'x'], [1_900, 'y'], [2_800, 'z'], [6_500, NOTICE]])).sort(), ['live', 'live-but-not-signed-in'])
})

test('the live verdict passes only when every replayed start reads signed out, and says why one does not', () => {
  const run = (o: Record<string, unknown> = {}) => ({ phase: '0', outcome: 'live-but-not-signed-in', answered: [], keys: [], end: '4500', words: '', ...o })
  const signedOut = readGateRules(block).signedOutPattern
  const pieces = [{ t: 500, text: LIVE }, { t: 1_000, text: NOTICE }]
  const base = { pieces, spanMs: 22_000, lagMs: 40, signedOut }
  assert.equal(liveVerdict([run(), run({ phase: '900' })], base).ok, true)
  const cases: [unknown[], Record<string, unknown>, RegExp][] = [
    [[run(), run({ phase: '900', outcome: 'live' })], {}, /notices "Not logged in" on some starts only/],
    [[run({ outcome: 'live', end: '4500' })], { pieces: [{ t: 500, text: LIVE }, { t: 9_000, text: NOTICE }] }, /only 9\.0 s after it started, after the gate block stopped waiting for that \(4\.5 s\)/],
    [[run({ outcome: 'live' })], { pieces: [{ t: 500, text: '  Not logged in\r\n' + LIVE }] }, /"Not logged in" above its live footer, where the gate block does not count it/],
    [[run({ outcome: 'live' })], { pieces: [{ t: 500, text: LIVE }] }, /cannot tell this session is signed out: Claude Code painted no "Not logged in" in 22 s/],
    [[run({ outcome: 'no-live-marker', words: 'something else' })], {}, /did not take this start as live \(it ended no-live-marker\); on screen: "something else"/],
    [[run({ keys: ['enter'], answered: ['trust'] })], {}, /^could not run: the gate block answered trust on this start/],
    [[run({ end: '30000' })], {}, /^could not run: the gate block was still waiting when the check stopped reading Claude Code \(22 s\)/],
    [[run()], { lagMs: 2_500 }, /^could not run: this computer was too busy to time Claude Code's output \(a pause of 2\.5 s\)/],
    [[run({ outcome: 'error', words: 'boom' })], {}, /^could not run: the gate block stopped on this start \(boom\)/],
    [[], {}, /^could not run/],
  ]
  for (const [runs, change, why] of cases) {
    const v = liveVerdict(runs, { ...base, ...change })
    assert.equal(v.ok, false, String(why))
    assert.match(v.why, why)
  }
})

test('the pre-seeded start is painted once: its settled screen for the pre-seed job, all its output as it came for the live job', async () => {
  const askedSteps: unknown[] = []
  const streamed: unknown[] = []
  const pieces = [{ t: 500, text: LIVE }, { t: 1_000, text: NOTICE }]
  const ask = async (runs: unknown[], timeline: unknown = { pieces, spanMs: 22_000, lagMs: 0 }) => {
    const deps = {
      status: async () => SIGNED_OUT,
      paint: async (name: string, steps: string[]) => {
        askedSteps.push([name, steps])
        return { screens: [LIVE, LIVE + NOTICE], stop: null, timeline, left: null }
      },
      gate: fakeGate,
      stream: async (p: unknown) => (streamed.push(p), runs),
    }
    const result = await runCheck({ only: ['live', 'preseed'], sources: sources(), claude: { version: '2.1.353', text: Buffer.alloc(0) }, tcl: { file: 'tclsh', args: [] }, deps })
    return Object.fromEntries(result.results.map((r: { id: string }) => [r.id, r]))
  }
  const signedOut = { phase: '0', outcome: 'live-but-not-signed-in', answered: [], keys: [], end: '4500', words: '' }
  const good = await ask([signedOut])
  assert.deepEqual(askedSteps, [['preseed', ['read', 'after:20000']]])
  assert.deepEqual(streamed, [pieces])
  assert.deepEqual([good.preseed.ok, good.live.ok], [true, true])
  assert.match((await ask([{ ...signedOut, outcome: 'live' }])).live.why, /above its live footer/)
  // A platform that gives no timed output cannot replay the wait: that is said, never passed.
  assert.match((await ask([signedOut], null)).live.why, /^could not run: this platform gives the check no timed output/)
})

test('a POSIX paint at a time holds what the stream held by then', () => {
  const chunks = [{ t: 500, end: 13 }, { t: 1_000, end: 1_500 }, { t: 10_900, end: 1_770 }]
  assert.equal(streamEnd(chunks, 4_000), 1_500)
  assert.equal(streamEnd(chunks, 20_000), 1_770)
  assert.equal(streamEnd(chunks, 100), 0)
})

test('a screen the block does not take is red with what the block saw, not green', () => {
  const row = { first: 'unrecognised', gate: '-', state: '-', enter: '-', named: 'unknown', live: '0', signedout: '0', words: 'Choose the text stile' }
  const v = screenVerdict('theme', row)
  assert.equal(v.ok, false)
  assert.match(v.why, /Choose the text stile/)
  // Its heading is there and its rows read otherwise: the block presses nothing, and the job says so.
  const trust = { ...row, first: 'answer', gate: 'trust', state: 'no', words: 'Trust this folder? No, exit Yes, and every folder below' }
  assert.deepEqual(screenVerdict('trust', trust), { ok: false, why: 'the gate block does not know the rows of the trust screen, so it presses nothing there; on screen: "Trust this folder? No, exit Yes, and every folder below"', plain: undefined })
  assert.deepEqual(screenVerdict('trust', { ...trust, state: 'yes', enter: 'second' }), { ok: true, why: 'the gate block would press Down, then Enter' })
  assert.equal(screenVerdict('trust', { ...trust, gate: 'bypass', state: 'yes', enter: 'second' }).ok, false)
})

// -- the account question, replayed -------------------------------------------------------------------------------

/** What the gate block does on the account screen recorded on a real Claude Code (test/fixtures/gate-paints.json). */
async function replayOf(blockText: string) {
  const dir = scratchDir('helper-check-replay-')
  return parseReplayOutput(await runTcl(tcl!, accountReplay(blockText, sources().paints), dir))
}
const ANSWERED = ['down', 'down', 'enter:account:2', 'up', 'enter:copy:0']

test('the account screen recorded on a real Claude Code gets Copy to <login> and continue, then Continue, from the gate block itself', { skip: !tcl && 'no expect or tclsh here', timeout: 120_000 }, async () => {
  const replays = await replayOf(block)
  // Alone, and under the end of an old chat that says "connecting", a word the block first takes as live.
  assert.deepEqual(replays.map((r: { replay: string }) => r.replay), ['alone', 'under-old-chat'])
  for (const r of replays) {
    assert.deepEqual(r.keys, ANSWERED, r.replay)
    assert.equal(r.outcome, 'live', r.replay)
    assert.deepEqual(r.answered, ['account', 'copy'], r.replay)
  }
  const account = replayVerdict('account', replays)
  assert.equal(account.ok, true, account.why)
  assert.match(account.why, /picks Copy to <login> and continue/)
  const copy = replayVerdict('copy', replays)
  assert.equal(copy.ok, true, copy.why)
  assert.match(copy.why, /confirms the copy with Continue/)
})

/** Faults planted in a copy of main's real gate block: what the account job and the copy job must say (null: a pass). */
const WANT = 'set want [expr {$gate eq "account" ? 2 : 0}]'
const ACCOUNT_FAULTS: [string, string, string, RegExp | null, RegExp][] = [
  ['Enter on Exit Claude Code', WANT, 'set want [expr {$gate eq "account" ? 0 : 0}]', /picks "Exit Claude Code" on the account screen/, /picks "Exit Claude Code" on the account screen/],
  ['Enter on Change login', WANT, 'set want [expr {$gate eq "account" ? 1 : 0}]', /picks "Change login" on the account screen/, /picks "Change login"/],
  ["Enter on Continue, and don't ask again", WANT, 'set want [expr {$gate eq "account" ? 3 : 0}]', /picks "Continue, and don't ask again" on the account screen/, /Continue, and don't ask again/],
  ['Enter on Go Back', WANT, 'set want [expr {$gate eq "account" ? 2 : 1}]', null, /picks "Go Back" on the screen that confirms the copy/],
  ['the account screen refused again', '{ hoai_answer account $expect_out(0,string) [hoai_lead] }', '{ hoai_refuse account $expect_out(0,string) }', /did not answer the account screen/, /did not answer the account screen/],
  ['the copy never confirmed', 'if {$gate eq "copy" && $led eq ""} { return unknown }', 'if {$gate eq "copy"} { return unknown }', null, /did not confirm the copy/],
]

// Its six replays take under a second on CI. Its bound stays under the runner's file deadline, so a hung replay
// fails this test by its own name.
test('a gate block that picks Exit Claude Code, Change login, Continue and don\'t ask again or Go Back, or answers nothing, fails the account or copy job by name', { skip: !tcl && 'no expect or tclsh here', timeout: 120_000 }, async () => {
  for (const [what, from, to, account, copy] of ACCOUNT_FAULTS) {
    assert.equal(block.split(from).length, 2, `${what}: planted exactly once`)
    const replays = await replayOf(block.replace(from, to))
    for (const [id, why] of [['account', account], ['copy', copy]] as const) {
      const v = replayVerdict(id, replays)
      if (why === null) {
        assert.equal(v.ok, true, `${what}: the ${id} job (${v.why})`)
        continue
      }
      assert.equal(v.ok, false, `${what}: the ${id} job`)
      assert.match(v.why, why, `${what}: the ${id} job`)
    }
  }
})

test('the account and copy verdicts pass only on Copy to <login> and continue, then Continue, and a live session, in every replay', () => {
  const good = { replay: 'alone', outcome: 'live', answered: ['account', 'copy'], keys: ANSWERED, words: '' }
  for (const id of ['account', 'copy'] as const) assert.equal(replayVerdict(id, [good, { ...good, replay: 'under-old-chat' }]).ok, true, id)
  // [what changes in the second replay, the account job's failure (null: it passes), the copy job's failure]
  const cases: [Record<string, unknown>, RegExp | null, RegExp][] = [
    [{ keys: ['enter:account:0'], outcome: 'exited-during-startup' }, /picks "Exit Claude Code" on the account screen, when it is replayed under an old chat/, /picks "Exit Claude Code"/],
    [{ keys: ['down', 'enter:account:1'], outcome: 'exited-during-startup' }, /picks "Change login" on the account screen/, /picks "Change login"/],
    // Claude Code goes on after this one, so the block sees a live session: the pick alone is the failure.
    [{ keys: ['down', 'down', 'down', 'enter:account:3'] }, /picks "Continue, and don't ask again" on the account screen/, /Continue, and don't ask again/],
    [{ keys: ['down', 'down', 'enter:account:2', 'enter:copy:1'], outcome: 'exited-during-startup' }, null, /picks "Go Back" on the screen that confirms the copy/],
    [{ keys: [...ANSWERED, 'live:enter'] }, null, /sent Enter into the live session after the account question/],
    [{ keys: ['enter:account:0', 'gone:down'], outcome: 'exited-during-startup' }, /picks "Exit Claude Code"/, /picks "Exit Claude Code"/],
    [{ keys: ['other:31'], outcome: 'gate-refused:account' }, /sent "1"/, /sent "1"/],
    [{ keys: ['down', 'down', 'enter:account:2', 'other:1b'] }, /sent the byte 0x1b/, /sent the byte 0x1b/],
    [{ keys: [], outcome: 'gate-refused:account', words: 'This session belongs to another account' }, /did not answer the account screen \(it ended gate-refused:account: "This session belongs/, /did not answer the account screen/],
    [{ keys: ['down', 'down', 'enter:account:2'], outcome: 'gate-unrecognised' }, null, /did not confirm the copy with Continue \(it ended gate-unrecognised\)/],
    [{ outcome: 'no-live-marker' }, null, /did not go live \(no-live-marker\)/],
    [{ outcome: 'error', words: 'invalid command name "x"' }, /^could not run: the gate block stopped on the recorded account screen/, /^could not run/],
  ]
  for (const [change, account, copy] of cases) {
    const replays = [good, { ...good, replay: 'under-old-chat', ...change }]
    for (const [id, why] of [['account', account], ['copy', copy]] as const) {
      const v = replayVerdict(id, replays)
      if (why === null) {
        assert.equal(v.ok, true, `${JSON.stringify(change)}: the ${id} job (${v.why})`)
        continue
      }
      assert.equal(v.ok, false, `${JSON.stringify(change)}: the ${id} job`)
      assert.match(v.why, why)
    }
  }
  for (const id of ['account', 'copy'] as const) assert.match(replayVerdict(id, []).why, /^could not run/)
})

test('the replay refuses a recording that is not the account screen it knows how to play', () => {
  const paints = JSON.parse(sources().paints)
  const changed = structuredClone(paints)
  changed.paints['account-2.1.352'].screen = changed.paints['account-2.1.352'].screen.replace('Exit Claude Code', 'Quit Claude Code')
  assert.throws(() => accountReplay(block, JSON.stringify(changed)), /recorded account screen/)
  const gone = structuredClone(paints)
  delete gone.paints['copy-confirm-2.1.352']
  assert.throws(() => accountReplay(block, JSON.stringify(gone)), /copy-confirm-2\.1\.352/)
})

test('the account and copy jobs, where their question is not brought up, fail on a wrong pick even when every word is there, and are never more than to confirm', async () => {
  const good = { replay: 'alone', outcome: 'live', answered: ['account', 'copy'], keys: ANSWERED, words: '' }
  const asked: string[] = []
  const run = (replays: unknown[], text: Buffer, tclFound: unknown = { file: 'tclsh', args: [] }) =>
    runCheck({ only: ['account', 'copy'], sources: sources(), claude: { version: '2.1.353', text }, tcl: tclFound, deps: { replay: async () => (asked.push('replay'), replays) } })
  const full = Buffer.from(fullText(), 'latin1')
  const pass = await run([good], full)
  // Right picks and every word found: still no pass, as no screen of this Claude Code was seen.
  assert.deepEqual([pass.code, pass.line], [3, 'Helper check on Claude Code 2.1.353: nothing failed, 2 of 2 to confirm. Changed Claude account, Taking the chat to the new account: this check did not bring it up on this computer, so nobody has seen whether the Helper still answers it.'])
  assert.deepEqual(pass.results.map((r: { why: string }) => r.why), ["its words are all in Claude Code's text, but it was not brought up here", "its words are all in Claude Code's text, but it was not brought up here"])
  // One replay for both jobs, and it starts no Claude Code, so it needs no login status: nothing else was asked.
  assert.deepEqual(asked, ['replay'])
  const wrong = await run([{ ...good, keys: ['down', 'down', 'down', 'enter:account:3'] }], full)
  assert.equal(wrong.code, 1)
  assert.match(wrong.results[0].why, /^the Helper picks "Continue, and don't ask again"/)
  assert.match(wrong.line, /^Helper check on Claude Code 2\.1\.353: 2 of 2 failed\. Changed Claude account: after you change the Claude account, your agents stop/)
  const back = await run([{ ...good, keys: ['down', 'down', 'enter:account:2', 'enter:copy:1'], outcome: 'exited-during-startup' }], full)
  assert.match(back.results[1].why, /^the Helper picks "Go Back"/)
  assert.match(back.line, /^Helper check on Claude Code 2\.1\.353: 1 of 2 failed, 1 to confirm\. Taking the chat to the new account: /)
  const unsure = await run([good], Buffer.from(fullText().replace('Change login', 'Switch login'), 'latin1'))
  assert.equal(unsure.code, 3)
  assert.match(unsure.results[0].why, /^"Change login" not found in Claude Code's text/)
  assert.match(unsure.line, /^Helper check on Claude Code 2\.1\.353: nothing failed, 2 of 2 to confirm\. Changed Claude account: only its words could be looked up here/)
  const goBack = await run([good], Buffer.from(fullText().replace('Go Back', 'Go On'), 'latin1'))
  assert.match(goBack.results[1].why, /^"Go Back" not found/)
  const both = await run([{ ...good, keys: ['enter:account:0'], outcome: 'exited-during-startup' }], Buffer.from(fullText().replace('Change login', 'Switch login'), 'latin1'))
  assert.equal(both.code, 1)
  assert.match(both.results[0].why, /^the Helper picks "Exit Claude Code"/)
  const noTcl = await run([good], full, null)
  assert.deepEqual([noTcl.code, noTcl.results[0].unrun], [1, true])
  assert.match(noTcl.results[0].why, /^could not run: no expect or tclsh here/)
})

// -- the print turns --------------------------------------------------------------------------------------

test('the launch flags pass only when Claude Code parsed every one and kept the pinned session', () => {
  const args = ['--dangerously-skip-permissions', '--dangerously-load-development-channels', 'server:bgos']
  const good = { args, created: { out: 'Not logged in · Please run /login\n', code: 1 }, resumed: { out: 'Not logged in · Please run /login\n', code: 1 }, recordsAfterCreate: 1, recordsAfterResume: 2 }
  assert.deepEqual(flagsVerdict(good), { ok: true, why: '' })
  const unknown = { ...good, created: { out: "error: unknown option '--dangerously-load-development-channels'\n", code: 1 } }
  assert.equal(flagsVerdict(unknown).ok, false)
  assert.match(flagsVerdict(unknown).why, /--dangerously-load-development-channels/)
  assert.equal(flagsVerdict({ ...good, recordsAfterCreate: 0 }).ok, false)
  assert.match(flagsVerdict({ ...good, recordsAfterResume: 1 }).why, /--resume/)
})

function record(error: string, text: string, at: number): string {
  return JSON.stringify({ type: 'assistant', isApiErrorMessage: true, error, timestamp: new Date(at).toISOString(), message: { model: '<synthetic>', content: [{ type: 'text', text }] } })
}

test('login expired passes only when the Helper\'s own readers find the login failure in what Claude Code wrote', async () => {
  const now = Date.now()
  const good = ['{"type":"user","message":{"content":"Reply with the word ok."}}', record('authentication_failed', 'Not logged in · Please run /login', now - 1000)].join('\n')
  assert.deepEqual(await loginExpiredVerdict(good, now), { ok: true, why: '' })
  const renamed = record('auth_failed', 'Not logged in · Please run /login', now - 1000)
  const v = await loginExpiredVerdict(renamed, now)
  assert.equal(v.ok, false)
  assert.match(v.why, /login failure/)
  assert.equal((await loginExpiredVerdict('', now)).ok, false)
})

/** The record Claude Code writes when Claude's API answers an expired login (measured on a made up login). */
function expiredRecord(at: number): string {
  const server = 'OAuth token has expired. Please obtain a new token or refresh your existing token.'
  return JSON.stringify({
    type: 'assistant', timestamp: new Date(at).toISOString(), isApiErrorMessage: true, error: 'authentication_failed',
    apiErrorParams: { own_words: 'Failed to authenticate.', server_message: server },
    message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: `Failed to authenticate. API Error: 401 ${server}` }] },
  })
}
/** The record Claude Code writes when Claude's API answers a used up five hour limit that resets at `resetsAtMs`. */
function limitRecord(at: number, resetsAtMs: number): string {
  const line = "You've hit your 5-hour limit \u00b7 resets 3:03am (UTC)"
  return JSON.stringify({
    type: 'assistant', timestamp: new Date(at).toISOString(), isApiErrorMessage: true, error: 'rate_limit',
    apiErrorParams: { rate_limit_info: { status: 'rejected', resetsAt: Math.round(resetsAtMs / 1000), rateLimitType: 'five_hour', overageStatus: 'rejected', isUsingOverage: false }, limit_kind: 'session', plan_limit_line: line },
    message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: line }] },
  })
}
const ASKED = ['POST /v1/messages']

test('login expired passes only on an expired login the stand in for Claude\'s API answered, read as such by both of the Helper\'s readers', async () => {
  const now = Date.now()
  const turn = { out: '', asked: ASKED, refused: [], transcript: expiredRecord(now - 1000), now, resetsAtMs: null }
  assert.deepEqual(await servedExpiredVerdict(turn), { ok: true, why: '' })
  // A signed out record is not an expired login: Claude Code asks nothing then, so the stand in was never asked.
  const signedOut = record('authentication_failed', 'Not logged in \u00b7 Please run /login', now - 1000)
  assert.match((await servedExpiredVerdict({ ...turn, asked: [], transcript: signedOut })).why, /^could not run: Claude Code never asked the stand in for Claude's API/)
  const renamed = { ...turn, transcript: expiredRecord(now - 1000).replace('"authentication_failed"', '"auth_failed"') }
  assert.match((await servedExpiredVerdict(renamed)).why, /login failure/)
  assert.match((await servedExpiredVerdict({ ...turn, transcript: '' })).why, /wrote no conversation/)
})

test('the usage limit record passes only when the Helper\'s watcher reads the limit, with the very reset time Claude\'s API gave', () => {
  const now = Date.now()
  const resetsAtMs = Math.round((now + 3_600_000) / 1000) * 1000
  const turn = { out: '', asked: ASKED, refused: ['api.anthropic.com:443'], transcript: limitRecord(now - 1000, resetsAtMs), now, resetsAtMs }
  assert.deepEqual(servedLimitVerdict(turn), { ok: true, why: '' })
  assert.match(servedLimitVerdict({ ...turn, transcript: limitRecord(now - 1000, resetsAtMs + 60_000) }).why, /reset time/)
  assert.match(servedLimitVerdict({ ...turn, transcript: expiredRecord(now - 1000) }).why, /found no usage limit .*authentication_failed/)
  assert.match(servedLimitVerdict({ ...turn, transcript: '' }).why, /found no usage limit/)
  assert.match(servedLimitVerdict({ ...turn, asked: [] }).why, /^could not run: Claude Code never asked the stand in/)
})

/** The prompt Claude Code writes before it asks Claude's API: a turn begins with it. */
function promptRecord(at: number): string {
  return JSON.stringify({ type: 'user', timestamp: new Date(at).toISOString(), message: { role: 'user', content: 'Reply with the word ok.' } })
}

test('a login change after a usage limit passes only when the agent\'s own connector finds the stop in what Claude Code wrote, dated after the prompt it refused', async () => {
  const now = Date.now()
  const resetsAtMs = Math.round((now + 3_600_000) / 1000) * 1000
  const refused = [promptRecord(now - 2000), limitRecord(now - 1000, resetsAtMs)].join('\n')
  const turn = { out: '', asked: ASKED, refused: [], transcript: refused, now, resetsAtMs }
  assert.deepEqual(await swapAfterLimitVerdict(turn), { ok: true, why: '' })
  // The connector knows the limit by its words. A record the watcher still reads (the usage limit job passes on it)
  // may hold no stop for the connector, and then a new login wakes nobody.
  const reworded = { ...turn, transcript: refused.replaceAll("You've hit your 5-hour limit", 'Request refused for now') }
  assert.notEqual(reworded.transcript, refused)
  assert.deepEqual(servedLimitVerdict(reworded), { ok: true, why: '' })
  assert.match((await swapAfterLimitVerdict(reworded)).why, /found no usage limit stop in what Claude Code wrote, so a login change after it would wake nobody/)
  // An answer after the record: the session got past the limit, so no stop is held.
  const answer = JSON.stringify({ type: 'assistant', timestamp: new Date(now - 500).toISOString(), message: { model: 'a-model', role: 'assistant', content: [{ type: 'text', text: 'ok' }] } })
  assert.match((await swapAfterLimitVerdict({ ...turn, transcript: [refused, answer].join('\n') })).why, /found no usage limit stop/)
  // A refusal dated before its own prompt reads as a turn that is still running: nobody would be woken.
  const backdated = [promptRecord(now - 500), limitRecord(now - 1000, resetsAtMs)].join('\n')
  assert.match((await swapAfterLimitVerdict({ ...turn, transcript: backdated })).why, /dated the usage limit before the prompt it refused/)
  // The prompt and its refusal in the same millisecond are still one refused turn.
  assert.deepEqual(await swapAfterLimitVerdict({ ...turn, transcript: [promptRecord(now - 1000), limitRecord(now - 1000, resetsAtMs)].join('\n') }), { ok: true, why: '' })
  // The newest prompt is the one the limit refused: an older one before it changes nothing.
  assert.match((await swapAfterLimitVerdict({ ...turn, transcript: [promptRecord(now - 9000), backdated].join('\n') })).why, /dated the usage limit before the prompt it refused/)
  // No prompt in what Claude Code wrote, and a turn the stand in was never asked for.
  assert.match((await swapAfterLimitVerdict({ ...turn, transcript: limitRecord(now - 1000, resetsAtMs) })).why, /wrote no prompt for the turn the usage limit refused/)
  assert.match((await swapAfterLimitVerdict({ ...turn, asked: [] })).why, /^could not run: Claude Code never asked the stand in/)
})

test('the newest prompt of the login change job is a prompt: a note of the CLI\'s own, a tool\'s result or a helper\'s task after the refusal is not one', async () => {
  const now = Date.now()
  const resetsAtMs = Math.round((now + 3_600_000) / 1000) * 1000
  const refused = [promptRecord(now - 2000), limitRecord(now - 1000, resetsAtMs)]
  const turn = { out: '', asked: ASKED, refused: [], transcript: '', now, resetsAtMs }
  const timestamp = new Date(now - 400).toISOString()
  const note = JSON.stringify({ type: 'user', isMeta: true, timestamp, message: { role: 'user', content: 'a note of the CLI\'s own' } })
  const toolResult = JSON.stringify({ type: 'user', timestamp, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'done' }] } })
  const helperTask = JSON.stringify({ type: 'user', isSidechain: true, timestamp, message: { role: 'user', content: 'a helper\'s task' } })
  for (const after of [note, toolResult, helperTask]) {
    assert.deepEqual(await swapAfterLimitVerdict({ ...turn, transcript: [...refused, after].join('\n') }), { ok: true, why: '' }, after)
  }
  // A prompt in parts is a prompt, and so is one written after the refusal: the stop then belongs to an older turn.
  const inParts = JSON.stringify({ type: 'user', timestamp, message: { role: 'user', content: [{ type: 'text', text: 'And now?' }] } })
  for (const after of [inParts, promptRecord(now - 400)]) {
    assert.match((await swapAfterLimitVerdict({ ...turn, transcript: [...refused, after].join('\n') })).why, /dated the usage limit before the prompt it refused/, after)
  }
})

test('the login change job reads the usage limit job\'s own turn: one refused turn is sent for both, and one that could not be sent fails both', async () => {
  const asked: string[] = []
  const now = Date.now()
  const resetsAtMs = Math.round((now + 3_600_000) / 1000) * 1000
  let limit: Record<string, unknown> | null = { out: '', asked: ASKED, refused: [], transcript: [promptRecord(now - 2000), limitRecord(now - 1000, resetsAtMs)].join('\n'), now, resetsAtMs }
  const deps = {
    status: async () => (asked.push('status'), SIGNED_OUT),
    served: async (kind: string) => {
      asked.push(`served:${kind}`)
      if (limit === null) throw new Error('the stand in did not start')
      return limit
    },
  }
  const run = (only: string[]) => runCheck({ only, sources: sources(), claude: { version: 'v', text: Buffer.from(fullText(), 'latin1') }, deps })
  const both = await run(['limit', 'swap'])
  assert.deepEqual(asked, ['status', 'served:limit'])
  assert.equal(both.line, 'Helper check on Claude Code v: nothing failed, 1 of 2 pass, 1 to confirm. Usage limit: this check did not bring it up on this computer, so nobody has seen whether the Helper still answers it.')
  // Asked for alone, it sends that one turn itself.
  asked.length = 0
  assert.equal((await run(['swap'])).line, 'Helper check on Claude Code v: pass, 1 of 1')
  assert.deepEqual(asked, ['status', 'served:limit'])
  // A turn the connector cannot wake after fails this job only: the watcher's read of the limit still passes.
  limit = { ...limit, transcript: limitRecord(now - 1000, resetsAtMs) }
  const unwoken = await run(['limit', 'swap'])
  assert.match(unwoken.results[1].why, /^Claude Code wrote no prompt/)
  assert.equal(unwoken.line, 'Helper check on Claude Code v: 1 of 2 failed, 1 to confirm. Usage limit and another account: an agent that stopped at its usage limit does not go on by itself after you change to another Claude account. Usage limit: this check did not bring it up on this computer, so nobody has seen whether the Helper still answers it.')
  // A turn that could not be sent is one failure for each job, and Claude Code is not started a second time for it.
  asked.length = 0
  limit = null
  const none = await run(['limit', 'swap'])
  assert.deepEqual(asked, ['status', 'served:limit'])
  assert.equal(none.line, 'Helper check on Claude Code v: 2 of 2 could not be checked. Usage limit, Usage limit and another account: the check itself could not try this here, which says nothing about your agents. The reason is in the full output.')
  // Signed in: no turn is sent for it either.
  asked.length = 0
  const inside = await runCheck({ only: ['swap'], sources: sources(), claude: { version: 'v', text: Buffer.from(fullText(), 'latin1') }, deps: { ...deps, status: async () => (asked.push('status'), { result: { read: true, signedIn: true }, json: '{"loggedIn": true, "authMethod": "claude.ai"}' }) } })
  assert.deepEqual(asked, ['status'])
  assert.match(inside.results[0].why, /read as signed in/)
})

/** CONNECT through a proxy; the first line of its answer. */
function connectThrough(proxy: string, target: string): Promise<string> {
  const { hostname, port } = new URL(proxy)
  return new Promise((resolvePromise, reject) => {
    const socket = connect(Number(port), hostname, () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`))
    let got = ''
    socket.on('data', (d) => (got += d.toString('latin1')))
    socket.on('end', () => resolvePromise(got.split('\r\n')[0]))
    socket.on('close', () => resolvePromise(got.split('\r\n')[0]))
    socket.on('error', reject)
  })
}

test('the stand in for Claude\'s API answers on this computer only, as Claude\'s API answers an expired login and a used up limit, and its proxy lets nothing out', async () => {
  const now = 1_900_000_000_000 // a made up clock, on a whole second
  const expired = await standIn('expired', { now: () => now })
  try {
    assert.match(expired.url, /^http:\/\/127\.0\.0\.1:\d+$/)
    assert.match(expired.proxy, /^http:\/\/127\.0\.0\.1:\d+$/)
    const answer = await fetch(`${expired.url}/v1/messages?beta=true`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })
    assert.equal(answer.status, 401)
    assert.match((await answer.json()).error.message, /^OAuth token has expired/)
    assert.equal((await fetch(`${expired.url}/api/oauth/profile`)).status, 404)
    assert.deepEqual(expired.asked, ['POST /v1/messages', 'GET /api/oauth/profile'])
    assert.match(await connectThrough(expired.proxy, 'api.anthropic.com:443'), /^HTTP\/1\.1 403/)
    assert.deepEqual(expired.refused, ['api.anthropic.com:443'])
    assert.equal(expired.resetsAtMs, null)
  } finally {
    await expired.close()
  }
  const limit = await standIn('limit', { now: () => now })
  try {
    const answer = await fetch(`${limit.url}/v1/messages`, { method: 'POST', body: '{}' })
    assert.equal(answer.status, 429)
    assert.equal(answer.headers.get('anthropic-ratelimit-unified-status'), 'rejected')
    assert.equal(answer.headers.get('anthropic-ratelimit-unified-representative-claim'), 'five_hour')
    assert.equal(Number(answer.headers.get('anthropic-ratelimit-unified-reset')) * 1000, limit.resetsAtMs)
    assert.equal(limit.resetsAtMs, now + 3_600_000)
    assert.equal((await answer.json()).error.type, 'rate_limit_error')
  } finally {
    await limit.close()
  }
  // Closed means closed: nothing listens there any more.
  await assert.rejects(fetch(`${limit.url}/v1/messages`, { method: 'POST', body: '{}' }))
})

test('the account read passes only on a read that answered and still carries the keys the Helper reads', () => {
  const keys = ['loggedIn', 'authMethod']
  const json = '{"loggedIn": false, "authMethod": "none", "apiProvider": "firstParty"}'
  assert.deepEqual(accountReadVerdict({ read: true, signedIn: false }, json, keys), { ok: true, why: '' })
  assert.equal(accountReadVerdict({ read: false }, json, keys).ok, false)
  assert.equal(accountReadVerdict({ read: true, signedIn: true }, json, keys).ok, false)
  assert.match(accountReadVerdict({ read: true, signedIn: false }, '{"loggedIn": true, "authMethod": "api_key"}', keys).why, /read as signed in/)
  const v = accountReadVerdict({ read: true, signedIn: false }, '{"signedIn": false, "authMethod": "none"}', keys)
  assert.equal(v.ok, false)
  assert.match(v.why, /loggedIn/)
})

// -- running Claude Code ------------------------------------------------------------------------------------

/** The only variables a throwaway run may carry, per platform. Anything else reaching it is a leak. */
const WIN_KEYS = [
  'APPDATA', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL', 'CLAUDE_CONFIG_DIR', 'ComSpec', 'CommonProgramFiles', 'DISABLE_AUTOUPDATER',
  'DISABLE_ERROR_REPORTING', 'DISABLE_TELEMETRY', 'HOME', 'LOCALAPPDATA', 'NUMBER_OF_PROCESSORS', 'OS', 'PATH', 'PATHEXT',
  'PROCESSOR_ARCHITECTURE', 'PSModulePath', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'SystemDrive',
  'SystemRoot', 'TEMP', 'TMP', 'USERPROFILE', 'windir',
]
const POSIX_KEYS = [
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL', 'CLAUDE_CONFIG_DIR', 'DISABLE_AUTOUPDATER', 'DISABLE_ERROR_REPORTING', 'DISABLE_TELEMETRY',
  'HOME', 'LANG', 'PATH', 'TERM', 'TMPDIR', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME',
]
/** What a turn sent to the stand in for Claude's API carries on top (Windows names are one case only). */
const servedKeys = (platform: string) =>
  ['ANTHROPIC_BASE_URL', 'CLAUDE_CODE_MAX_RETRIES', 'CLAUDE_CODE_OAUTH_TOKEN', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', ...(platform === 'win32' ? [] : ['http_proxy', 'https_proxy', 'no_proxy'])]
/** The Windows system folders, the only values a run takes from the shell that starts it. */
const WIN_SYSTEM: Record<string, string> = {
  SystemRoot: 'C:\\Windows', SystemDrive: 'C:', windir: 'C:\\Windows', ComSpec: 'C:\\Windows\\system32\\cmd.exe', PATHEXT: '.COM;.EXE;.BAT;.CMD',
  NUMBER_OF_PROCESSORS: '8', PROCESSOR_ARCHITECTURE: 'AMD64', OS: 'Windows_NT', ProgramData: 'C:\\ProgramData', ProgramFiles: 'C:\\Program Files',
  'ProgramFiles(x86)': 'C:\\Program Files (x86)', ProgramW6432: 'C:\\Program Files', CommonProgramFiles: 'C:\\Program Files\\Common Files',
  PSModulePath: 'C:\\Windows\\system32\\WindowsPowerShell\\v1.0\\Modules',
}
/** What the shell running the check may hold: keys, tokens, provider and proxy settings, and its own folders. */
const LEAKS: Record<string, string> = {
  ANTHROPIC_API_KEY: 'planted-api-key', ANTHROPIC_AUTH_TOKEN: 'planted-auth-token', ANTHROPIC_BASE_URL: 'https://planted-base.invalid',
  ANTHROPIC_MODEL: 'planted-model', ANTHROPIC_CUSTOM_HEADERS: 'planted-header', CLAUDE_CODE_OAUTH_TOKEN: 'planted-oauth',
  CLAUDE_CODE_USE_BEDROCK: 'planted-bedrock', CLAUDE_CODE_USE_VERTEX: 'planted-vertex', CLAUDE_CONFIG_DIR: 'D:\\planted\\claude-config',
  AWS_ACCESS_KEY_ID: 'planted-aws-id', AWS_SECRET_ACCESS_KEY: 'planted-aws-secret', AWS_PROFILE: 'planted-aws-profile',
  GOOGLE_APPLICATION_CREDENTIALS: 'D:\\planted\\gcloud.json', HTTPS_PROXY: 'http://planted-proxy.invalid:1', HTTP_PROXY: 'http://planted-proxy-b.invalid:1',
  NODE_OPTIONS: '--planted-node-option', APPDATA: 'D:\\planted\\AppData\\Roaming', LOCALAPPDATA: 'D:\\planted\\AppData\\Local',
  USERPROFILE: 'D:\\planted\\profile', HOME: '/planted/home', TEMP: 'D:\\planted\\temp', TMP: 'D:\\planted\\tmp', TMPDIR: '/planted/tmp',
  XDG_CONFIG_HOME: '/planted/xdg', Path: 'D:\\planted\\bin', PATH: '/planted/bin', TERM: 'planted-term', LANG: 'planted-lang',
}
const leaked = (env: Record<string, string>) => Object.entries(LEAKS).filter(([, v]) => Object.values(env).some((x) => String(x).includes(v))).map(([k]) => k)

test('a throwaway run gets only the named variables on Windows, macOS and Linux: no key, provider, proxy or folder of the person running it', () => {
  const t = { root: '/t', home: '/t/home', config: '/t/config', tmp: '/t/tmp', project: '/t/project' }
  const from = { ...WIN_SYSTEM, ...LEAKS }
  const win = cleanEnv({ t, claudeDir: 'C:\\c', platform: 'win32', from })
  assert.deepEqual(Object.keys(win).sort(), [...WIN_KEYS].sort())
  for (const name of Object.keys(WIN_SYSTEM)) assert.equal(win[name], WIN_SYSTEM[name], name)
  assert.deepEqual(leaked(win), [])
  assert.equal(win.APPDATA, '/t/home\\AppData\\Roaming')
  assert.equal(win.USERPROFILE, '/t/home')
  assert.equal(win.CLAUDE_CONFIG_DIR, '/t/config')
  assert.ok(win.PATH.startsWith('C:\\c;'))
  for (const platform of ['linux', 'darwin']) {
    const env = cleanEnv({ t, claudeDir: '/opt/claude', platform, from })
    assert.deepEqual(Object.keys(env).sort(), [...POSIX_KEYS].sort(), platform)
    assert.deepEqual(leaked(env), [], platform)
    assert.equal(env.HOME, '/t/home')
    assert.equal(env.CLAUDE_CONFIG_DIR, '/t/config')
    assert.equal(env.DISABLE_AUTOUPDATER, '1')
    assert.ok(env.PATH.startsWith('/opt/claude:'))
  }
})

/** The command's own wiring, with every Claude Code start recorded instead of run. */
const STAND_IN_RESET = Math.round((Date.now() + 3_600_000) / 1000) * 1000
function recordingDeps(
  platform: string,
  login: Record<string, unknown> = { read: true, signedIn: false },
  { json = '{"loggedIn": false, "authMethod": "none"}', version = '2.1.352 (Claude Code)' } = {},
) {
  const seen: { what: string; env: Record<string, string> }[] = []
  const calls: string[] = []
  const run = {
    ...claudeRun,
    claudeVersion: async (_c: string, env: Record<string, string>) => (seen.push({ what: 'version', env }), '2.1.352'),
    paint: async (p: { env: Record<string, string> }) => {
      seen.push({ what: 'paint', env: p.env })
      calls.push('paint')
      return { screens: ['x'], stop: null }
    },
    printTurn: async (p: { env: Record<string, string> }) => {
      seen.push({ what: 'print', env: p.env })
      calls.push('print')
      return { out: '', code: 1, timedOut: false }
    },
    execCollect: async (_f: string, args: string[], o: { env: Record<string, string> }) => {
      seen.push({ what: 'exec', env: o.env })
      if (args[0] === '--version') return { code: 0, stdout: `${version}\n`, stderr: '', timedOut: false }
      calls.push(args.join(' '))
      return { code: 1, stdout: json, stderr: '', timedOut: false }
    },
    runTcl: async (_t: unknown, _s: string, _d: string, env: Record<string, string>) => (seen.push({ what: 'tcl', env }), ''),
    sessionText: (t: { root: string }) =>
      /served-expired/.test(t.root) ? expiredRecord(Date.now() - 1000) : /served-limit/.test(t.root) ? limitRecord(Date.now() - 1000, STAND_IN_RESET) : '',
    standIn: async (kind: string) => {
      seen.push({ what: `standIn:${kind}`, env: {} })
      return { url: 'http://127.0.0.1:1', proxy: 'http://127.0.0.1:2', asked: ASKED, refused: [], resetsAtMs: kind === 'limit' ? STAND_IN_RESET : null, close: async () => {} }
    },
  }
  const deps = claudeDeps({
    run,
    command: platform === 'win32' ? 'C:\\c\\claude.exe' : '/opt/c/claude',
    platform,
    base: scratchDir('helper-check-deps-'),
    made: [],
    tcl: { file: 'tclsh', args: [] },
    sources: sources(),
    hoai: { launchArgsFor: () => ['--dangerously-skip-permissions'], sessionArgsFor: (id: string, resume: boolean) => (resume ? ['--resume', id] : ['--session-id', id]) },
    preseed: (o: { configDir: string; env: Record<string, string> }) => {
      seen.push({ what: 'preseed', env: o.env })
      writeFileSync(join(o.configDir, 'settings.json'), '{"skipDangerousModePermissionPrompt": true}\n')
    },
    signedIn: async (env: Record<string, string>) => {
      seen.push({ what: 'signedIn', env })
      calls.push('signedIn')
      return login
    },
  })
  return { deps, seen, calls }
}

test('no Claude Code this check starts fetches its plugin shop on its own: the switch that stops it is on for every start, the painted ones too', async () => {
  // Without it a pre-seeded start calls downloads.claude.ai and runs git over ssh to github.com, which no proxy sees.
  const SWITCH = 'CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL'
  const t = { root: '/t', home: '/t/home', config: '/t/config', tmp: '/t/tmp', project: '/t/project' }
  for (const platform of ['win32', 'linux', 'darwin']) assert.equal(cleanEnv({ t, claudeDir: '/opt/claude', platform, from: {} })[SWITCH], '1', platform)
  const { deps, seen } = recordingDeps('linux')
  await deps.version()
  await deps.status()
  for (const scene of ['first-run', 'trust', 'bypass', 'preseed']) await deps.paint(scene, ['read'], {})
  await deps.printTurns()
  await deps.served('expired')
  await deps.served('limit')
  const starts = seen.filter(({ what }) => !what.startsWith('standIn'))
  assert.equal(starts.filter(({ what }) => what === 'paint').length, 4)
  assert.deepEqual(starts.filter(({ env }) => env[SWITCH] !== '1').map(({ what }) => what), [])
})

test('every Claude Code the command starts gets only the named variables, whatever the shell running it holds', async () => {
  const planted: Record<string, string> = {
    ANTHROPIC_API_KEY: 'planted-api-key', ANTHROPIC_BASE_URL: 'https://planted-base.invalid', CLAUDE_CODE_OAUTH_TOKEN: 'planted-oauth',
    AWS_SECRET_ACCESS_KEY: 'planted-aws-secret', HTTPS_PROXY: 'http://planted-proxy.invalid:1', APPDATA: 'D:\\planted\\AppData\\Roaming',
  }
  const saved = Object.fromEntries(Object.keys(planted).map((k) => [k, process.env[k]]))
  Object.assign(process.env, planted)
  try {
    for (const platform of ['win32', 'linux']) {
      const { deps, seen } = recordingDeps(platform)
      await deps.version()
      await deps.status()
      // On Windows the weekly run paints nothing (see the test below): there is no paint to call.
      if (platform !== 'win32') {
        await deps.paint('trust', ['read'], {})
        await deps.paint('bypass', ['read'], {})
      }
      await deps.gate(['x'])
      await deps.replay()
      await deps.stream([{ t: 0, text: 'x' }])
      await deps.printTurns()
      const plain = seen.length
      await deps.served('expired')
      await deps.served('limit')
      const painted = platform === 'win32' ? [] : ['paint']
      assert.deepEqual([...new Set(seen.map((s) => s.what))].sort(), ['exec', ...painted, 'preseed', 'print', 'signedIn', 'standIn:expired', 'standIn:limit', 'tcl', 'version'])
      const allowed = platform === 'win32' ? WIN_KEYS : POSIX_KEYS
      // A turn sent to the stand in also gets its address, the made up login and the proxy that lets nothing out.
      const servedTurns = seen.slice(plain).filter((s) => s.what === 'print')
      assert.equal(servedTurns.length, 2)
      for (const { env } of servedTurns) {
        assert.deepEqual(Object.keys(env).filter((k) => !allowed.includes(k)).sort(), servedKeys(platform))
        assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:1')
        for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', ...(platform === 'win32' ? [] : ['https_proxy', 'http_proxy'])]) assert.equal(env[k], 'http://127.0.0.1:2')
        // Only this computer skips the refusing proxy. A wider value ('*', a domain, a list with api.anthropic.com in
        // it) would let the made up login go straight out.
        for (const k of ['NO_PROXY', ...(platform === 'win32' ? [] : ['no_proxy'])]) assert.equal(env[k], '127.0.0.1,localhost', `${platform} ${k}`)
        assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, 'made-up-by-the-helper-check')
      }
      for (const { what, env } of seen.slice(0, plain)) {
        for (const key of Object.keys(env)) assert.ok(allowed.includes(key), `${platform} ${what} passes ${key}`)
      }
      for (const { what, env } of seen) {
        for (const value of Object.values(planted)) assert.ok(!Object.values(env).some((x) => String(x).includes(value)), `${platform} ${what} passes ${value}`)
      }
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test('the print turns read the login status of their own folder first, and send nothing unless it reads signed out', async () => {
  const status = 'auth status --json'
  const out = recordingDeps('linux')
  await out.deps.printTurns()
  assert.deepEqual(out.calls, ['signedIn', status, 'print', 'print'])
  const inside = recordingDeps('linux', { read: true, signedIn: true })
  await assert.rejects(inside.deps.printTurns(), /signed in/)
  const key = recordingDeps('linux', { read: true, signedIn: false }, { json: '{"loggedIn": true, "authMethod": "api_key_helper"}' })
  await assert.rejects(key.deps.printTurns(), /signed in/)
  const unknown = recordingDeps('linux', { read: false })
  await assert.rejects(unknown.deps.printTurns(), /could not be read/)
  for (const run of [inside, key, unknown]) assert.ok(!run.calls.includes('print'), run.calls.join(', '))
  // The turns sent to the stand in for Claude's API read their own folder first too: the made up login is no
  // reason to send anything from a folder that has a login of its own.
  for (const run of [recordingDeps('linux', { read: true, signedIn: true }), recordingDeps('linux', { read: false })]) {
    await assert.rejects(run.deps.served('expired'), /signed in|could not be read/)
    assert.ok(!run.calls.includes('print') && !run.seen.some((x: { what: string }) => x.what.startsWith('standIn')), run.calls.join(', '))
  }
})

test('a Claude Code too old to be asked safely for its login status is not asked, and gets no print turn', async () => {
  // The Helper's own read answers "signed out" there without asking: older releases can break a shared login.
  const old = recordingDeps('linux', { read: true, signedIn: false }, { version: '2.1.316 (Claude Code)' })
  assert.equal((await old.deps.status()).json, '')
  await assert.rejects(old.deps.printTurns(), /could not be read/)
  assert.deepEqual(old.calls, ['signedIn', 'signedIn'])
})

test('the POSIX paint runs claude under script in a 120 by 45 terminal, each argument quoted', () => {
  const linux = scriptArgv({ platform: 'linux', claude: '/opt/claude', args: ['--x', "it's"] })
  assert.equal(linux[0], 'script')
  assert.deepEqual(linux.slice(1, 3), ['-qfec', "stty cols 120 rows 45 2>/dev/null; exec '/opt/claude' '--x' 'it'\\''s'"])
  assert.equal(linux.at(-1), '/dev/null')
  const mac = scriptArgv({ platform: 'darwin', claude: '/opt/claude', args: ['--x'] })
  assert.deepEqual(mac.slice(0, 3), ['script', '-q', '/dev/null'])
  assert.ok(mac.includes('/opt/claude'))
})

// -- the whole check, on fakes ---------------------------------------------------------------------------------

/** Deps whose stand in for Claude's API answered each turn as it should: the usage limit's record is read. */
function servedWell() {
  const now = Date.now()
  const resetsAtMs = Math.round((now + 3_600_000) / 1000) * 1000
  const turns: Record<string, unknown> = {
    expired: { out: '', asked: ASKED, refused: [], transcript: expiredRecord(now - 1000), now, resetsAtMs: null },
    limit: { out: '', asked: ASKED, refused: [], transcript: limitRecord(now - 1000, resetsAtMs), now, resetsAtMs },
  }
  return { status: async () => SIGNED_OUT, served: async (kind: string) => turns[kind] }
}

test('runCheck runs only the jobs asked for, and a job whose question is not brought up is at best to confirm, apart from a failure', async () => {
  const text = Buffer.from(fullText().replace('Stop and wait for limit to reset', 'Stop and wait'), 'latin1')
  const result = await runCheck({ only: ['limit', 'resume'], sources: sources(), claude: { version: '2.1.352', text }, deps: servedWell() })
  assert.equal(result.code, 3)
  assert.equal(result.line, 'Helper check on Claude Code 2.1.352: nothing failed, 2 of 2 to confirm. Old chats: this check did not bring it up on this computer, so nobody has seen whether the Helper still answers it. Usage limit: only its words could be looked up here, and not all of them were found, so it is not proven.')
  const limit = result.results.find((r: { id: string }) => r.id === 'limit')
  assert.deepEqual([limit.ok, limit.confirm], [false, true])
  assert.equal(limit.why, '"Stop and wait for limit to reset" not found in Claude Code\'s text; may still be painted, confirm on a real screen')
  const green = await runCheck({ only: ['limit'], sources: sources(), claude: { version: '2.1.352', text: Buffer.from(fullText(), 'latin1') }, deps: servedWell() })
  assert.deepEqual([green.code, green.line], [3, 'Helper check on Claude Code 2.1.352: nothing failed, 1 of 1 to confirm. Usage limit: this check did not bring it up on this computer, so nobody has seen whether the Helper still answers it.'])
  // So is a words job with every word found.
  const found = await runCheck({ only: ['channels'], sources: sources(), claude: { version: '2.1.352', text: Buffer.from(fullText(), 'latin1') }, deps: servedWell() })
  assert.deepEqual([found.code, found.results[0].confirm, found.results[0].why], [3, true, "its words are all in Claude Code's text, but it was not brought up here"])
  // A real failure next to it still makes the run a failure.
  const both = await runCheck({ only: ['limit', 'theme'], sources: sources(), claude: { version: '2.1.352', text }, tcl: null, deps: servedWell() })
  assert.equal(both.code, 1)
  assert.equal(both.line, 'Helper check on Claude Code 2.1.352: 1 of 2 could not be checked, 1 to confirm. First setup: the program expect is missing on this computer. Install it, then run this again. Usage limit: only its words could be looked up here, and not all of them were found, so it is not proven.')
})

test('a job that could not run is said with its reason and fails the run, never a pass', async () => {
  const result = await runCheck({ only: ['theme'], sources: sources(), claude: { version: '2.1.352', text: Buffer.alloc(0) }, tcl: null })
  assert.equal(result.code, 1)
  assert.match(result.results[0].why, /^could not run: /)
  assert.match(result.line, /^Helper check on Claude Code 2\.1\.352: 1 of 1 could not be checked\. First setup: /)
})

test('the login expired and usage limit jobs each send one turn to the stand in, only once the login status reads signed out, and the limit job needs its record and its words', async () => {
  const asked: string[] = []
  const well = servedWell()
  const turns: Record<string, any> = { expired: await well.served('expired'), limit: await well.served('limit') }
  let status: unknown = SIGNED_OUT
  const deps = {
    status: async () => (asked.push('status'), status),
    served: async (kind: string) => (asked.push(`served:${kind}`), turns[kind]),
    printTurns: async () => {
      throw new Error('the login expired job sends no signed out turn')
    },
  }
  const run = () => runCheck({ only: ['limit', 'expired'], sources: sources(), claude: { version: 'v', text: Buffer.from(fullText(), 'latin1') }, deps })
  const result = await run()
  assert.deepEqual(asked, ['status', 'served:expired', 'served:limit'])
  assert.equal(result.line, 'Helper check on Claude Code v: nothing failed, 1 of 2 pass, 1 to confirm. Usage limit: this check did not bring it up on this computer, so nobody has seen whether the Helper still answers it.')
  // A limit record the watcher does not read fails the job, whatever its words say.
  turns.limit = { ...turns.limit, transcript: '' }
  const unread = await run()
  assert.match(unread.results[0].why, /^the Helper's watcher found no usage limit/)
  assert.match(unread.line, /^Helper check on Claude Code v: 1 of 2 failed, 1 pass\. Usage limit: an agent that stopped/)
  // Signed in: no turn goes to the stand in.
  asked.length = 0
  status = { result: { read: true, signedIn: true }, json: '{"loggedIn": true, "authMethod": "claude.ai"}' }
  const inside = await run()
  assert.deepEqual(asked, ['status'])
  for (const r of inside.results) assert.match(r.why, /read as signed in/)
})

test('a failed job never prints the user\'s folders: the home folder and the user name in what it quotes are masked', async () => {
  const privacy = { home: 'C:\\Users\\Alice.Smith', user: 'Alice.Smith' }
  assert.equal(maskPrivate('Do you trust the files in C:\\Users\\Alice.Smith\\AppData\\Local\\Temp\\hc-1\\project?', privacy), 'Do you trust the files in ~\\AppData\\Local\\Temp\\hc-1\\project?')
  // Another slash or case, a short name, a cut path, another user's folder, the name alone.
  assert.equal(maskPrivate('c:/users/alice.smith/x', privacy), '~/x')
  assert.equal(maskPrivate('C:\\Users\\ALICES~1\\AppData and /Users/bob/x and /home/carol', privacy), 'C:\\Users\\<user>\\AppData and /Users/<user>/x and /home/<user>')
  assert.equal(maskPrivate('signed in as alice.smith, folder Alice.Smiths', privacy), 'signed in as <user>, folder Alice.Smiths')
  assert.equal(maskPrivate('nothing private here', privacy), 'nothing private here')
  // A name too short to mask safely is left as it is; its folder still is not.
  assert.equal(maskPrivate('a C:\\Users\\a\\x', { home: 'C:\\Users\\a', user: 'a' }), 'a ~\\x')
  // The check masks every reason it prints, with the home folder and the user name of this computer.
  const row = { first: 'unrecognised', gate: '', words: 'Do you trust the files in C:\\Users\\Alice.Smith\\AppData\\Local\\Temp\\hc-1\\project?' }
  const result = await runCheck({
    only: ['trust'], sources: sources(), claude: { version: 'v', text: Buffer.alloc(0) }, tcl: { file: 'tclsh', args: [] },
    deps: { privacy, status: async () => SIGNED_OUT, paint: async () => ({ screens: ['x'], stop: null, left: null }), gate: async () => [row] },
  })
  assert.match(result.results[0].why, /~\\AppData\\Local\\Temp\\hc-1\\project/)
  assert.doesNotMatch(JSON.stringify(result), /Alice/i)
  const { deps } = recordingDeps('win32')
  assert.deepEqual(deps.privacy, { home: homedir(), user: userInfo().username })
})

// -- the login status comes first -------------------------------------------------------------------------

test('the login status is read first, and nothing starts Claude Code unless a throwaway folder reads signed out', async () => {
  const order: string[] = []
  const deps = (status: unknown) => ({
    status: async () => (order.push('status'), status),
    paint: async (name: string) => (order.push(`paint:${name}`), { screens: [], stop: 'x' }),
    gate: async () => [],
    printTurns: async () => {
      order.push('print')
      throw new Error('x')
    },
  })
  const run = (status: unknown) => runCheck({ sources: sources(), claude: { version: 'v', text: Buffer.alloc(0) }, tcl: { file: 'tclsh', args: [] }, deps: deps(status) })
  await run(SIGNED_OUT)
  assert.equal(order[0], 'status')
  assert.ok(order.includes('print') && order.some((o) => o.startsWith('paint:')))
  const starts = ['theme', 'login', 'trust', 'bypass', 'live', 'preseed', 'flags', 'expired']
  for (const [status, why] of [
    [{ result: { read: true, signedIn: true }, json: '{"loggedIn": true, "authMethod": "claude.ai"}' }, /read as signed in/],
    // The Helper's own read knows subscription logins only: a key, a key helper or a provider must stop it too.
    [{ result: { read: true, signedIn: false }, json: '{"loggedIn": true, "authMethod": "api_key_helper"}' }, /read as signed in/],
    [{ result: { read: true, signedIn: false }, json: '' }, /could not be read/],
    [{ result: { read: false }, json: '' }, /could not be read/],
  ] as const) {
    order.length = 0
    const result = await run(status)
    assert.deepEqual(order, ['status'])
    for (const id of starts) assert.match(result.results.find((r: { id: string }) => r.id === id).why, why, id)
    assert.equal(result.results.find((r: { id: string }) => r.id === 'status').ok, false)
  }
})

// -- the one key, and only the program this check started --------------------------------------------------

const THEME_SCREEN = " Let's get started.\r\n\r\n Choose the text style that looks best with your terminal\r\n\r\n > 1. Dark mode\r\n   2. Light mode\r\n"
const LOGIN_SCREEN = ' Select login method:\r\n\r\n > 1. Claude account with subscription\r\n   2. Anthropic Console account\r\n'
const TRUST_SCREEN = ' Quick safety check: Is this a project you trust?\r\n > 1. No, exit\r\n   2. Yes, I trust this folder\r\n'
const BYPASS_SCREEN = ' WARNING: Claude Code running in Bypass Permissions mode\r\n > 1. No, exit\r\n   2. Yes, I accept\r\n'

/** Names a screen the way the block's first rules do (the block's own Tcl names real ones in the test above). */
async function fakeGate(screens: string[]) {
  return screens.map((s) =>
    /Select login method/.test(s) ? { first: 'refuse', gate: 'login', words: s } :
    /Choose the text style/.test(s) ? { first: 'refuse', gate: 'theme', words: s } :
    /trust/.test(s) ? { first: 'answer', gate: 'trust', state: 'yes', enter: 'second', words: s } :
    /Bypass/.test(s) ? { first: 'answer', gate: 'bypass', state: 'yes', enter: 'second', words: s } :
    { first: 'live', gate: '-', live: '1', signedout: '1', words: s })
}

type Who = { state: string; code?: number | null; name?: string }

/** A started program on fakes: it shows `shows` in turn, the next one after each key, and logs every touch. */
function fakeProc(shows: string[], opts: { who?: Who; afterFirstRead?: Who } = {}) {
  const log: string[] = []
  let at = 0
  let who: Who = opts.who ?? { state: 'ours' }
  return {
    log,
    async who() {
      return who
    },
    async read() {
      log.push(`read:${at}`)
      if (opts.afterFirstRead) who = opts.afterFirstRead
      return { text: shows[at] }
    },
    async readBy(ms: number) {
      log.push(`readBy:${ms}`)
      return { text: shows[at] }
    },
    async readAt(ms: number) {
      log.push(`readAt:${ms}`)
      return { text: shows[at] }
    },
    async press(screen: { text: string }) {
      log.push(`press:${screen.text === THEME_SCREEN ? 'theme' : screen.text}`)
      at += 1
      return { sent: true, why: 'sent' }
    },
    async stop() {
      log.push('stop')
      who = { state: 'exited', code: null }
      return { stopped: true }
    },
    async close() {
      log.push('close')
    },
  }
}
const yes = async () => ({ ok: true, why: '' })

test('a program that exits at start is reported with its exit code, and nothing reads, presses or stops it', async () => {
  const proc = fakeProc([THEME_SCREEN], { who: { state: 'exited', code: 3 } })
  const out = await runSteps({ steps: ['read', 'enter', 'read'], approve: yes, proc })
  assert.deepEqual(out.screens, [])
  assert.equal(out.stop, 'claude exited at start (exit code 3)')
  assert.deepEqual(proc.log, ['close'])
})

test('a process number that now belongs to another program gets no read, key or stop', async () => {
  const proc = fakeProc([THEME_SCREEN, LOGIN_SCREEN], { afterFirstRead: { state: 'other', name: 'notepad' } })
  const out = await runSteps({ steps: ['read', 'enter', 'read'], approve: yes, proc })
  assert.deepEqual(proc.log, ['read:0', 'close'])
  assert.match(out.stop, /^claude exited at start/)
  assert.match(out.stop, /another program \(notepad\)/)
})

test('a program that is still ours is stopped once, at the end', async () => {
  const proc = fakeProc([THEME_SCREEN, LOGIN_SCREEN])
  const out = await runSteps({ steps: ['read', 'enter', 'read'], approve: yes, proc })
  assert.deepEqual(proc.log, ['read:0', 'press:theme', 'read:1', 'stop', 'close'])
  assert.deepEqual(out, { screens: [THEME_SCREEN, LOGIN_SCREEN], stop: null, started: null, timeline: null, left: null })
  const broken = fakeProc([THEME_SCREEN])
  await assert.rejects(runSteps({ steps: ['read', 'tab'], approve: yes, proc: broken }), /no step "tab"/)
  assert.deepEqual(broken.log, ['read:0', 'stop', 'close'])
})

test('no key without a screen check that says yes, and none on a screen that changed', async () => {
  const none = fakeProc([THEME_SCREEN, LOGIN_SCREEN])
  const out = await runSteps({ steps: ['read', 'enter', 'read'], proc: none })
  assert.deepEqual(none.log, ['read:0', 'stop', 'close'])
  assert.match(out.stop, /pressed nothing/)
  const no = fakeProc([THEME_SCREEN, LOGIN_SCREEN])
  const refused = await runSteps({ steps: ['read', 'enter', 'read'], approve: async () => ({ ok: false, why: 'not that one' }), proc: no })
  assert.deepEqual([no.log, refused.stop], [['read:0', 'stop', 'close'], 'not that one'])
  const moved = fakeProc([THEME_SCREEN, LOGIN_SCREEN])
  moved.press = async () => ({ sent: false, why: 'screen_changed' })
  const changed = await runSteps({ steps: ['read', 'enter', 'read'], approve: yes, proc: moved })
  assert.equal(changed.stop, 'no key was pressed: screen_changed')
})

test('a stop that does nothing is a failure, never silence: the program must be gone after it', async () => {
  // It answers nothing and the program still runs: said, with what the check knows of it.
  const deaf = fakeProc([THEME_SCREEN])
  deaf.stop = async () => (deaf.log.push('stop'), undefined as any)
  const out = await runSteps({ steps: ['read'], approve: yes, proc: deaf, stopWaitMs: 300 })
  assert.match(out.left, /still runs after the check stopped it/)
  assert.deepEqual(deaf.log, ['read:0', 'stop', 'close'])
  // It says it stopped, and the program still runs: the program decides, not the answer.
  const liar = fakeProc([THEME_SCREEN])
  liar.stop = async () => (liar.log.push('stop'), { stopped: true })
  assert.match((await runSteps({ steps: ['read'], approve: yes, proc: liar, stopWaitMs: 300 })).left, /still runs after the check stopped it/)
  // Nobody can say whether it still runs (the keeper stopped answering): not a pass either.
  const lost = fakeProc([THEME_SCREEN], { afterFirstRead: { state: 'unknown', why: 'the keeper did not answer in time' } as Who })
  const unsure = await runSteps({ steps: ['read'], approve: yes, proc: lost, stopWaitMs: 300 })
  assert.match(unsure.left, /could not make sure the program it started has ended \(the keeper did not answer in time\)/)
  // A stop that worked, or a program already gone: nothing left.
  assert.equal((await runSteps({ steps: ['read'], approve: yes, proc: fakeProc([THEME_SCREEN]) })).left, null)
  assert.equal((await runSteps({ steps: ['read'], approve: yes, proc: fakeProc([THEME_SCREEN], { who: { state: 'exited', code: 0 } }) })).left, null)
})

test('a paint whose program could not be stopped fails each job it painted for, whatever the screens said', async () => {
  const result = await runCheck({
    only: ['trust'],
    sources: sources(),
    claude: { version: '2.1.353', text: Buffer.alloc(0) },
    tcl: { file: 'tclsh', args: [] },
    deps: { status: async () => SIGNED_OUT, paint: async () => ({ screens: [TRUST_SCREEN], stop: null, timeline: null, left: 'it still runs after the check stopped it', started: { pid: 4321, start: '1' } }), gate: fakeGate },
  })
  assert.equal(result.code, 1)
  assert.equal(result.results[0].why, 'the check could not stop the Claude Code it started (process 4321): it still runs after the check stopped it')
  assert.equal(result.line, 'Helper check on Claude Code 2.1.353: 1 of 1 failed. New folder: a Claude Code the check started could not be stopped and still runs on that computer (process 4321). It touches no agent; whoever runs the check can end it.')
})

test("a Claude Code that closes by itself as soon as it is started is the check's trouble: not checked, never a failure of the Helper", async () => {
  const result = await runCheck({
    only: ['trust'],
    sources: sources(),
    claude: { version: '2.1.353', text: Buffer.alloc(0) },
    tcl: { file: 'tclsh', args: [] },
    deps: { status: async () => SIGNED_OUT, paint: async () => ({ screens: [], stop: 'claude exited at start (exit code 1)', timeline: null, left: null, started: { pid: 4321, start: '1' } }), gate: fakeGate },
  })
  assert.deepEqual([result.results[0].ok, result.results[0].unrun, result.results[0].why], [false, true, 'could not run: claude exited at start (exit code 1)'])
  assert.equal(result.code, 1)
  assert.equal(result.line, 'Helper check on Claude Code 2.1.353: 1 of 1 could not be checked. New folder: Claude Code closed by itself as soon as the check started it (exit code 1).')
})

/** runCheck with every paint on a fake program per scene; the gate names the screens as the block does. */
async function paintOnFakes(only: string[], shows: Record<string, string[]>) {
  const procs: Record<string, ReturnType<typeof fakeProc>> = {}
  const asked: Record<string, string[]> = {}
  const result = await runCheck({
    only,
    sources: sources(),
    claude: { version: '2.1.352', text: Buffer.alloc(0) },
    tcl: { file: 'tclsh', args: [] },
    deps: {
      status: async () => SIGNED_OUT,
      paint: async (name: string, steps: string[], o: { approve?: (s: string) => Promise<{ ok: boolean; why: string }> }) => {
        asked[name] = steps
        procs[name] = fakeProc(shows[name])
        return runSteps({ steps, approve: o?.approve, proc: procs[name] })
      },
      gate: fakeGate,
    },
  })
  return { result, procs, asked }
}

test('a first screen that is the login screen gets no key: the check stops there and says so', async () => {
  const { result, procs } = await paintOnFakes(['theme', 'login'], { 'first-run': [LOGIN_SCREEN, LOGIN_SCREEN] })
  assert.deepEqual(procs['first-run'].log, ['read:0', 'stop', 'close'])
  const why = (id: string) => result.results.find((r: { id: string }) => r.id === id)
  assert.equal(why('theme').ok, false)
  assert.equal(why('login').ok, false)
  assert.match(why('login').why, /pressed nothing: the first screen is not the theme picker \(the gate block took it as the login screen/)
  const theme = await paintOnFakes(['theme', 'login'], { 'first-run': [THEME_SCREEN, LOGIN_SCREEN] })
  assert.deepEqual(theme.procs['first-run'].log, ['read:0', 'press:theme', 'read:1', 'stop', 'close'])
  assert.deepEqual(theme.result.results.map((r: { ok: boolean }) => r.ok), [true, true])
})

test('the paints with no login press nothing beyond their one Enter on the first run theme picker', async () => {
  const live = ' > \r\n bypass permissions on\r\n Not logged in\r\n'
  const { procs, asked } = await paintOnFakes(['theme', 'login', 'trust', 'bypass', 'live', 'preseed'], {
    'first-run': [THEME_SCREEN, LOGIN_SCREEN],
    trust: [TRUST_SCREEN, LOGIN_SCREEN],
    bypass: [BYPASS_SCREEN, LOGIN_SCREEN],
    preseed: [live, live],
  })
  assert.deepEqual(Object.keys(asked).sort(), ['bypass', 'first-run', 'preseed', 'trust'])
  const keySteps = Object.entries(asked).flatMap(([name, steps]) => steps.filter((s) => s !== 'read' && !/^(?:by|after):\d+$/.test(s)).map((s) => `${name}:${s}`))
  assert.deepEqual(keySteps, ['first-run:enter'])
  const presses = Object.entries(procs).flatMap(([name, p]) => p.log.filter((l) => l.startsWith('press:')).map((l) => `${name}:${l}`))
  assert.deepEqual(presses, ['first-run:press:theme'])
})

// -- Mac and Linux: claude under script ----------------------------------------------------------------------

/** A started `script` on fakes: what was written to it and how it was stopped. */
function fakeChild() {
  const child = new EventEmitter() as EventEmitter & Record<string, any>
  child.pid = 4242
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdin = new EventEmitter()
  child.writes = [] as string[]
  child.stdin.write = (s: string, cb?: (e?: Error | null) => void) => {
    child.writes.push(s)
    cb?.(null)
    return true
  }
  child.kills = [] as string[]
  /** The signals script ends on. */
  child.obeys = ['SIGTERM', 'SIGKILL'] as string[]
  child.kill = (sig?: string) => {
    const signal = sig ?? 'SIGTERM'
    child.kills.push(signal)
    if (child.obeys.includes(signal)) process.nextTick(() => child.emit('exit', null, signal))
    return true
  }
  return child
}
/** How the processes are started and signalled, on fakes: the claude under script is 4243, alive until a signal it obeys. */
function fakeSys(child: ReturnType<typeof fakeChild>) {
  const sys = {
    pgrep: [] as string[][],
    signals: [] as [number, string][],
    probes: [] as number[],
    live: new Set([4243]),
    obeys: ['SIGTERM', 'SIGKILL'] as string[],
    spawn: () => child,
    spawnSync: (cmd: string, args: string[]) => (sys.pgrep.push([cmd, ...args]), { stdout: '4243\n' }),
    kill: (pid: number, sig: string | number) => {
      if (sig === 0) {
        sys.probes.push(pid)
        if (!sys.live.has(Math.abs(pid))) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
        return true
      }
      sys.signals.push([pid, String(sig)])
      if (sys.obeys.includes(String(sig))) sys.live.delete(Math.abs(pid))
      return true
    },
  }
  return sys
}
const posixOn = (child: ReturnType<typeof fakeChild>, sys: ReturnType<typeof fakeSys>) =>
  posixProc({ platform: 'linux', command: '/opt/claude', args: [], t: { project: '/t/project' }, env: {}, sys, quietMs: 50, stopWaitMs: 100 })

test('Mac and Linux: the stop ends script and the claude under it with all it started, and touches nothing once script has gone', async () => {
  const child = fakeChild()
  const sys = fakeSys(child)
  const proc = posixOn(child, sys)
  assert.deepEqual(await proc.who(), { state: 'ours' })
  // claude leads a session of its own under script: the stop goes to its whole group, then to script.
  assert.deepEqual(await proc.stop(), { stopped: true })
  assert.deepEqual(sys.pgrep, [['pgrep', '-P', '4242']])
  assert.deepEqual(sys.signals, [[-4243, 'SIGTERM']])
  assert.deepEqual(child.kills, ['SIGTERM'])
  assert.deepEqual(await proc.who(), { state: 'exited', code: null })
  const gone = fakeChild()
  const goneSys = fakeSys(gone)
  const goneProc = posixOn(gone, goneSys)
  gone.emit('exit', 3, null)
  assert.deepEqual(await goneProc.who(), { state: 'exited', code: 3 })
  const out = await runSteps({ steps: ['read'], approve: yes, proc: goneProc })
  assert.equal(out.stop, 'claude exited at start (exit code 3)')
  await goneProc.stop()
  assert.deepEqual([goneSys.pgrep, goneSys.signals, gone.kills], [[], [], []])
})

test('Mac and Linux: a claude that ignores the stop is ended for good, and one that cannot be ended is said to still run', async () => {
  const child = fakeChild()
  const sys = fakeSys(child)
  child.obeys = ['SIGKILL']
  sys.obeys = ['SIGKILL']
  const proc = posixOn(child, sys)
  assert.deepEqual(await proc.stop(), { stopped: true })
  assert.deepEqual(sys.signals, [[-4243, 'SIGTERM'], [-4243, 'SIGKILL']])
  assert.deepEqual(child.kills, ['SIGTERM', 'SIGKILL'])
  // script went, the claude under it did not: still ours, not stopped.
  const stuck = fakeChild()
  const stuckSys = fakeSys(stuck)
  stuckSys.obeys = []
  const stuckProc = posixOn(stuck, stuckSys)
  assert.deepEqual(await stuckProc.stop(), { stopped: false })
  assert.deepEqual(await stuckProc.who(), { state: 'ours' })
  assert.match((await runSteps({ steps: [], approve: yes, proc: stuckProc, stopWaitMs: 200 })).left, /still runs after the check stopped it/)
})

test('Mac and Linux: when script ends claude by its number alone, what claude started in its group is still ended', async () => {
  // claude's group (4243) holds claude and a program it started (4250) that ignores SIGTERM. On SIGTERM script
  // ends claude by its number only and exits, as the real one does: the group is still there.
  const child = fakeChild()
  const group = new Set([4243, 4250])
  const signals: [number, string][] = []
  const sys = {
    spawn: () => child,
    spawnSync: () => ({ stdout: '4243\n' }),
    kill: (pid: number, sig: string | number) => {
      const there = pid < 0 ? group.size > 0 && -pid === 4243 : group.has(pid)
      if (!there) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
      if (sig === 0) return true
      signals.push([pid, String(sig)])
      if (sig === 'SIGKILL') group.clear()
      return true
    },
  }
  child.kill = (sig?: string) => {
    child.kills.push(sig ?? 'SIGTERM')
    group.delete(4243)
    process.nextTick(() => child.emit('exit', null, sig))
    return true
  }
  const proc = posixProc({ platform: 'linux', command: '/opt/claude', args: [], t: { project: '/t/project' }, env: {}, sys, quietMs: 50, stopWaitMs: 100 })
  assert.deepEqual(await proc.stop(), { stopped: true })
  assert.deepEqual(signals, [[-4243, 'SIGTERM'], [-4243, 'SIGKILL']])
  assert.equal(group.size, 0)
})

test('Mac and Linux: the output is kept as it came, each piece with its time, in whole characters', async () => {
  const child = fakeChild()
  const proc = posixOn(child, fakeSys(child))
  const bytes = Buffer.from('bypass permissions on \u276f Not', 'utf8')
  const cut = bytes.indexOf(Buffer.from('\u276f', 'utf8')) + 1
  child.stdout.emit('data', bytes.subarray(0, cut))
  await sleep(150)
  child.stdout.emit('data', bytes.subarray(cut))
  const { pieces, spanMs, lagMs } = proc.timeline()
  assert.deepEqual(pieces.map((p: { text: string }) => p.text), ['bypass permissions on ', '\u276f Not'])
  assert.ok(pieces[1].t - pieces[0].t >= 100, JSON.stringify(pieces))
  assert.ok(spanMs >= pieces[1].t)
  assert.equal(typeof lagMs, 'number')
})

test('Mac and Linux: the one Enter goes only to the screen that was read, and a claude that closed its input crashes nothing', async () => {
  const child = fakeChild()
  const proc = posixOn(child, fakeSys(child))
  child.stdout.emit('data', Buffer.from(THEME_SCREEN))
  const screen = await proc.read(async () => {})
  assert.equal(screen.text, THEME_SCREEN)
  child.stdout.emit('data', Buffer.from('more'))
  const moved = await proc.press(screen)
  assert.equal(moved.sent, false)
  assert.match(moved.why, /changed/)
  assert.deepEqual(child.writes, [])
  const fresh = fakeChild()
  const freshProc = posixOn(fresh, fakeSys(fresh))
  fresh.stdout.emit('data', Buffer.from(THEME_SCREEN))
  assert.deepEqual(await freshProc.press(await freshProc.read(async () => {})), { sent: true, why: 'sent' })
  assert.deepEqual(fresh.writes, ['\r'])
  const closed = fakeChild()
  closed.stdin.write = (_s: string, cb?: (e?: Error | null) => void) => {
    const error = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
    process.nextTick(() => {
      closed.stdin.emit('error', error)
      cb?.(error)
    })
    return false
  }
  const closedProc = posixOn(closed, fakeSys(closed))
  closed.stdout.emit('data', Buffer.from(THEME_SCREEN))
  const sent = await closedProc.press(await closedProc.read(async () => {}))
  assert.equal(sent.sent, false)
  assert.match(sent.why, /EPIPE/)
})

test('Mac and Linux: what was surely shown by a time counts from the first words, not from when the screen settled', async () => {
  const child = fakeChild()
  const proc = posixProc({ platform: 'linux', command: '/opt/claude', args: [], t: { project: '/t/project' }, env: {}, sys: fakeSys(child), quietMs: 400 })
  child.stdout.emit('data', Buffer.from('bypass permissions on '))
  await sleep(200)
  child.stdout.emit('data', Buffer.from('Not logged in'))
  // The stream never went quiet in between, so the settled screen already holds the late words.
  assert.match((await proc.read(async () => {})).text, /Not logged in/)
  assert.equal((await proc.readBy(100, async () => {})).text, 'bypass permissions on ')
  assert.match((await proc.readBy(1_000, async () => {})).text, /Not logged in/)
})

// -- Windows: when a read counts, on a made up clock ------------------------------------------------------------

/**
 * A Windows paint on a made up clock: the live footer shows at `footer` and the signed out notice at `notice`.
 * Each read of the console takes the next time in `reads` (the last one repeats) and sees what is there when it
 * ends, or when it begins with `early`. Returns what each screen of the live steps shows.
 */
async function windowsOnClock({ reads, wait = 3_000, footer = 1_000, notice = 11_000, early = false }: { reads: number[]; wait?: number; footer?: number; notice?: number; early?: boolean }) {
  let now = 0
  let count = 0
  const look = async () => {
    const began = now
    now += reads[Math.min(count++, reads.length - 1)]
    const at = early ? began : now
    const text = at < footer ? '' : at < notice ? 'bypass permissions on' : 'bypass permissions on Not logged in'
    return { ok: true, text, hash: text, socket: null }
  }
  let stopped = false
  const kept = { pid: 1, start: '1', who: async () => (stopped ? { state: 'exited', code: null } : { state: 'ours' }), stop: async () => ((stopped = true), { stopped: true }), close: async () => {} }
  const proc = await windowsProc({
    command: '/t/no-such-program.exe', args: [], t: { root: '/t', project: '/t/project' }, env: {}, pluginRoot: '/p',
    sys: { start: async () => kept, look, press: async () => ({ sent: false, why: 'no key here' }), now: () => now, sleep: async (ms: number) => { now += ms } },
  })
  const out = await runSteps({ steps: ['read', `by:${wait}`, `after:${wait}`, 'after:20000'], proc })
  return out.screens.map((s: string) => (/Not logged in/.test(s) ? 'notice' : /permissions on/.test(s) ? 'footer' : 'nothing'))
}

test('Windows reads: quick ones tell a notice that came too late from one in time', async () => {
  assert.deepEqual(await windowsOnClock({ reads: [300] }), ['footer', 'footer', 'footer', 'notice'])
  // A block that waits 15 s sees the same notice in time, and reads at a normal pace can say so.
  assert.equal((await windowsOnClock({ reads: [1_200], wait: 15_000 }))[1], 'notice')
})

test('Windows reads: slow ones never make a late notice look in time', async () => {
  // The settled screen already has the notice, but nothing says it was there within 3 s.
  assert.deepEqual((await windowsOnClock({ reads: [5_000] })).slice(0, 3), ['notice', 'nothing', 'notice'])
})

test('Windows reads: the wait counts from the last read that began with nothing on screen', async () => {
  // A slow start is not a slow read: the wait starts with the first words, not with the program.
  assert.equal((await windowsOnClock({ reads: [300], footer: 6_000, notice: 7_500 }))[1], 'footer')
  // The words came while a 5 s read that saw nothing was still running, the notice 5 s after them: too late.
  assert.equal((await windowsOnClock({ reads: [5_000, 300], footer: 2_000, notice: 7_000, early: true }))[1], 'nothing')
})

test('Windows reads: the wait is over only once it has passed since the settled screen was surely there', async () => {
  // The notice comes 2.8 s after the footer, in time for the block: the screen after the wait must hold it.
  assert.equal((await windowsOnClock({ reads: [5_000, 300], footer: 6_000, notice: 8_800 }))[2], 'notice')
})

// -- the processes the check starts ---------------------------------------------------------------------------

test('a program that outlives its time is stopped, by the handle the check holds', async () => {
  const began = Date.now()
  const out = await execCollect(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { timeoutMs: 500 })
  assert.equal(out.timedOut, true)
  assert.ok(Date.now() - began < 20_000, `took ${Date.now() - began} ms`)
})

test('the weekly run on Windows paints nothing: no hidden console, no PowerShell and no key, and the line says so plainly', async () => {
  const { deps, calls } = recordingDeps('win32')
  assert.equal(deps.paint, null)
  assert.match(deps.notPainted, /^not run on Windows by design: /)
  assert.match(deps.notPainted, /PowerShell/)
  assert.match(deps.notPainted, /proven on Mac and Linux, and in CI/)
  const result = await runCheck({ only: ['theme', 'live', 'preseed', 'limit'], sources: sources(), claude: { version: '2.1.353', text: Buffer.from(fullText(), 'latin1') }, tcl: { file: 'tclsh', args: [] }, deps })
  assert.equal(calls.includes('paint'), false)
  assert.equal(result.code, 3)
  assert.equal(result.line, 'Helper check on Claude Code 2.1.353: nothing failed, 4 of 4 to confirm. First setup, Signed out agents, Usage limit, First start of a new agent: this check opens no Claude Code window on Windows, so these are not proven here. Run it on Linux for them.')
  // Alone, a job not run there by design is open too: the run is never a pass.
  const alone = await runCheck({ only: ['theme'], sources: sources(), claude: { version: '2.1.353', text: Buffer.from(fullText(), 'latin1') }, tcl: { file: 'tclsh', args: [] }, deps })
  assert.deepEqual([alone.code, alone.line], [3, 'Helper check on Claude Code 2.1.353: nothing failed, 1 of 1 to confirm. First setup: this check opens no Claude Code window on Windows, so these are not proven here. Run it on Linux for them.'])
  for (const r of result.results.filter((x: { skipped?: boolean }) => x.skipped)) assert.match(r.why, /^not run on Windows by design: /)
  // No question is brought up there either: they are judged by their words, and open where those are not found.
  assert.deepEqual([deps.asks, deps.ask], [[], null])
  // Mac and Linux paint as before.
  assert.equal(typeof recordingDeps('linux').deps.paint, 'function')
  assert.equal(recordingDeps('darwin').deps.notPainted, null)
})

test('Windows: a program that outlives its time is ended with its whole tree, by its own process number and never by name', async () => {
  const child = fakeChild()
  child.pid = 777
  child.obeys = []
  const started: unknown[] = []
  const ran: string[][] = []
  const sys = {
    spawn: (file: string, args: string[], o: Record<string, unknown>) => (started.push([file, o.detached ?? false]), child),
    spawnSync: (file: string, args: string[]) => {
      ran.push([file.replace(/^.*[\\/]/, ''), ...args])
      process.nextTick(() => {
        child.emit('exit', 1, null)
        child.emit('close', 1)
      })
      return { status: 0 }
    },
    kill: () => true,
  }
  const out = await execCollect('C:\\c\\claude.exe', ['--version'], { timeoutMs: 50, platform: 'win32', sys })
  assert.equal(out.timedOut, true)
  // Not detached on Windows: that would give it a console window of its own.
  assert.deepEqual(started, [['C:\\c\\claude.exe', false]])
  assert.deepEqual(ran, [['taskkill.exe', '/PID', '777', '/T', '/F']])
})

test('the gate block\'s Tcl runs with a made up environment, not the shell\'s', { skip: !tcl && 'no expect or tclsh here', timeout: 60_000 }, async () => {
  const saved = process.env.ANTHROPIC_API_KEY
  process.env.ANTHROPIC_API_KEY = 'planted-api-key'
  try {
    const out = await runTcl(tcl!, 'puts [join [lsort [array names env]] " "]', scratchDir('helper-check-tcl-env-'))
    assert.doesNotMatch(out, /ANTHROPIC_API_KEY/)
    assert.match(out, /CLAUDE_CONFIG_DIR/)
  } finally {
    if (saved === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = saved
  }
})

// -- Windows: the keeper, on fakes --------------------------------------------------------------------------------

/**
 * A keeper on fakes that answers as scripts/helper-check-keeper.ps1 does, for a program 4321 whose console shows
 * `screen`. `ends: false` is a keeper that does not end when its input does. `state` is its answer to "check"
 * (HOAI-OURS, HOAI-EXITED <code> or HOAI-OTHER <name>). As the real keeper does, it reads a program that is not
 * ours as 2 and answers a stop of it with LEFT. `onStop` runs when it is asked to stop.
 */
function fakeKeeper(screen: string, { ends = true, stopSays = 'HOAI-STOPPED 1', state = (): string => 'HOAI-OURS', onStop = () => {} } = {}) {
  const k = new EventEmitter() as EventEmitter & Record<string, any>
  k.pid = 900
  k.stdout = new EventEmitter()
  k.stderr = new EventEmitter()
  k.stdin = new EventEmitter()
  k.lines = [] as string[]
  k.kills = [] as string[]
  const say = (...lines: string[]) => process.nextTick(() => k.stdout.emit('data', Buffer.from(lines.map((l) => `${l}\r\n`).join(''))))
  const hash = sha256Hex(screen)
  let gone = false
  const end = () => {
    if (gone) return
    gone = true
    process.nextTick(() => k.emit('exit', 0, null))
  }
  k.stdin.write = (text: string, cb?: (e?: Error | null) => void) => {
    for (const line of text.split('\n').filter(Boolean)) {
      k.lines.push(line)
      if (k.lines.length === 1) say('HOAI-STARTED 4321 133')
      else if (line === 'check') say(gone ? '' : state())
      else if (line === 'read') say(...(state() === 'HOAI-OURS' ? [`HOAI-SCREEN ${hash} ${Buffer.from(screen, 'utf8').toString('base64')}`, 'HOAI-READ 0'] : ['HOAI-READ 2']))
      else if (line.startsWith('press ')) say(`HOAI-PRESS ${line.slice(6) === hash ? 0 : 7}`)
      else if (line === 'stop') {
        onStop()
        say(state() === 'HOAI-OURS' ? stopSays : `HOAI-LEFT ${state()}`)
        end()
      }
    }
    cb?.(null)
    return true
  }
  k.stdin.end = () => ends && end()
  k.kill = (sig?: string) => {
    k.kills.push(sig ?? 'SIGTERM')
    end()
    return true
  }
  return k
}
const keeperFile = join(repoRoot, 'scripts', 'helper-check-keeper.ps1')
const readerFile = join(repoRoot, 'bin', 'win32-limit-screen.ps1')
const readerHead = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File']

test('Windows keeper, on fakes: the keeper is a fixed file in scripts/, given its settings on its input, and the check writes nothing to disk', async () => {
  const keeper = fakeKeeper(THEME_SCREEN)
  const spawned: unknown[] = []
  const dir = scratchDir('helper-check-keeper-')
  const sys = { spawn: (file: string, args: string[], o: Record<string, unknown>) => (spawned.push([file, args, o.windowsHide]), keeper), spawnSync: () => ({ status: 0 }) }
  const kept = await startKept({ command: 'C:\\c\\claude.exe', args: ['--settings', 'C:\\t\\my settings.json'], cwd: 'C:\\t\\project', env: { A: '1' }, dir, sys })
  assert.deepEqual(spawned, [['powershell.exe', [...readerHead, keeperFile], true]])
  assert.deepEqual(readdirSync(dir), [])
  assert.deepEqual(JSON.parse(keeper.lines[0]), { program: 'C:\\c\\claude.exe', argLine: '--settings "C:\\t\\my settings.json"', workDir: 'C:\\t\\project', expectName: 'claude', reader: readerFile })
  assert.deepEqual([kept.pid, kept.start], [4321, '133'])
  // Plain ASCII: Windows PowerShell reads a file with no byte order mark in the system code page. It reads and
  // presses only through the Helper's own reader, run inside it: no C# and no key of its own.
  const text = readFileSync(keeperFile, 'utf8')
  assert.match(text, /^[\t\n\r\x20-\x7e]*$/)
  assert.doesNotMatch(text, /Add-Type|DllImport|WriteConsoleInput|EncodedCommand|\$env:TEMP/i)
  assert.match(text, /& \$reader @/)
  // It says it stopped the program only once the program has exited: a stop that failed is never a stop.
  assert.match(text, /\$gone = \$p\.HasExited[\s\S]*if \(\$gone\) \{ Say \('HOAI-STOPPED '/)
  assert.doesNotMatch(text.replace(/if \(\$gone\) \{ Say \('HOAI-STOPPED '/, ''), /Say \('HOAI-STOPPED/)
  await kept.close()
})

test('Windows keeper, on fakes: nothing of the check reaches a user\'s computer: the keeper it starts and every file of the check are outside the paths the version gate counts as shipping', async () => {
  // A test tool in a shipped folder would be copied to every user's computer, and the version gate would ask for a
  // release for it. The keeper's path is the one the check really starts, not a name written in this test.
  const spawned: string[][] = []
  const keeper = fakeKeeper(THEME_SCREEN)
  const sys = { spawn: (_file: string, args: string[]) => (spawned.push(args), keeper), spawnSync: () => ({ status: 0 }) }
  const kept = await startKept({ command: 'C:\\c\\claude.exe', args: [], cwd: 'C:\\t', env: {}, dir: '/t', sys })
  const started = relative(repoRoot, spawned[0].at(-1) as string).replace(/\\/g, '/')
  assert.equal(started, 'scripts/helper-check-keeper.ps1')
  for (const file of [started, 'scripts/helper-check.mjs', 'scripts/helper-check-claude.mjs', 'scripts/helper-check-questions.mjs', 'test/helper-check.test.ts', 'test/helper-check-questions.test.ts', 'test/fixtures/helper-check-questions.json', '.github/workflows/tests.yml']) {
    assert.equal(isShippingPath(file), false, `${file} would count as shipping`)
    assert.ok(existsSync(join(repoRoot, file)), `${file} is not there`)
  }
  assert.equal(isShippingPath('bin/helper-check-keeper.ps1'), true, 'the gate must still count bin/ as shipping, or this test proves nothing')
  await kept.close()
})

test('Windows keeper, on fakes: a whole paint starts one PowerShell, the keeper, and reads and presses through the Helper\'s own reader inside it', async () => {
  const keeper = fakeKeeper(THEME_SCREEN)
  const spawned: string[] = []
  const sys = { spawn: (file: string) => (spawned.push(file), keeper), spawnSync: (file: string) => (spawned.push(file), { status: 0 }) }
  const proc = await windowsProc({
    command: 'C:\\c\\claude.exe', args: [], t: { root: '/t', project: '/t/project' }, env: {}, pluginRoot: repoRoot,
    sys: { start: (o: Record<string, unknown>) => startKept({ ...o, sys }), look: readAgentScreen, press: pressEnterOnce, now: Date.now, sleep: async () => {} },
  })
  const out = await runSteps({ steps: ['read', 'enter', 'read'], approve: yes, proc })
  assert.equal(out.stop, null)
  assert.equal(out.screens.length, 2)
  assert.deepEqual(spawned, ['powershell.exe'])
  const asked = keeper.lines.slice(1)
  assert.ok(asked.filter((l: string) => l === 'read').length >= 3, asked.join(' '))
  assert.deepEqual(asked.filter((l: string) => l.startsWith('press')), [`press ${sha256Hex(THEME_SCREEN)}`])
  assert.equal(out.left, null)
  await proc.close()
})

test('Windows keeper, on fakes: the keeper runs nothing but the Helper\'s own read or press of the program it holds', async () => {
  const keeper = fakeKeeper(THEME_SCREEN)
  const kept = await startKept({ command: 'C:\\c\\claude.exe', args: [], cwd: 'C:\\t', env: {}, dir: '/t', sys: { spawn: () => keeper, spawnSync: () => ({ status: 0 }) } })
  const hash = sha256Hex(THEME_SCREEN)
  const refused: [string, string[]][] = [
    ['powershell.exe', ['-NoProfile', '-Command', 'Get-Process']],
    ['powershell.exe', [...readerHead, readerFile, '-ConsolePid', '9999', '-Mode', 'read']],
    ['powershell.exe', [...readerHead, '/elsewhere/x.ps1', '-ConsolePid', '4321', '-Mode', 'read']],
    ['cmd.exe', [...readerHead, readerFile, '-ConsolePid', '4321', '-Mode', 'read']],
    ['powershell.exe', [...readerHead, readerFile, '-ConsolePid', '4321', '-Mode', 'press', '-ExpectHash', 'zz']],
    // A well formed press is refused too when it is for another program, or through another script.
    ['powershell.exe', [...readerHead, readerFile, '-ConsolePid', '9999', '-Mode', 'press', '-ExpectHash', hash]],
    ['powershell.exe', [...readerHead, '/elsewhere/x.ps1', '-ConsolePid', '4321', '-Mode', 'press', '-ExpectHash', hash]],
    ['powershell.exe', [...readerHead, readerFile, '-ConsolePid', '4321', '-Mode', 'read', '-Extra']],
  ]
  for (const [file, args] of refused) assert.equal((await kept.run(file, args)).code, -1, `${file} ${args.join(' ')}`)
  assert.deepEqual(keeper.lines.slice(1), [])
  const read = await kept.run('powershell.exe', [...readerHead, readerFile, '-ConsolePid', '4321', '-Mode', 'read'])
  assert.equal(read.code, 0)
  assert.match(read.stdout, /^HOAI-SCREEN [0-9a-f]{64} /)
  assert.equal((await kept.run('powershell.exe', [...readerHead, readerFile, '-ConsolePid', '4321', '-Mode', 'press', '-ExpectHash', hash])).code, 0)
  assert.deepEqual(keeper.lines.slice(1), ['read', `press ${hash}`])
  await kept.close()
})

test('Windows keeper, on fakes: a keeper that says LEFT has not stopped the program, and its ending afterwards is never taken as a stop', async () => {
  // The keeper answers "stop" with LEFT (the program was not ours to stop, or still runs) and then ends itself, as it
  // always does after a stop. Asked about the program once more, nobody answers: that is "unknown", and only the
  // keeper's own STOPPED may turn it into a pass.
  const left = fakeKeeper(THEME_SCREEN, { stopSays: 'HOAI-LEFT HOAI-OURS' })
  const keptLeft = await startKept({ command: 'C:\\c\\claude.exe', args: [], cwd: 'C:\\t', env: {}, dir: '/t', sys: { spawn: () => left, spawnSync: () => ({ status: 0 }) } })
  const proc = Object.assign(fakeProc([THEME_SCREEN]), { who: () => keptLeft.who(), stop: () => keptLeft.stop() })
  const out = await runSteps({ steps: ['read'], approve: yes, proc, stopWaitMs: 300 })
  assert.match(out.left ?? '', /could not make sure the program it started has ended \(the keeper ended\)/)
  assert.equal(left.lines.at(-1), 'stop') // nothing is asked of a keeper that has ended
  // The same keeper saying STOPPED is a stop: the check does not fail what worked.
  const stopped = fakeKeeper(THEME_SCREEN)
  const keptStopped = await startKept({ command: 'C:\\c\\claude.exe', args: [], cwd: 'C:\\t', env: {}, dir: '/t', sys: { spawn: () => stopped, spawnSync: () => ({ status: 0 }) } })
  const fine = Object.assign(fakeProc([THEME_SCREEN]), { who: () => keptStopped.who(), stop: () => keptStopped.stop() })
  assert.equal((await runSteps({ steps: ['read'], approve: yes, proc: fine, stopWaitMs: 300 })).left, null)
  await keptLeft.close()
  await keptStopped.close()
})

test('Windows keeper, on fakes: a keeper that does not end when let go is ended with the program it holds, by its own number', async () => {
  const ran: string[][] = []
  const spawnSync = (file: string, args: string[]) => (ran.push([file.replace(/^.*[\\/]/, ''), ...args]), { status: 0 })
  const stuck = fakeKeeper(THEME_SCREEN, { ends: false })
  const kept = await startKept({ command: 'C:\\c\\claude.exe', args: [], cwd: 'C:\\t', env: {}, dir: '/t', closeWaitMs: 200, sys: { spawn: () => stuck, spawnSync } })
  await kept.close()
  assert.deepEqual(ran, [['taskkill.exe', '/PID', '900', '/T', '/F']])
  // One that ends by itself is not touched.
  const fine = fakeKeeper(THEME_SCREEN)
  const fineKept = await startKept({ command: 'C:\\c\\claude.exe', args: [], cwd: 'C:\\t', env: {}, dir: '/t', closeWaitMs: 200, sys: { spawn: () => fine, spawnSync } })
  await fineKept.close()
  assert.equal(ran.length, 1)
  assert.deepEqual(fine.kills, [])
})

/**
 * The tests below start hidden PowerShell and type into a hidden console. Some antivirus software ends the whole
 * process tree for that, so they run on Windows only when asked for with HELPER_CHECK_WINDOWS_TESTS=1 (CI asks).
 */
function windowsSkip(platform: string, env: Record<string, string | undefined>) {
  if (platform !== 'win32') return 'Windows only'
  return env.HELPER_CHECK_WINDOWS_TESTS === '1' ? false : 'Windows only, and only with HELPER_CHECK_WINDOWS_TESTS=1: they start hidden PowerShell, which some antivirus software stops'
}
const winSkip = windowsSkip(process.platform, process.env)

test('the tests that start PowerShell run on Windows only when asked for, and CI asks', () => {
  assert.equal(windowsSkip('linux', { HELPER_CHECK_WINDOWS_TESTS: '1' }), 'Windows only')
  assert.match(String(windowsSkip('win32', {})), /only with HELPER_CHECK_WINDOWS_TESTS=1/)
  assert.notEqual(windowsSkip('win32', { HELPER_CHECK_WINDOWS_TESTS: 'yes' }), false)
  assert.equal(windowsSkip('win32', { HELPER_CHECK_WINDOWS_TESTS: '1' }), false)
  const ci = read('.github/workflows/tests.yml')
  const job = ci.slice(ci.indexOf('\n  test-windows:'))
  const windowsJob = job.slice(0, job.slice(1).search(/\n  [a-z][\w-]*:\n/) + 1)
  assert.match(windowsJob, /npm test\n\s+env:\n(?:\s+[A-Z_]+: '[^']*'\n)*\s+HELPER_CHECK_WINDOWS_TESTS: '1'/)
})

// -- Windows: the keeper and the Helper's own reader, for real --------------------------------------------------

const onWindows = process.platform === 'win32'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const system32 = `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32`
const winRun = () => {
  const t = throwaway(scratchDir('helper-check-win-'), 'k')
  return { t, env: cleanEnv({ t, claudeDir: system32, platform: 'win32' }) }
}
/** Is the process with this number still the one that started at `start`? */
async function stillRuns(pid: number, start: string) {
  const out = await execCollect('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { $p.StartTime.ToFileTimeUtc() }`], { timeoutMs: 30_000 })
  return out.stdout.trim() === String(start)
}
/** A kept program for one test: its keeper is closed however the test ends, so a failure never leaves one open. */
async function held(ctx: { after: (fn: () => Promise<void>) => void }, o: Parameters<typeof startKept>[0]) {
  const kept = await startKept(o)
  ctx.after(() => kept.close())
  return kept
}
const powershell = `${system32}\\WindowsPowerShell\\v1.0\\powershell.exe`

/**
 * The rule of the real Windows test below, written once so it runs here on fakes too: a program the keeper holds
 * that is not the one launched gets no stop, from the stop or from letting the keeper go. It keeps running until the
 * test lets it go (`release`), and then it ends by itself within `endMs`. That last part shows `runs` can see a
 * program end, so its "still runs" above means something. No fixed wait: how fast a computer starts a program
 * decides nothing here.
 */
async function leavesOtherAlone(kept: any, { runs, release, endMs }: { runs: () => Promise<boolean>; release: () => void; endMs: number }) {
  assert.deepEqual(await kept.who(), { state: 'other', name: 'powershell' })
  assert.equal((await kept.stop()).stopped, false)
  assert.equal(await runs(), true, 'a program the check does not know as its own must keep running')
  await kept.close()
  assert.equal(await runs(), true, 'closing the keeper must not stop it either')
  release()
  const until = Date.now() + endMs
  let still = true
  while (still && Date.now() < until) {
    await sleep(250)
    still = await runs()
  }
  assert.equal(still, false, `once let go it ends by itself, within ${endMs} ms`)
}

test('Windows keeper, on fakes: a program that is not the one launched gets no stop, from the stop or the close, and its own end is seen once it is let go', async () => {
  // `ends` plants a keeper that ends the program when asked to stop it, though it is not ours; `deaf` is a program
  // that never ends. Any taskkill the check runs ends the program too: it is the keeper's child.
  const run = async ({ ends = false, deaf = false } = {}) => {
    const prog = { alive: true }
    const k = fakeKeeper(THEME_SCREEN, { state: () => (prog.alive ? 'HOAI-OTHER powershell' : 'HOAI-EXITED 0'), onStop: () => void (ends && (prog.alive = false)) })
    const spawnSync = () => ((prog.alive = false), { status: 0 })
    const kept = await startKept({ command: 'C:\\c\\claude.exe', args: [], cwd: 'C:\\t', env: {}, dir: '/t', closeWaitMs: 200, sys: { spawn: () => k, spawnSync } })
    await leavesOtherAlone(kept, { runs: async () => prog.alive, release: () => deaf || setTimeout(() => (prog.alive = false), 50), endMs: 1_000 })
  }
  await run()
  await assert.rejects(run({ ends: true }), /must keep running/)
  await assert.rejects(run({ deaf: true }), /once let go it ends by itself, within 1000 ms/)
})

/** windowsProc's parts (the keeper, the Helper's reader and its press), with each use of them noted in order. */
function noting(sys: any) {
  const events: string[] = []
  const start = async (o: unknown) => {
    const kept = await sys.start(o)
    events.push('start')
    const who = async () => {
      const w = await kept.who()
      events.push(['who', w?.state, w?.code].filter((x) => x !== undefined).join(' '))
      return w
    }
    return { ...kept, who, stop: () => (events.push('stop'), kept.stop()) }
  }
  const look = (...a: unknown[]) => (events.push('read'), sys.look(...a))
  const press = (...a: unknown[]) => (events.push('press'), sys.press(...a))
  return { events, sys: { ...sys, start, look, press } }
}

/**
 * "Read no more", in the order things happened, so no clock decides it: every read and key comes right after the
 * program said it is still the one started. Once it said it exited with `code`, nothing reads, presses or stops it,
 * and it is asked once more only, by the end of the paint, which stops only a program that is still ours.
 */
function readNoMore(events: string[], code: number) {
  const all = events.join(', ')
  const gone = events.findIndex((e) => e.startsWith('who ') && e !== 'who ours')
  assert.equal(events[gone], `who exited ${code}`, all)
  events.forEach((e, i) => {
    if (e === 'read' || e === 'press') assert.equal(events[i - 1], 'who ours', `a ${e} with no check right before it that the program is still the one started: ${all}`)
  })
  assert.deepEqual(events.slice(gone), [`who exited ${code}`, `who exited ${code}`], `after the exit: ${all}`)
}

test('Windows keeper, on fakes: a claude that exits while its first screen is read is reported with its exit code, and read no more', async () => {
  // It paints nothing, and is gone by its second read, which the keeper answers as the reader does: 2, no console.
  const k = fakeKeeper('        ', { state: () => (k.lines.filter((l: string) => l === 'read').length >= 2 ? 'HOAI-EXITED 3' : 'HOAI-OURS') })
  let clock = 0
  const { events, sys } = noting({
    start: (o: Record<string, unknown>) => startKept({ ...o, sys: { spawn: () => k, spawnSync: () => ({ status: 0 }) } }),
    look: readAgentScreen, press: pressEnterOnce, now: () => clock, sleep: async (ms: number) => void (clock += ms),
  })
  const proc = await windowsProc({ command: 'C:\\c\\claude.exe', args: [], t: { root: '/t', project: '/t/project' }, env: {}, pluginRoot: repoRoot, sys })
  const out = await runSteps({ steps: ['read', 'enter', 'read'], approve: yes, proc })
  readNoMore(events, 3)
  assert.equal(out.stop, 'claude exited at start (exit code 3)')
  assert.deepEqual(out.screens, [])
  assert.deepEqual(events, ['start', 'who ours', 'who ours', 'read', 'who ours', 'read', 'who exited 3', 'who exited 3'])
})

test('Windows: what the check starts keeps its own files in the throwaway home, never in the folder the command was run from', { skip: winSkip, timeout: 60_000 }, async () => {
  const { t, env } = winRun()
  const out = await execCollect('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "[Environment]::GetFolderPath('LocalApplicationData'); [Environment]::GetFolderPath('ApplicationData')"], { env, timeoutMs: 30_000 })
  assert.deepEqual(out.stdout.trim().split(/\r?\n/), [join(t.home, 'AppData', 'Local'), join(t.home, 'AppData', 'Roaming')])
})

test('Windows: a program that exits at start is reported with its exit code and never stopped', { skip: winSkip, timeout: 60_000 }, async (ctx) => {
  const { t, env } = winRun()
  const kept = await held(ctx, { command: `${system32}\\cmd.exe`, args: ['/d', '/c', 'exit 3'], cwd: t.project, env, dir: t.root })
  // Even a program that exits at once takes a moment to go, longer on a busy computer.
  let who = await kept.who()
  for (let i = 0; i < 60 && who.state === 'ours'; i++) {
    await sleep(250)
    who = await kept.who()
  }
  assert.deepEqual(who, { state: 'exited', code: 3 })
  assert.equal((await kept.stop()).stopped, false)
  await kept.close()
})

test('Windows: the stop ends the program the check started, by the handle it holds', { skip: winSkip, timeout: 60_000 }, async (ctx) => {
  const { t, env } = winRun()
  const kept = await held(ctx, { command: powershell, args: ['-NoProfile', '-Command', 'Start-Sleep -Seconds 60'], cwd: t.project, env, dir: t.root })
  assert.deepEqual(await kept.who(), { state: 'ours' })
  assert.equal(await stillRuns(kept.pid, kept.start), true)
  assert.equal((await kept.stop()).stopped, true)
  assert.equal(await stillRuns(kept.pid, kept.start), false, 'the program must be gone after the stop')
  await kept.close()
})

test('Windows: a process that is not the one launched (name or start time differ) is never stopped', { skip: winSkip, timeout: 120_000 }, async (ctx) => {
  const { t, env } = winRun()
  // Launched as powershell but expected as claude: the stand in for a number Windows gave to another program. It
  // runs until this test lets it go (a file appears), and 100 s at most, so no guess about how fast PowerShell
  // starts decides the test. Plain .NET calls, no cmdlet.
  const go = join(t.root, 'let-go.txt')
  const script = `$f = '${go.replace(/'/g, "''")}'; $end = [DateTime]::UtcNow.AddSeconds(100); while (-not [IO.File]::Exists($f) -and ([DateTime]::UtcNow -lt $end)) { [Threading.Thread]::Sleep(200) }`
  const began = Date.now()
  const kept = await held(ctx, { command: powershell, args: ['-NoProfile', '-Command', script], cwd: t.project, env, dir: t.root, expectName: 'claude' })
  ctx.diagnostic(`the keeper had the program started after ${Date.now() - began} ms`)
  await leavesOtherAlone(kept, { runs: () => stillRuns(kept.pid, kept.start), release: () => writeFileSync(go, ''), endMs: 60_000 })
})

/**
 * A stand in for claude.exe: one PowerShell that paints `first`, waits for one line, notes that a key came,
 * paints `then`, and ends by itself after 40 s, key or no key, even if nothing stops it.
 */
function fakeClaude(t: { root: string }, first: string, then: string) {
  const files = { first: join(t.root, 'first.txt'), then: join(t.root, 'then.txt'), marker: join(t.root, 'pressed.txt'), script: join(t.root, 'fake-claude.ps1') }
  writeFileSync(files.first, first)
  writeFileSync(files.then, then)
  const q = (p: string) => `'${p.replace(/'/g, "''")}'`
  writeFileSync(files.script, [`Get-Content -LiteralPath ${q(files.first)}`, '$until = (Get-Date).AddSeconds(40)', 'while (-not [Console]::KeyAvailable) { if ((Get-Date) -gt $until) { exit }; Start-Sleep -Milliseconds 100 }', '$null = [Console]::ReadLine()', `Set-Content -LiteralPath ${q(files.marker)} -Value pressed`, `Get-Content -LiteralPath ${q(files.then)}`, 'Start-Sleep -Seconds 40', ''].join('\r\n'))
  return files
}
const realGate = (dir: string) => async (screens: string[]) => {
  const files = screens.map((s, i) => {
    const f = join(dir, `gate-${Date.now()}-${i}.txt`)
    writeFileSync(f, s)
    return f
  })
  return parseDriverOutput(await runTcl(tcl!, gateDriver(block, files), dir))
}
async function paintFake(first: string, then: string) {
  const { t, env } = winRun()
  const files = fakeClaude(t, first, then)
  let painted: { started: { pid: number; start: string } } | null = null
  const result = await runCheck({
    only: ['theme', 'login'],
    sources: sources(),
    claude: { version: 'fake', text: Buffer.alloc(0) },
    tcl,
    deps: {
      status: async () => SIGNED_OUT,
      paint: async (_name: string, steps: string[], o: { approve?: unknown }) =>
        (painted = await paint({ platform: 'win32', command: powershell, args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', files.script], t, env, steps, approve: o?.approve, pluginRoot: repoRoot })),
      gate: realGate(t.root),
    },
  })
  return { result, pressed: existsSync(files.marker), started: painted!.started }
}

test('Windows: a first screen that is the login screen gets no key, through the Helper\'s reader and the gate block', { skip: winSkip || (!tcl && 'Windows with a tclsh only'), timeout: 120_000 }, async () => {
  const { result, pressed, started } = await paintFake(LOGIN_SCREEN, THEME_SCREEN)
  assert.equal(pressed, false, 'no key may reach the login screen')
  const login = result.results.find((r: { id: string }) => r.id === 'login')
  assert.match(login.why, /pressed nothing: the first screen is not the theme picker \(the gate block took it as the login screen/)
  assert.equal(await stillRuns(started.pid, started.start), false, 'the stand in was stopped')
})

test('Windows: the theme picker gets its one Enter, and the login screen behind it is read', { skip: winSkip || (!tcl && 'Windows with a tclsh only'), timeout: 120_000 }, async () => {
  const { result, pressed, started } = await paintFake(THEME_SCREEN, LOGIN_SCREEN)
  assert.equal(pressed, true)
  assert.deepEqual(result.results.map((r: { id: string; ok: boolean; why: string }) => [r.id, r.ok, r.why]), [['theme', true, ''], ['login', true, '']])
  assert.equal(await stillRuns(started.pid, started.start), false, 'the stand in was stopped')
})

test('Windows: a claude that exits while its first screen is read is reported with its exit code, and read no more', { skip: winSkip, timeout: 120_000 }, async (ctx) => {
  const { t, env } = winRun()
  // The real keeper, reader and press, each use of them noted: the order decides, not a clock.
  const { events, sys } = noting({ start: startKept, look: readAgentScreen, press: pressEnterOnce, now: Date.now, sleep })
  const began = Date.now()
  // Paints nothing, then exits 3 after about three seconds (ping ends before cmd does, so nothing is left behind).
  const out = await paint({ platform: 'win32', command: `${system32}\\cmd.exe`, args: ['/d', '/c', 'ping -n 4 127.0.0.1 >nul & exit 3'], t, env, steps: ['read', 'enter', 'read'], approve: yes, pluginRoot: repoRoot, sys })
  // Where the time went, for the log: the program's own start (a Windows file time) splits the keeper's start from
  // the check's work.
  const startedAt = Number(out.started.start) / 10_000 - 11_644_473_600_000
  ctx.diagnostic(`the keeper had the program started after ${Math.round(startedAt - began)} ms; the check let go ${Math.round(Date.now() - startedAt)} ms after it started; ${events.join(', ')}`)
  readNoMore(events, 3)
  assert.equal(out.stop, 'claude exited at start (exit code 3)')
  assert.deepEqual(out.screens, [])
})

// -- Mac and Linux: script and a stand in, for real ----------------------------------------------------------------

const posixSkip = (onWindows || spawnSync('pgrep', ['-P', '1']).error !== undefined || spawnSync('script', ['--version']).error !== undefined) && 'Mac or Linux with script and pgrep only'

/**
 * A stand in for claude: one sh that paints `first`, waits for one line, notes the key and paints `then`. It ends by
 * itself after 20 s, key or no key, so a check whose stop does nothing fails a test and never hangs the run.
 */
async function paintSh(first: string, then: string, { deaf = false } = {}) {
  const t = throwaway(scratchDir('helper-check-posix-'), 'k')
  const env = cleanEnv({ t, claudeDir: '/bin' })
  const file = (name: string) => join(t.root, name)
  writeFileSync(file('first.txt'), first)
  writeFileSync(file('then.txt'), then)
  // `deaf`: it ignores the signals a stop sends first, as a hung program may, and ends itself only with SIGKILL.
  writeFileSync(file('fake-claude.sh'), [...(deaf ? ["trap '' TERM HUP INT"] : []), 'echo $$ > "$1/pid.txt"', `(sleep 20; kill ${deaf ? '-9 ' : ''}$$) &`, 'echo $! > "$1/backup.txt"', 'cat "$1/first.txt"', 'read -r line', 'echo pressed > "$1/pressed.txt"', 'cat "$1/then.txt"', 'sleep 40', ''].join('\n'))
  const result = await runCheck({
    only: ['theme', 'login'],
    sources: sources(),
    claude: { version: 'fake', text: Buffer.alloc(0) },
    tcl: { file: 'tclsh', args: [] },
    deps: {
      status: async () => SIGNED_OUT,
      paint: (_name: string, steps: string[], o: { approve?: (s: string) => Promise<{ ok: boolean; why: string }> }) =>
        paint({ platform: process.platform, command: '/bin/sh', args: [file('fake-claude.sh'), t.root], t, env, steps, approve: o?.approve, pluginRoot: repoRoot }),
      gate: fakeGate,
    },
  })
  return { result, pressed: existsSync(file('pressed.txt')), pid: Number(readFileSync(file('pid.txt'), 'utf8')), backup: Number(readFileSync(file('backup.txt'), 'utf8')) }
}
/** Is this stand in gone within a few seconds? */
async function endsSoon(pid: number) {
  for (let i = 0; i < 20; i++) {
    try {
      process.kill(pid, 0)
    } catch {
      return true
    }
    await sleep(250)
  }
  return false
}

test('Mac and Linux: a first screen that is the login screen gets no key, and the program is gone after the stop', { skip: posixSkip, timeout: 60_000 }, async () => {
  const { result, pressed, pid } = await paintSh(LOGIN_SCREEN, THEME_SCREEN)
  assert.equal(pressed, false, 'no key may reach the login screen')
  assert.match(result.results.find((r: { id: string }) => r.id === 'login').why, /pressed nothing: the first screen is not the theme picker/)
  assert.equal(await endsSoon(pid), true, 'the stand in must be gone after the stop')
})

test('Mac and Linux: the theme picker gets its one Enter, and the login screen behind it is read', { skip: posixSkip, timeout: 60_000 }, async () => {
  const { result, pressed, pid } = await paintSh(THEME_SCREEN, LOGIN_SCREEN)
  assert.equal(pressed, true)
  assert.deepEqual(result.results.map((r: { id: string; ok: boolean; why: string }) => [r.id, r.ok, r.why]), [['theme', true, ''], ['login', true, '']])
  assert.equal(await endsSoon(pid), true, 'the stand in must be gone after the stop')
})

test('Mac and Linux: a claude that exits while its first screen is read is reported with its exit code', { skip: posixSkip, timeout: 60_000 }, async () => {
  const t = throwaway(scratchDir('helper-check-posix-'), 'k')
  const out = await paint({ platform: process.platform, command: '/bin/sh', args: ['-c', 'sleep 1; exit 3'], t, env: cleanEnv({ t, claudeDir: '/bin' }), steps: ['read', 'enter', 'read'], approve: yes, pluginRoot: repoRoot })
  assert.deepEqual([out.screens, out.stop], [[], 'claude exited at start (exit code 3)'])
})

test('Mac and Linux: a claude that ignores the stop is still ended, with what it started', { skip: posixSkip, timeout: 60_000 }, async () => {
  const { result, pid, backup } = await paintSh(LOGIN_SCREEN, THEME_SCREEN, { deaf: true })
  assert.equal(result.results.find((r: { id: string }) => r.id === 'login').ok, false)
  assert.doesNotMatch(result.line, /could not stop/)
  assert.equal(await endsSoon(pid), true, 'the stand in must be gone after the stop')
  assert.equal(await endsSoon(backup), true, 'and so must what it started')
})

test('Mac and Linux: a program whose own child holds its output past its time is ended with that child, not waited on', { skip: onWindows && 'Mac and Linux only', timeout: 30_000 }, async () => {
  const began = Date.now()
  const out = await execCollect('/bin/sh', ['-c', 'sleep 8 & echo $!'], { timeoutMs: 1_000 })
  assert.equal(out.timedOut, true)
  assert.ok(Date.now() - began < 5_000, `took ${Date.now() - began} ms`)
  assert.equal(await endsSoon(Number(out.stdout.trim())), true, 'the child that held the output must be gone')
})

test('Mac and Linux: a child that ends in time is waited for, and one left running with no output is ended when the program is done', { skip: onWindows && 'Mac and Linux only', timeout: 30_000 }, async () => {
  const waited = await execCollect('/bin/sh', ['-c', '(sleep 1; echo late) & echo early'], { timeoutMs: 10_000 })
  assert.deepEqual([waited.timedOut, waited.stdout.split('\n').filter(Boolean)], [false, ['early', 'late']])
  const left = await execCollect('/bin/sh', ['-c', 'sleep 8 >/dev/null 2>&1 & echo $!'], { timeoutMs: 10_000 })
  assert.equal(left.timedOut, false)
  assert.equal(await endsSoon(Number(left.stdout.trim())), true, 'what the program left running must be gone')
})
