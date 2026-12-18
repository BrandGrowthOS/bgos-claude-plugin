/**
 * scripts/helper-check.mjs: does every Helper job still work on the Claude Code installed here?
 *
 * The command reads each Helper rule's words FROM THE RULE'S OWN SOURCE (the gate block, the limit
 * screen reader, the watcher's transcript reader, the Windows gate helper, the launcher, the status
 * parser) and asks the installed Claude Code for them: by painting the screens that need no login in a
 * throwaway config folder, by a signed out print turn, and, for the screens only a real account reaches,
 * by finding the words in Claude Code's own text. These tests pin the pure halves on fakes and on the
 * recorded paints in test/fixtures/gate-paints.json. The Tcl half runs under expect or tclsh where one is
 * installed, as test/gate-block.test.ts does. The promises about keys and stops are pinned on fakes everywhere
 * and on real processes on the platform at hand, with a stand in for Claude Code that notes any key it gets.
 *
 * Run: npx tsx --test test/helper-check.test.ts
 */
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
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
  claudeDeps,
} from '../scripts/helper-check.mjs'
import * as claudeRun from '../scripts/helper-check-claude.mjs'
import { findTcl, runTcl, scriptArgv, cleanEnv, streamEnd, execCollect, runSteps, startKept, posixProc, windowsProc, paint, throwaway } from '../scripts/helper-check-claude.mjs'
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

