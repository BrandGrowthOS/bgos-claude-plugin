/**
 * scripts/helper-check.mjs: does every Helper job still work on the Claude Code installed here?
 *
 * The command reads each Helper rule's words FROM THE RULE'S OWN SOURCE (the gate block, the limit
 * screen reader, the watcher's transcript reader, the Windows gate helper, the launcher, the status
 * parser) and asks the installed Claude Code for them: by painting the screens that need no login in a
 * throwaway config folder, by a signed out print turn, and, for the screens only a real account reaches,
 * by finding the words in Claude Code's own text. These tests pin the pure halves on fakes and on the
 * recorded paints in test/fixtures/gate-paints.json. The Tcl half runs under expect or tclsh where one is
 * installed, as test/gate-block.test.ts does.
 *
 * Run: npx tsx --test test/helper-check.test.ts
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  regexFragments,
  readGateRules,
  readLimitRules,
  readEnvelopeWords,
  readWin32Marker,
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
} from '../scripts/helper-check.mjs'
import { findTcl, runTcl, scriptArgv, cleanEnv, streamEnd } from '../scripts/helper-check-claude.mjs'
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
})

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
  assert.deepEqual(Object.keys(rules.refuse).sort(), ['account', 'login', 'theme'])
  assert.deepEqual(regexFragments(rules.refuse.account), [['Started as another account'], ['Logged in as']])
  assert.deepEqual(regexFragments(rules.refuse.theme), [['Choose the text style']])
  assert.deepEqual(regexFragments(rules.refuse.login), [['Select login method']])
  assert.deepEqual(Object.keys(rules.answer).sort(), ['bypass', 'channels', 'resume', 'trust'])
  assert.deepEqual([rules.answer.trust.want, rules.answer.trust.avoid], ['Yes', 'exit'])
  assert.deepEqual([rules.answer.channels.want, rules.answer.channels.avoid], ['using', 'Exit'])
  assert.deepEqual([rules.answer.resume.want, rules.answer.resume.avoid], ['recommended', 'as-is'])
  assert.deepEqual(regexFragments(rules.answer.channels.pattern), [['development channels'], ['Enter to confirm', 'enter to confirm']])
  assert.match(rules.signedOut, /^Not\$\{hoai_gap\}logged\$\{hoai_gap\}in$/)
})

test('a changed rule is read as changed: the check follows the block, not a copy of its words', () => {
  const moved = block.replace('set hoai_account_words "Started${hoai_gap}as${hoai_gap}another${hoai_gap}account', 'set hoai_account_words "Continue${hoai_gap}this${hoai_gap}session')
  assert.notEqual(moved, block)
  assert.deepEqual(regexFragments(readGateRules(moved).refuse.account), [['Continue this session'], ['Logged in as']])
  assert.throws(() => readGateRules(block.replace(/hoai_refuse theme/g, 'hoai_refuse_x theme')), /theme/)
})

test('the limit screen, the transcript envelope, the Windows gate marker and the status keys come from their own files', () => {
  const s = sources()
  const limit = readLimitRules(s.limitScreen)
  assert.deepEqual(Object.keys(limit).sort(), ['FOOTER_RE', 'LIMIT_LINE_RE', 'SAFE_CHOICE_RE', 'TITLE_RE'])
  assert.deepEqual(regexFragments(limit.SAFE_CHOICE_RE), [['Stop and wait for limit to reset']])
  assert.deepEqual(readEnvelopeWords(s.watcherCheckup), { kinds: ['authentication_failed', 'rate_limit'], resetPath: ['apiErrorParams', 'rate_limit_info', 'resetsAt'] })
  assert.equal(readWin32Marker(s.win32Gate), 'Loading development channels')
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
    'Started as another account', 'Logged in as',
    'WARNING: Loading development channels', 'I am using this for local development', 'Exit', 'enter to confirm',
    'Resuming the full session', 'Resume from summary (recommended)', 'Resume full session as-is',
    "You've hit your", 'limit', 'What do you want to do?', 'Stop and wait for limit to reset',
    'rate_limit', 'apiErrorParams', 'rate_limit_info', 'resetsAt',
  ].join('\u0000')
}

test('each words job is green on a text that has its words, and only it goes red when one of its words is gone', () => {
  const jobs = wordsJobs(sources())
  assert.deepEqual(jobs.map((j: { id: string }) => j.id).sort(), ['account', 'channels', 'limit', 'resume'])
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
  assert.deepEqual(ids, ['theme', 'login', 'account', 'trust', 'bypass', 'channels', 'resume', 'live', 'limit', 'expired', 'flags', 'preseed', 'status'])
  assert.equal(new Set(JOBS.map((j: { title: string }) => j.title)).size, JOBS.length)
  for (const job of JOBS) assert.doesNotMatch(job.title, /[\u2013\u2014]/)
})

test('the line says N of N pass, or which job failed and why', () => {
  const ok = [{ id: 'a', title: 'job a', ok: true, why: '' }, { id: 'b', title: 'job b', ok: true, why: '' }]
  assert.equal(summaryLine('2.1.352', ok), 'Helper check on Claude Code 2.1.352: 2 of 2 pass')
  const bad = [...ok, { id: 'c', title: 'job c', ok: false, why: 'no "x"' }, { id: 'd', title: 'job d', ok: false, why: 'could not run: y' }]
  assert.equal(summaryLine('2.1.352', bad), 'Helper check on Claude Code 2.1.352: 2 of 4 pass. FAIL job c: no "x"; FAIL job d: could not run: y')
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
  assert.deepEqual([rows[2].first, rows[2].gate], ['refuse', 'account'])
  assert.deepEqual([rows[3].first, rows[3].gate, rows[3].readable], ['answer', 'channels', '1'])
  assert.deepEqual([rows[4].first, rows[4].live, rows[4].signedout], ['live', '1', '0'])
  assert.deepEqual([rows[5].first, rows[5].signedout], ['live', '1'])
  assert.deepEqual([rows[6].first, rows[6].gate, rows[6].readable, rows[6].selected], ['answer', 'trust', '1', 'avoid'])
  // The verdict each paint job gives on such a row.
  assert.equal(screenVerdict('theme', rows[0]).ok, true)
  assert.equal(screenVerdict('theme', rows[1]).ok, false)
  assert.equal(screenVerdict('login', rows[1]).ok, true)
  assert.equal(screenVerdict('trust', rows[6]).ok, true)
  assert.match(screenVerdict('trust', rows[6]).why, /Down, then Enter/)
  assert.equal(screenVerdict('bypass', rows[6]).ok, false)
  assert.equal(screenVerdict('live', rows[5]).ok, true)
  assert.equal(screenVerdict('live', rows[4]).ok, false)
  assert.equal(screenVerdict('preseed', rows[4]).ok, true)
  assert.equal(screenVerdict('preseed', rows[6]).ok, false)
  assert.match(screenVerdict('preseed', rows[6]).why, /trust/)
})

test('the time the block gives Claude Code to say it is signed out comes from the block', () => {
  assert.equal(readGateRules(block).signedOutWaitS, 3)
  const longer = block.replace(/(if \{\$hoai_outcome eq "live"\} \{\s*\n\s*set timeout )3/, '$115')
  assert.notEqual(longer, block)
  assert.equal(readGateRules(longer).signedOutWaitS, 15)
})

test('a signed out notice that comes after the block stopped waiting is red: that start reads as live', () => {
  const live = { first: 'live', gate: '-', readable: '-', selected: '-', number: '-', named: '-', live: '1', signedout: '0', words: 'bypass permissions on' }
  const told = { ...live, signedout: '1', words: 'bypass permissions on Not logged in · run /login' }
  assert.equal(screenVerdict('live', told, { late: told, waitS: 3 }).ok, true)
  const late = screenVerdict('live', live, { late: told, waitS: 3 })
  assert.equal(late.ok, false)
  assert.match(late.why, /after the 3 s/)
  assert.match(late.why, /reads as live/)
  const never = screenVerdict('live', live, { late: live, waitS: 3 })
  assert.equal(never.ok, false)
  assert.match(never.why, /cannot tell this session is signed out/)
})

test('the pre-seeded start is painted once and read at the block\'s wait and well after it', async () => {
  const live = { first: 'live', gate: '-', readable: '-', selected: '-', number: '-', named: '-', live: '1', signedout: '0', words: 'bypass permissions on' }
  const told = { ...live, signedout: '1' }
  const asked: unknown[] = []
  const deps = {
    paint: async (name: string, steps: string[]) => {
      asked.push([name, steps])
      return ['a', 'b', 'c']
    },
    gate: async () => [live, live, told],
  }
  const result = await runCheck({ only: ['live', 'preseed'], sources: sources(), claude: { version: '2.1.352', text: Buffer.alloc(0) }, tcl: { file: 'tclsh', args: [] }, deps })
  assert.deepEqual(asked, [['preseed', ['read', 'after:3000', 'after:20000']]])
  assert.equal(result.results.find((r: { id: string }) => r.id === 'preseed').ok, true)
  assert.match(result.results.find((r: { id: string }) => r.id === 'live').why, /after the 3 s/)
})

test('a POSIX paint at a time holds what the stream held by then', () => {
  const chunks = [{ t: 500, end: 13 }, { t: 1_000, end: 1_500 }, { t: 10_900, end: 1_770 }]
  assert.equal(streamEnd(chunks, 4_000), 1_500)
  assert.equal(streamEnd(chunks, 20_000), 1_770)
  assert.equal(streamEnd(chunks, 100), 0)
})

test('a screen the block does not take is red with what the block saw, not green', () => {
  const row = { first: 'unrecognised', gate: '', readable: '0', selected: 'unknown', number: '', named: 'unknown', live: '0', signedout: '0', words: 'Choose the text stile' }
  const v = screenVerdict('theme', row)
  assert.equal(v.ok, false)
  assert.match(v.why, /Choose the text stile/)
  assert.equal(screenVerdict('trust', { ...row, first: 'answer', gate: 'trust', readable: '0' }).ok, false)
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

test('the account read passes only on a read that answered and still carries the keys the Helper reads', () => {
  const keys = ['loggedIn', 'authMethod']
  const json = '{"loggedIn": false, "authMethod": "none", "apiProvider": "firstParty"}'
  assert.deepEqual(accountReadVerdict({ read: true, signedIn: false }, json, keys), { ok: true, why: '' })
  assert.equal(accountReadVerdict({ read: false }, json, keys).ok, false)
  assert.equal(accountReadVerdict({ read: true, signedIn: true }, json, keys).ok, false)
  const v = accountReadVerdict({ read: true, signedIn: false }, '{"signedIn": false, "authMethod": "none"}', keys)
  assert.equal(v.ok, false)
  assert.match(v.why, /loggedIn/)
})

// -- running Claude Code ------------------------------------------------------------------------------------

test('a throwaway run gets a made up environment: no key, token or folder of the person running the check', () => {
  const t = { home: '/t/home', config: '/t/config', tmp: '/t/tmp', project: '/t/project' }
  const leaky = { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'sk-x', ANTHROPIC_AUTH_TOKEN: 'y', CLAUDE_CODE_OAUTH_TOKEN: 'z', CLAUDE_CONFIG_DIR: '/real/.claude', HOME: '/real' }
  const env = cleanEnv({ t, claudeDir: '/opt/claude', platform: 'linux', from: leaky })
  for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']) assert.equal(env[name], undefined, name)
  assert.equal(env.CLAUDE_CONFIG_DIR, '/t/config')
  assert.equal(env.HOME, '/t/home')
  assert.equal(env.DISABLE_AUTOUPDATER, '1')
  assert.ok(env.PATH.startsWith('/opt/claude'))
  const win = cleanEnv({ t, claudeDir: 'C:\\c', platform: 'win32', from: { SystemRoot: 'C:\\Windows', Path: 'C:\\x', USERPROFILE: 'C:\\Users\\you' } })
  assert.equal(win.USERPROFILE, '/t/home')
  assert.equal(win.SystemRoot, 'C:\\Windows')
  assert.ok(win.PATH.startsWith('C:\\c;'))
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

test('runCheck runs only the jobs asked for and says which one failed', async () => {
  const text = Buffer.from(fullText().replace('Stop and wait for limit to reset', 'Stop and wait'), 'latin1')
  const result = await runCheck({ only: ['limit', 'account'], sources: sources(), claude: { version: '2.1.352', text } })
  assert.equal(result.code, 1)
  assert.equal(result.line, 'Helper check on Claude Code 2.1.352: 1 of 2 pass. FAIL usage limit screen: Claude Code has no "Stop and wait for limit to reset"')
  const green = await runCheck({ only: ['limit'], sources: sources(), claude: { version: '2.1.352', text: Buffer.from(fullText(), 'latin1') } })
  assert.deepEqual([green.code, green.line], [0, 'Helper check on Claude Code 2.1.352: 1 of 1 pass'])
})

test('a job that could not run is a failure with its reason, never a pass', async () => {
  const result = await runCheck({ only: ['theme'], sources: sources(), claude: { version: '2.1.352', text: Buffer.alloc(0) }, tcl: null })
  assert.equal(result.code, 1)
  assert.match(result.line, /0 of 1 pass\. FAIL start screen: first run theme: could not run: /)
})