test('the line says N of N pass, or which job failed and why, and counts words not found apart from failures', () => {
  const ok = [{ id: 'a', title: 'job a', ok: true, why: '' }, { id: 'b', title: 'job b', ok: true, why: '' }]
  assert.equal(summaryLine('2.1.352', ok), 'Helper check on Claude Code 2.1.352: 2 of 2 pass')
  const bad = [...ok, { id: 'c', title: 'job c', ok: false, why: 'no "x"' }, { id: 'd', title: 'job d', ok: false, why: 'could not run: y' }]
  assert.equal(summaryLine('2.1.352', bad), 'Helper check on Claude Code 2.1.352: 2 of 4 pass, 2 fail. FAIL job c: no "x"; FAIL job d: could not run: y')
  const unsure = [...ok, { id: 'e', title: 'job e', ok: false, confirm: true, why: 'w gone' }, { id: 'c', title: 'job c', ok: false, why: 'no "x"' }]
  assert.equal(summaryLine('2.1.352', unsure), 'Helper check on Claude Code 2.1.352: 2 of 4 pass, 1 fail, 1 to confirm on a real screen. FAIL job c: no "x"; CONFIRM job e: w gone')
  const onlyUnsure = [...ok, { id: 'e', title: 'job e', ok: false, confirm: true, why: 'w gone' }]
  assert.equal(summaryLine('2.1.352', onlyUnsure), 'Helper check on Claude Code 2.1.352: 2 of 3 pass, 1 to confirm on a real screen. CONFIRM job e: w gone')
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

test('the live job passes only on a notice surely there within the block\'s wait, and a read that came too late is never a pass', () => {
  const live = { first: 'live', gate: '-', readable: '-', selected: '-', number: '-', named: '-', live: '1', signedout: '0', words: 'bypass permissions on' }
  const told = { ...live, signedout: '1', words: 'bypass permissions on Not logged in · run /login' }
  const nothing = { ...live, first: 'none', live: '0', words: '' }
  assert.equal(screenVerdict('live', told, { past: told, late: told, waitS: 3 }).ok, true)
  // Surely not there when the wait was over, and there later: the block reads this start as live.
  const late = screenVerdict('live', live, { past: live, late: told, waitS: 3 })
  assert.equal(late.ok, false)
  assert.match(late.why, /after the 3 s/)
  assert.match(late.why, /reads as live/)
  // There by the time the wait was surely over, but not surely there before: this read cannot say.
  for (const sure of [live, nothing]) {
    const slow = screenVerdict('live', sure, { past: told, late: told, waitS: 3 })
    assert.equal(slow.ok, false)
    assert.match(slow.why, /^could not run: the screen was read too slowly/)
  }
  const never = screenVerdict('live', live, { past: live, late: live, waitS: 3 })
  assert.equal(never.ok, false)
  assert.match(never.why, /cannot tell this session is signed out/)
  assert.match(screenVerdict('live', nothing, { past: nothing, late: nothing, waitS: 3 }).why, /no live footer/)
})

test('the pre-seeded start is painted once and read before the block\'s wait is over, after it, and well after it', async () => {
  const live = { first: 'live', gate: '-', readable: '-', selected: '-', number: '-', named: '-', live: '1', signedout: '0', words: 'bypass permissions on' }
  const told = { ...live, signedout: '1' }
  const ask = async (rows: unknown[]) => {
    const asked: unknown[] = []
    const deps = {
      status: async () => SIGNED_OUT,
      paint: async (name: string, steps: string[]) => {
        asked.push([name, steps])
        return { screens: ['a', 'b', 'c', 'd'], stop: null }
      },
      gate: async () => rows,
    }
    const result = await runCheck({ only: ['live', 'preseed'], sources: sources(), claude: { version: '2.1.352', text: Buffer.alloc(0) }, tcl: { file: 'tclsh', args: [] }, deps })
    assert.deepEqual(asked, [['preseed', ['read', 'by:3000', 'after:3000', 'after:20000']]])
    assert.equal(result.results.find((r: { id: string }) => r.id === 'preseed').ok, true)
    return result.results.find((r: { id: string }) => r.id === 'live')
  }
  // The job reads the second screen for its pass, the third for "the wait is over", the fourth for "well after it".
  assert.equal((await ask([live, told, told, told])).ok, true)
  assert.match((await ask([live, live, told, told])).why, /read too slowly/)
  assert.match((await ask([live, live, live, told])).why, /after the 3 s/)
  assert.match((await ask([live, live, live, live])).why, /cannot tell this session is signed out/)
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
  assert.match(accountReadVerdict({ read: true, signedIn: false }, '{"loggedIn": true, "authMethod": "api_key"}', keys).why, /read as signed in/)
  const v = accountReadVerdict({ read: true, signedIn: false }, '{"signedIn": false, "authMethod": "none"}', keys)
  assert.equal(v.ok, false)
  assert.match(v.why, /loggedIn/)
})

// -- running Claude Code ------------------------------------------------------------------------------------

/** The only variables a throwaway run may carry, per platform. Anything else reaching it is a leak. */
const WIN_KEYS = [
  'APPDATA', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDE_CONFIG_DIR', 'ComSpec', 'CommonProgramFiles', 'DISABLE_AUTOUPDATER',
  'DISABLE_ERROR_REPORTING', 'DISABLE_TELEMETRY', 'HOME', 'LOCALAPPDATA', 'NUMBER_OF_PROCESSORS', 'OS', 'PATH', 'PATHEXT',
  'PROCESSOR_ARCHITECTURE', 'PSModulePath', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'SystemDrive',
  'SystemRoot', 'TEMP', 'TMP', 'USERPROFILE', 'windir',
]
const POSIX_KEYS = [
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDE_CONFIG_DIR', 'DISABLE_AUTOUPDATER', 'DISABLE_ERROR_REPORTING', 'DISABLE_TELEMETRY',
  'HOME', 'LANG', 'PATH', 'TERM', 'TMPDIR', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME',
]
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
    sessionText: () => '',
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
      await deps.paint('trust', ['read'], {})
      await deps.paint('bypass', ['read'], {})
      await deps.gate(['x'])
      await deps.printTurns()
      assert.deepEqual([...new Set(seen.map((s) => s.what))].sort(), ['exec', 'paint', 'preseed', 'print', 'signedIn', 'tcl', 'version'])
      const allowed = platform === 'win32' ? WIN_KEYS : POSIX_KEYS
      for (const { what, env } of seen) {
        for (const key of Object.keys(env)) assert.ok(allowed.includes(key), `${platform} ${what} passes ${key}`)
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

test('runCheck runs only the jobs asked for, and a words job whose words are not found says so plainly, apart from a failure', async () => {
  const text = Buffer.from(fullText().replace('Stop and wait for limit to reset', 'Stop and wait'), 'latin1')
  const result = await runCheck({ only: ['limit', 'account'], sources: sources(), claude: { version: '2.1.352', text } })
  assert.equal(result.code, 3)
  assert.equal(
    result.line,
    'Helper check on Claude Code 2.1.352: 1 of 2 pass, 1 to confirm on a real screen. CONFIRM usage limit screen: "Stop and wait for limit to reset" not found in Claude Code\'s text; may still be painted, confirm on a real screen',
  )
  const limit = result.results.find((r: { id: string }) => r.id === 'limit')
  assert.deepEqual([limit.ok, limit.confirm], [false, true])
  const green = await runCheck({ only: ['limit'], sources: sources(), claude: { version: '2.1.352', text: Buffer.from(fullText(), 'latin1') } })
  assert.deepEqual([green.code, green.line], [0, 'Helper check on Claude Code 2.1.352: 1 of 1 pass'])
  // A real failure next to it still makes the run a failure.
  const both = await runCheck({ only: ['limit', 'theme'], sources: sources(), claude: { version: '2.1.352', text }, tcl: null })
  assert.equal(both.code, 1)
  assert.match(both.line, /0 of 2 pass, 1 fail, 1 to confirm on a real screen\. FAIL start screen: first run theme: could not run: .*; CONFIRM usage limit screen: /)
})

test('a job that could not run is a failure with its reason, never a pass', async () => {
  const result = await runCheck({ only: ['theme'], sources: sources(), claude: { version: '2.1.352', text: Buffer.alloc(0) }, tcl: null })
  assert.equal(result.code, 1)
  assert.match(result.line, /0 of 1 pass, 1 fail\. FAIL start screen: first run theme: could not run: /)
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
    /trust/.test(s) ? { first: 'answer', gate: 'trust', readable: '1', selected: 'avoid', number: '-', order: 'avoid', words: s } :
    /Bypass/.test(s) ? { first: 'answer', gate: 'bypass', readable: '1', selected: 'avoid', number: '-', order: 'avoid', words: s } :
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
  assert.deepEqual(out, { screens: [THEME_SCREEN, LOGIN_SCREEN], stop: null, started: null })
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

test('the check presses nothing beyond its one Enter on the first run theme picker', async () => {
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
  child.kill = (sig?: string) => (child.kills.push(sig ?? 'SIGTERM'), true)
  return child
}
function fakeSys(child: ReturnType<typeof fakeChild>) {
  const sys = {
    pgrep: [] as string[][],
    signals: [] as [number, string][],
    spawn: () => child,
    spawnSync: (cmd: string, args: string[]) => (sys.pgrep.push([cmd, ...args]), { stdout: '4243\n' }),
    kill: (pid: number, sig: string) => {
      sys.signals.push([pid, sig])
    },
  }
  return sys
}
const posixOn = (child: ReturnType<typeof fakeChild>, sys: ReturnType<typeof fakeSys>) =>
  posixProc({ platform: 'linux', command: '/opt/claude', args: [], t: { project: '/t/project' }, env: {}, sys, quietMs: 50 })

test('Mac and Linux: the stop ends script and the claude under it, and touches nothing once script has gone', async () => {
  const child = fakeChild()
  const sys = fakeSys(child)
  const proc = posixOn(child, sys)
  assert.deepEqual(await proc.who(), { state: 'ours' })
  await proc.stop()
  assert.deepEqual(sys.pgrep, [['pgrep', '-P', '4242']])
  assert.deepEqual(sys.signals, [[4243, 'SIGTERM']])
  assert.deepEqual(child.kills, ['SIGTERM'])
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
  const kept = { pid: 1, start: '1', who: async () => ({ state: 'ours' }), stop: async () => ({ stopped: true }), close: async () => {} }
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

test('Windows: what the check starts keeps its own files in the throwaway home, never in the folder the command was run from', { skip: !onWindows && 'Windows only', timeout: 60_000 }, async () => {
  const { t, env } = winRun()
  const out = await execCollect('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "[Environment]::GetFolderPath('LocalApplicationData'); [Environment]::GetFolderPath('ApplicationData')"], { env, timeoutMs: 30_000 })
  assert.deepEqual(out.stdout.trim().split(/\r?\n/), [join(t.home, 'AppData', 'Local'), join(t.home, 'AppData', 'Roaming')])
})

test('Windows: a program that exits at start is reported with its exit code and never stopped', { skip: !onWindows && 'Windows only', timeout: 60_000 }, async (ctx) => {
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

test('Windows: the stop ends the program the check started, by the handle it holds', { skip: !onWindows && 'Windows only', timeout: 60_000 }, async (ctx) => {
  const { t, env } = winRun()
  const kept = await held(ctx, { command: powershell, args: ['-NoProfile', '-Command', 'Start-Sleep -Seconds 60'], cwd: t.project, env, dir: t.root })
  assert.deepEqual(await kept.who(), { state: 'ours' })
  assert.equal(await stillRuns(kept.pid, kept.start), true)
  assert.equal((await kept.stop()).stopped, true)
  assert.equal(await stillRuns(kept.pid, kept.start), false, 'the program must be gone after the stop')
  await kept.close()
})

test('Windows: a process that is not the one launched (name or start time differ) is never stopped', { skip: !onWindows && 'Windows only', timeout: 60_000 }, async (ctx) => {
  const { t, env } = winRun()
  // Launched as powershell but expected as claude: the stand in for a number Windows gave to another program.
  const kept = await held(ctx, { command: powershell, args: ['-NoProfile', '-Command', 'Start-Sleep -Seconds 5'], cwd: t.project, env, dir: t.root, expectName: 'claude' })
  assert.deepEqual(await kept.who(), { state: 'other', name: 'powershell' })
  assert.equal((await kept.stop()).stopped, false)
  assert.equal(await stillRuns(kept.pid, kept.start), true, 'a program the check does not know as its own must keep running')
  await kept.close()
  assert.equal(await stillRuns(kept.pid, kept.start), true, 'closing the keeper must not stop it either')
  await sleep(6_000)
  assert.equal(await stillRuns(kept.pid, kept.start), false, 'it ends by itself')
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

test('Windows: a first screen that is the login screen gets no key, through the Helper\'s reader and the gate block', { skip: (!onWindows || !tcl) && 'Windows with a tclsh only', timeout: 120_000 }, async () => {
  const { result, pressed, started } = await paintFake(LOGIN_SCREEN, THEME_SCREEN)
  assert.equal(pressed, false, 'no key may reach the login screen')
  const login = result.results.find((r: { id: string }) => r.id === 'login')
  assert.match(login.why, /pressed nothing: the first screen is not the theme picker \(the gate block took it as the login screen/)
  assert.equal(await stillRuns(started.pid, started.start), false, 'the stand in was stopped')
})

test('Windows: the theme picker gets its one Enter, and the login screen behind it is read', { skip: (!onWindows || !tcl) && 'Windows with a tclsh only', timeout: 120_000 }, async () => {
  const { result, pressed, started } = await paintFake(THEME_SCREEN, LOGIN_SCREEN)
  assert.equal(pressed, true)
  assert.deepEqual(result.results.map((r: { id: string; ok: boolean; why: string }) => [r.id, r.ok, r.why]), [['theme', true, ''], ['login', true, '']])
  assert.equal(await stillRuns(started.pid, started.start), false, 'the stand in was stopped')
})

test('Windows: a claude that exits while its first screen is read is reported with its exit code, and read no more', { skip: !onWindows && 'Windows only', timeout: 120_000 }, async () => {
  const { t, env } = winRun()
  const began = Date.now()
  // Paints nothing, then exits 3 after about three seconds (ping ends before cmd does, so nothing is left behind).
  const out = await paint({ platform: 'win32', command: `${system32}\\cmd.exe`, args: ['/d', '/c', 'ping -n 4 127.0.0.1 >nul & exit 3'], t, env, steps: ['read', 'enter', 'read'], approve: yes, pluginRoot: repoRoot })
  assert.equal(out.stop, 'claude exited at start (exit code 3)')
  assert.deepEqual(out.screens, [])
  assert.ok(Date.now() - began < 30_000, `noticed after ${Date.now() - began} ms`)
})

// -- Mac and Linux: script and a stand in, for real ----------------------------------------------------------------

const posixSkip = (onWindows || spawnSync('pgrep', ['-P', '1']).error !== undefined || spawnSync('script', ['--version']).error !== undefined) && 'Mac or Linux with script and pgrep only'

/**
 * A stand in for claude: one sh that paints `first`, waits for one line, notes the key and paints `then`. It ends by
 * itself after 20 s, key or no key, so a check whose stop does nothing fails a test and never hangs the run.
 */
async function paintSh(first: string, then: string) {
  const t = throwaway(scratchDir('helper-check-posix-'), 'k')
  const env = cleanEnv({ t, claudeDir: '/bin' })
  const file = (name: string) => join(t.root, name)
  writeFileSync(file('first.txt'), first)
  writeFileSync(file('then.txt'), then)
  writeFileSync(file('fake-claude.sh'), ['echo $$ > "$1/pid.txt"', '(sleep 20; kill $$) &', 'cat "$1/first.txt"', 'read -r line', 'echo pressed > "$1/pressed.txt"', 'cat "$1/then.txt"', 'sleep 40', ''].join('\n'))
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
  return { result, pressed: existsSync(file('pressed.txt')), pid: Number(readFileSync(file('pid.txt'), 'utf8')) }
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
