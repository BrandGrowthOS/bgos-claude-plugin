/**
 * lib/gate-block.tcl: the ONE copy of the rules for answering Claude Code's
 * first-run screens, shared by the hoai launcher (bin/hoai-core.mjs) and the
 * always-on supervisor (bin/bgos-agent).
 *
 * WHY THIS FILE EXISTS (2026-09-21, all measured against Claude Code 2.1.278).
 * Both launchers used to press Enter on the word "confirm". Folder trust and
 * the bypass warning list "No, exit" FIRST, so that Enter declined them: claude
 * exited in two seconds, expect exited 0, and nothing was printed. The
 * supervisor added up to two blind Enters on timeout. And the keys that DO
 * accept the trust gate (Down, Enter) select "Exit" on the dev-channels gate. So
 * there is no single key that is safe on every screen, and the only safe rule
 * is: read the screen, derive the key from it, send nothing otherwise.
 *
 * Two layers of test. The static ones pin the rules in the text. The
 * behavioural ones run the real file under a real `expect` against a simulator
 * that paints a screen and records the exact bytes it is sent, because a rule
 * that reads well and sends the wrong byte is the defect this replaces. They
 * return early where `expect` is not installed (a minimal Linux image).
 *
 * Run: npm test, or npx tsx --test test/gate-block.test.ts
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { expectBin, tclshBin } from './helpers/gate-expect'
import { twinGate, twinKnownScreens } from './helpers/gate-known-screens'
import { chatsAbove, hostileFrames } from './helpers/hostile-frames'
import { drawn, oldChatFrames, saysMore, type Frame } from './helpers/old-chat-frames'
import { scratchDir } from './helpers/scratch-dirs'
import { QUESTION_UNDER_BOX, UNDER_BOX, chatUnder, underBoxRows } from './helpers/account-screens'
import { questionRow } from '../lib/account-screen.mjs'
import * as checkModule from '../scripts/helper-check.mjs'
import * as questionsModule from '../scripts/helper-check-questions.mjs'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const blockPath = join(repoRoot, 'lib', 'gate-block.tcl')
const paintsPath = join(repoRoot, 'test', 'fixtures', 'gate-paints.json')
const oldChatPath = join(repoRoot, 'test', 'fixtures', 'old-chat-questions.json')
const oldNumbersPath = join(repoRoot, 'test', 'fixtures', 'old-chat-numbers.json')
const gateStartsPath = join(repoRoot, 'test', 'fixtures', 'gate-starts.json')
const block = readFileSync(blockPath, 'utf8')
const code = block
  .split('\n')
  .filter((line) => !/^\s*#/.test(line))
  .join('\n')

// -- static rules -------------------------------------------------------------

test('gate block: every send lives inside hoai_answer, so no key is sent to a screen that was not read', () => {
  const procStart = code.indexOf('proc hoai_answer')
  assert.ok(procStart >= 0, 'hoai_answer must exist')
  const procEnd = code.indexOf('\n}\n', procStart)
  const outside = code.slice(0, procStart) + code.slice(procEnd)
  assert.doesNotMatch(outside, /\bsend\b/, 'a send outside hoai_answer is a key pressed without reading the screen')
  const inside = code.slice(procStart, procEnd)
  assert.deepEqual(
    inside.match(/\bsend\b.*/g),
    ['send -- "\\x1b\\[B"', 'send -- "\\r"'],
    'exactly the row rule\'s Down and its Enter: no digit, and nothing at all on the account screens',
  )
})

test('account rule: the account branch can only wait, refuse or recognize a live chat', () => {
  const answer = code.slice(code.indexOf('proc hoai_answer'), code.indexOf('\n}\n', code.indexOf('proc hoai_answer')))
  // The row rule's branch ends in its Enter and a return; what follows is the account screens'.
  const rule = 'if {$gate ne "account" && $gate ne "copy"} {'
  assert.equal(answer.split(rule).length, 2)
  const branch = answer.slice(answer.indexOf(rule))
  const end = branch.indexOf('\n    return\n  }\n')
  assert.ok(end > 0, 'the row rule\'s branch returns')
  const body = branch.slice(end + '\n    return\n  }\n'.length)
  assert.ok(body.length > 100, 'the account branch is where this test cuts it')
  // everything read since the screen began is kept, through a quiet second, and read whole before it is named
  assert.ok(body.indexOf('set hoai_account_raw "$hoai_pending$lead$body"') < body.indexOf('hoai_wait_quiet'))
  assert.match(body, /hoai_account_settle/)
  assert.match(body, /set hoai_outcome "gate-refused:\$gate"$/)
  assert.doesNotMatch(body, /\bsend\b|lappend hoai_answered/)
})

test('gate block: the timeout and the unrecognised-screen branches never send', () => {
  const lines = code.split('\n')
  const timeoutLines = lines.filter((line) => /^\s*timeout\b/.test(line))
  assert.ok(timeoutLines.length >= 1)
  for (const line of timeoutLines) assert.doesNotMatch(line, /send/, line)
  const catchAll = lines.filter((line) => /-re "\(\.\*\)\$\{hoai_footer\}"/.test(line))
  assert.equal(catchAll.length, 1, 'one rule for every screen with a gate\'s footer')
  assert.doesNotMatch(catchAll[0]!, /send|hoai_answer/, catchAll[0])
  assert.match(catchAll[0]!, /hoai_asked/)
  const proc = code.slice(code.indexOf('proc hoai_asked'), code.indexOf('while {$hoai_outcome eq ""}'))
  assert.doesNotMatch(proc, /\bsend\b/)
  assert.match(proc, /gate-unrecognised/)
})

test('gate block: a gate is its FOOTER phrase, not the bare word, and the match buffer is big enough to hold one', () => {
  // Found by review: hoai resumes sessions, so a transcript that says "can you
  // confirm the booking" is painted above the prompt. Keyed on the bare word,
  // the supervisor called that an unanswerable gate and killed a healthy agent.
  assert.match(code, /set hoai_footer "\\\[Ee\\\]nter\$\{hoai_gap\}to\$\{hoai_gap\}confirm"/)
  assert.doesNotMatch(code, /\)confirm\}/, 'no rule may key on the bare word any more')
  // The default buffer is 2000 bytes; a long paint pushed the gate word out before its footer arrived.
  assert.match(code, /^match_max 100000$/m)
  // Signed out is the PHRASE with gaps. The supervisor exits on it, and "/login" alone shows up in tips.
  assert.match(code, /-re "Not\$\{hoai_gap\}logged\$\{hoai_gap\}in"/)
  assert.doesNotMatch(code, /-re \{\/login\}/)
})

test('gate block: no word starts a rule that sends a key: the main loop knows a live session, the account screens, the two it refuses and a footer, and reads the rest by its rows', () => {
  // Until 0.92.75 "safety", "Bypass" and "development channels" each had a pattern that ran from that word, wherever it
  // stood, to the next footer of any screen, and the key came from a word of each option in between.
  const loop = code.slice(code.indexOf('while {$hoai_outcome eq ""} {'), code.indexOf('eof {', code.indexOf('while {$hoai_outcome eq ""} {')))
  assert.deepEqual(
    [...loop.matchAll(/-re (?:"((?:[^"\\]|\\.)*)"|(\{[a-z]+\}))\s+\{ (.*?) \}\s*$/gm)].map((m) => `${m[1] ?? m[2]} => ${m[3]}`),
    [
      '{experimental} => hoai_saw_live',
      '{connecting} => hoai_saw_live',
      'bypass${hoai_gap}permissions${hoai_gap}on => hoai_saw_live',
      '${hoai_account_words}.* => hoai_answer account $expect_out(0,string) [hoai_lead]',
      '${hoai_copy_words}.* => hoai_answer copy    $expect_out(0,string) [hoai_lead]',
      '${hoai_login_words}.* => hoai_refuse login   $expect_out(0,string)',
      '${hoai_theme_words}.* => hoai_refuse theme   $expect_out(0,string)',
      '(.*)${hoai_footer} => hoai_asked $expect_out(1,string)',
      '(.*${hoai_press}.*) => hoai_asked $expect_out(1,string)',
    ],
  )
  // hoai_asked reads the rows, and hands on only a question whose heading and footer stand there.
  const asked = code.slice(code.indexOf('proc hoai_asked'), code.indexOf('\n}\n', code.indexOf('proc hoai_asked')))
  assert.match(asked, /lassign \[hoai_question \$raw\] name state\n\s*if \{\$name ne "" && \$state ne "wait"\} \{ hoai_answer \$name \$raw \} else \{ hoai_unnamed \$body \$raw \}/)
  assert.doesNotMatch(code, /hoai_selected|hoai_option_number|string first \$want|string first \$avoid/, 'no key by a word of an option, its number or the order of paint')
})

test('gate block: the row rule sends its one Down only on a question that reads as recorded, and its Enter only once the whole of it reads the same with the marker moved', () => {
  const answer = code.slice(code.indexOf('proc hoai_answer'), code.indexOf('\n}\n', code.indexOf('proc hoai_answer')))
  const from = answer.indexOf('if {$gate ne "account" && $gate ne "copy"} {')
  const rule = answer.slice(from, answer.indexOf('\n    return\n  }\n', from))
  assert.ok(rule.length > 0 && rule.length < answer.length)
  const at = (text: string) => {
    assert.equal(rule.split(text).length, 2, text)
    return rule.indexOf(text)
  }
  // settle, read twice, stop on anything but `yes`, and only then a key
  assert.ok(at('hoai_wait_quiet') < at('lassign [hoai_read_twice $known body] gate state rows enter'))
  assert.match(rule, /if \{\$gate eq ""\} \{[\s\S]*?\n\s*return\n\s*\}\n\s*if \{\$state ne "yes" \|\| [^\n]+\} \{[\s\S]*?\n\s*return\n\s*\}\n/)
  assert.ok(at('if {$state ne "yes" ||') < at('send -- "\\x1b\\[B"'))
  // the Down: only where the second option is the wanted one, four at most, and nothing sent while one is on its way
  assert.match(rule, /while \{\$enter eq "second" && \$state ne "moved"\} \{\n\s*set until 0\n\s*if \{\[incr downs\] <= 4\} \{\n\s*send -- "\\x1b\\\[B"\n\s*set until \[expr \{\[clock seconds\] \+ 15\}\]\n\s*\}/)
  const wait = rule.slice(at('while {$state eq ""} {'), at('append body $painted'))
  assert.doesNotMatch(wait, /\bsend\b/)
  assert.match(wait, /hoai_no_key "gate-selection-stuck:\$gate"/)
  // what ends that wait: this very question, read twice, nothing but the marker other than at the first read, and that
  // read on its second option, or painted on the first one anew
  assert.match(wait, /set all "\$body\$painted"\n[\s\S]*?lassign \[hoai_read_twice \$known all\] up now rows\n[\s\S]*?\n\s*if \{\$up eq \$gate && \(\$now eq "moved" \|\| \(\$now eq "yes" && \[regexp -- \$hoai_mark \$painted\]\)\) &&\n\s*\[string map \[list "\\u276f " ""\] \[join \$rows "\\n"\]\] eq \$first\} \{ set state \$now \}/)
  assert.ok(rule.lastIndexOf('send -- "\\r"') > at('append body $painted'))
  // Two reads that differ are no screen to press a key on.
  const twice = code.slice(code.indexOf('proc hoai_read_twice'), code.indexOf('\n}\n', code.indexOf('proc hoai_read_twice')))
  assert.match(twice, /set first \[\$known \$body\]\n\s*expect \{\n\s*-timeout 0\n[\s\S]*?set second \[\$known \$body\]\n\s*if \{\$first ne \$second\} \{ return \[list \[lindex \$second 0\] changed /)
})

test('gate block: the row readers the known screens replaced are gone, and a start up gate must be a known screen whole (ACCTSCREEN8)', () => {
  for (const gone of ['proc hoai_option_number', 'proc hoai_options', 'proc hoai_trust_option', 'proc hoai_text_rows', '"digit"']) {
    assert.ok(!code.includes(gone), `${gone} is gone`)
  }
  assert.doesNotMatch(code, /send -- \$number|send -- "?[0-9]"?\s*$/m)
  assert.match(code, /proc hoai_known_screens \{\}/)
  assert.match(code, /if \{\[hoai_known_screen \$gate \$rows\] eq ""\} \{ return \{\} \}/)
  // The old chat questions stand under a chat, so they are the only ones read without it.
  assert.match(code, /if \{\$name in \{channels bypass trust\} && !\[llength \[hoai_gate_frame \$name \$raw\]\]\} \{ return \[list \$name no \$rows ""\] \}/)
})

test('gate block: no key goes out until the screen has been quiet, and the supervisor can ask for longer', () => {
  // MEASURED 2026-09-22 on a signed-in config: a Down sent within about 100 ms of
  // the footer painting is painted and NOT honoured, and the Enter a second
  // later declines. So the first key waits for a quiet second, not a fixed delay.
  const answer = code.slice(code.indexOf('proc hoai_answer'))
  assert.ok(answer.indexOf('hoai_wait_quiet') > 0, 'hoai_answer must wait for quiet')
  assert.ok(answer.indexOf('hoai_wait_quiet') < answer.indexOf('send --'), 'and it must do so BEFORE the first key')
  assert.doesNotMatch(answer.slice(0, answer.indexOf('send --')), /\bsleep 1\b/, 'a fixed settle is the timing bet this replaced')
  assert.match(code, /proc hoai_wait_quiet \{\} \{[\s\S]*?-timeout 1[\s\S]*?if \{\$hoai_extra_settle > 0\} \{ sleep \$hoai_extra_settle \}/)
  assert.match(code, /if \{!\[info exists hoai_extra_settle\]\} \{ set hoai_extra_settle 0 \}/, 'a consumer that sets nothing gets no extra wait')
})

test('gate block: each gate is answered at most once, so a word in the live banner cannot type into the REPL', () => {
  // "channels" reappears in the live banner. Measured: a bare re-match sent five
  // Enters into a live session before this guard existed.
  assert.match(code, /lsearch -exact \$hoai_answered \$gate/)
  assert.match(code, /\[expr \{\$state eq "yes" \? "gate-repeated" : "gate-unreadable"\}\]:\$gate/)
})

test('gate block: the live footer is matched as words with escapes allowed between them', () => {
  // Measured: the same footer arrives as "bypass permissions on" on one paint
  // and as bypass<ESC>[13Gpermissions<ESC>[25Gon on another.
  assert.match(code, /bypass\$\{hoai_gap\}permissions\$\{hoai_gap\}on/)
  assert.doesNotMatch(code, /\{\(\?i\)bypass permissions on\}/)
})

test('gate block: no em or en dashes', () => {
  assert.doesNotMatch(block, /[\u2013\u2014]/)
})

test('gate block: every byte is ASCII, so a glyph it matches is written as an escape and reads the same under any locale', () => {
  // The block is embedded in an expect script that a launchd job with no LANG also runs; the marker
  // and the rule are matched by escapes for the decoded character and its raw UTF-8 bytes.
  const at = [...block].findIndex((ch) => ch.charCodeAt(0) > 0x7f)
  assert.equal(at, -1, `a non-ASCII character at offset ${at}: ${JSON.stringify(block.slice(Math.max(0, at - 30), at + 10))}`)
})

// -- behaviour, under a real expect --------------------------------------------

/**
 * These tests return early where expect is not installed, and an early return reports PASS. So CI
 * sets HOAI_REQUIRE_EXPECT=1 (and installs expect), which turns a missing expect into a failure
 * instead of a green run that executed none of the tests that prove which byte is sent.
 */
function requireExpect(): void {
  assert.notEqual(process.env.HOAI_REQUIRE_EXPECT, '1', 'HOAI_REQUIRE_EXPECT=1 but expect is not installed')
}

const SIMULATOR = `
// SIMULATION, not Claude Code: paint one gate, repaint the selection marker on every Down the way
// the real TUI does, record the raw bytes received, and go "live" only if Enter lands on the
// WANTED option (otherwise leave, as the real CLI does), so the block's decisions are visible.
const fs = require('node:fs')
const [mode, keyFile, paintFile, pidFile] = process.argv.slice(2)
// Its own pid (the pty tests): they write into the terminal once it is up, and check it is gone.
if (pidFile) fs.writeFileSync(pidFile, String(process.pid))
// The account screen's whole recording, replayed (replay:<lag ms>): the old chat above it in every
// frame, each recorded repaint written <lag> after the one key that drew it, any other key ignored.
const REPLAY = String(mode).startsWith('replay:') ? JSON.parse(fs.readFileSync(paintFile, 'utf8')).paints : null
// A RECORDED paint (test/fixtures/gate-paints.json): written as it was, and each key acted on as
// the fixture says the real CLI does (a digit picks and confirms its numbered option at once).
const PAINT = String(mode).startsWith('paint:') ? JSON.parse(fs.readFileSync(paintFile, 'utf8')).paints[mode.slice(6)] : null
// A RECORDED START (walk:<name>, test/fixtures/old-chat-questions.json): what Claude Code painted before the first key,
// and after each key what it painted next, each piece at its recorded time; a key the recording did not have draws nothing.
const WALK = String(mode).startsWith('walk:') ? JSON.parse(fs.readFileSync(paintFile, 'utf8')).starts[mode.slice(5)] : null
const WALK_KEYS = { enter: '\\r', down: '\\x1b[B', up: '\\x1b[A' }
let walkedKeys = 0
const walkPaint = (i) => { for (const piece of WALK.parts[i]) setTimeout(() => process.stdout.write(piece.text), piece.t) }
const M = '\\u276f'
const ACCOUNT_HEAD = 'This session belongs to another account\\r\\n\\r\\n Started as    owner-a@example.com\\r\\n Logged in as  owner-b@example.com\\r\\n'
const ACCOUNT_OPTS = ['Exit Claude Code', 'Change login', 'Copy to owner-b@example.com and continue', "Continue, and don't ask again for owner-a@example.com \\u2192 owner-b@example.com"]
const COPY_HEAD = (login) => 'Copy this session to ' + login + '?\\r\\n\\r\\n Continuing this conversation in a new account shares its history, including the files that Claude read, with that account.\\r\\n'
const GATES = {
  'trust-no-first':   { head: 'Accessing workspace:\\r\\n Quick safety check: Is this a project you trust?', opts: ['No, exit', 'Yes, I trust this folder'], want: 1 },
  'trust-yes-first':  { head: 'Accessing workspace:\\r\\n Quick safety check: Is this a project you trust?', opts: ['Yes, I trust this folder', 'No, exit'], want: 0 },
  'trust-reset':      { head: 'Accessing workspace:\\r\\n Quick safety check: Is this a project you trust?', opts: ['No, exit', 'Yes, I trust this folder'], want: 1 },
  // a Down is acted on, and drawn never, or only after 3 s
  'trust-no-repaint': { head: 'Accessing workspace:\\r\\n Quick safety check: Is this a project you trust?', opts: ['No, exit', 'Yes, I trust this folder'], want: 1, repaintMs: null, lifeMs: 30000 },
  'trust-slow-repaint': { head: 'Accessing workspace:\\r\\n Quick safety check: Is this a project you trust?', opts: ['No, exit', 'Yes, I trust this folder'], want: 1, repaintMs: 3000, lifeMs: 30000 },
  'bypass-no-first':  { head: 'WARNING: Claude Code running in Bypass Permissions mode', opts: ['No, exit', 'Yes, I accept'], want: 1 },
  // round 5 G4: the bypass words with an option that is not one of its two: the right words to press, wrong labels
  'bypass-unknown-no':  { head: 'WARNING: Claude Code running in Bypass Permissions mode', opts: ['Delete this folder and exit', 'Yes, I accept'], want: -1 },
  'bypass-extra-yes':   { head: 'WARNING: Claude Code running in Bypass Permissions mode', opts: ['No, exit', 'Yes, I accept and delete this folder'], want: -1 },  'channels':         { head: 'WARNING: Loading development channels\\r\\n is for local channel development only.', opts: ['1. I am using this for local development', '2. Exit'], want: 0 },
  'channels-flipped': { head: 'WARNING: Loading development channels\\r\\n is for local channel development only.', opts: ['1. Exit', '2. I am using this for local development'], want: 1 },
  'trust-twice':      { head: 'Accessing workspace:\\r\\n Quick safety check: Is this a project you trust?', opts: ['No, exit', 'Yes, I trust this folder'], want: 1 },
  'decline-reworded': { head: 'Quick safety check: Is this a project you trust?', opts: ['No, leave', 'Yes, I trust this folder'], want: -1 },
  'resume':           { head: 'Resuming the full session will consume a substantial portion. We recommend resuming from a summary.', opts: ['1. Resume from summary (recommended)', '2. Resume full session as-is'], want: 0 },
  'resume-flipped':   { head: 'Resuming the full session will consume a substantial portion. We recommend resuming from a summary.', opts: ['1. Resume full session as-is', '2. Resume from summary (recommended)'], want: 1 },
  'unknown-gate':     { head: 'Claude Code would like to enable shiny new telemetry.', opts: ['Decline', 'Allow'], want: -1 },
  'trust-reworded':   { head: 'Quick safety check: do you vouch for this place?', opts: ['Nope', 'Sure thing'], want: -1 },
  // Claude Code 2.1.341 paints the footer in lowercase (seen live 2026-12-10, an account switch stranded agents)
  'channels-lower':   { head: 'WARNING: Loading development channels\\r\\n is for local channel development only.', opts: ['1. I am using this for local development', '2. Exit'], want: 0, foot: ' enter to confirm \\u00b7 esc to cancel' },
  'trust-lower':      { head: 'Accessing workspace:\\r\\n Quick safety check: Is this a project you trust?', opts: ['No, exit', 'Yes, I trust this folder'], want: 1, foot: ' enter to confirm \\u00b7 esc to cancel' },
  'unknown-lower':    { head: 'Claude Code would like to enable shiny new telemetry.', opts: ['Decline', 'Allow'], want: -1, foot: ' enter to confirm \\u00b7 esc to cancel' },
  // gatefix3: a notice that asks for Enter with no confirm footer, and the dev channels gate whose
  // live footer follows the Enter only after 18 s (past the block's 12 s, inside a supervised wait)
  'update-notice':    { head: 'Claude Code has been updated to 2.2.0', opts: ["What's new: faster start up"], want: -1, foot: ' Press Enter to continue' },
  'channels-slow-live': { head: 'WARNING: Loading development channels\\r\\n is for local channel development only.', opts: ['1. I am using this for local development', '2. Exit'], want: 0, liveMs: 18000, lifeMs: 30000 },
  // The account screen after the Claude login on this computer changed: words recorded on real
  // 2.1.352 (test/fixtures/gate-paints.json account-2.1.352), the layout the other gates use. Enter
  // on Copy to <login> and continue paints the confirm screen (next), whose marker starts below
  // Continue (sel). Up moves the marker too.
  'account-copy':       { head: ACCOUNT_HEAD, opts: ACCOUNT_OPTS, want: 2, next: 'copy', foot: ' enter to confirm \\u00b7 esc to exit' },
  'account-on-dontask': { head: ACCOUNT_HEAD, opts: ACCOUNT_OPTS, want: 2, sel: 3, next: 'copy', foot: ' enter to confirm \\u00b7 esc to exit' },
  'account-copy-other': { head: ACCOUNT_HEAD, opts: ACCOUNT_OPTS, want: 2, next: 'copy-other', foot: ' enter to confirm \\u00b7 esc to exit' },
  // the form that says "your current account" (gate-paints.json account-your-current): its three rows
  'account-current':    { head: ACCOUNT_HEAD.replace('owner-b@example.com', 'your current account'), opts: ACCOUNT_OPTS.slice(0, 2).concat('Copy to your current account and continue'), want: 2, next: 'copy-current', foot: ' enter to confirm \\u00b7 esc to exit' },
  'copy-current':       { head: COPY_HEAD('your current account'), opts: ['Continue', 'Go Back'], want: 0, sel: 1, foot: ' enter to confirm \\u00b7 esc to cancel' },
  'copy':               { head: COPY_HEAD('owner-b@example.com'), opts: ['Continue', 'Go Back'], want: 0, sel: 1, foot: ' enter to confirm \\u00b7 esc to cancel' },
  'copy-other':         { head: COPY_HEAD('owner-c@example.com'), opts: ['Continue', 'Go Back'], want: 0, sel: 1, foot: ' enter to confirm \\u00b7 esc to cancel' },
}
if (mode === 'dies') process.exit(0)
// a claude too old for the launch flag: it prints this and exits 1 at once (board row 84296679)
if (mode === 'rejects-flag') { process.stdout.write("error: unknown option '--dangerously-load-development-channels'\\r\\n"); process.exit(1) }
const LIVE = '\\r\\n\\x1b[3G\\x1b[6Gbypass\\x1b[13Gpermissions\\x1b[25Gon\\r\\n'
let gate = GATES[mode]
let sel = gate?.sel ?? 0, downs = 0, got = Buffer.alloc(0)
const lines = () => gate.opts.map((o, i) => ' ' + (i === sel ? M : ' ') + ' ' + o).join('\\r\\n')
const paintGate = () => process.stdout.write(gate.head + '\\r\\n' + lines() + '\\r\\n' + (gate.foot ?? ' Enter to confirm') + '\\r\\n')
// Every screen is read as a terminal shows it: a repaint goes back over the options AND the footer
// under them, and ends where the first paint did.
const repaint = () => '\\x1b[' + (gate.opts.length + 1) + 'A' + lines() + '\\r\\n' + (gate.foot ?? ' Enter to confirm') + '\\r\\n'
const save = () => fs.writeFileSync(keyFile, got.toString('hex') || 'none')
if (process.stdin.isTTY) process.stdin.setRawMode(true)
let enters = 0
process.stdin.on('data', (d) => {
  got = Buffer.concat([got, d])
  save()
  if (WALK) {
    if (walkedKeys < WALK.keys.length && d.toString('latin1') === WALK_KEYS[WALK.keys[walkedKeys]]) walkPaint(++walkedKeys)
    return
  }
  if (PAINT) return paintKeys(d.toString('latin1'))
  if (REPLAY) {
    if (steps.length && d.toString('latin1') === steps[0][0]) setTimeout(() => process.stdout.write(steps.shift()[1]), Number(mode.slice(7)))
    return
  }
  const text = d.toString('latin1')
  if (gate && text.includes('\\x1b[B')) {
    sel = (sel + 1) % gate.opts.length
    downs += 1
    if (gate.repaintMs === undefined) process.stdout.write(repaint())
    else if (gate.repaintMs !== null) { const drawn = repaint(); setTimeout(() => process.stdout.write(drawn), gate.repaintMs) }
    // a VISIBLE reset: the marker goes back to the declining option once, with no key pressed
    if (mode === 'trust-reset' && downs === 1) setTimeout(() => { sel = 0; process.stdout.write(repaint()) }, 300)
  }
  if (gate && text.includes('\\x1b[A')) {
    sel = (sel + gate.opts.length - 1) % gate.opts.length
    process.stdout.write(repaint())
  }
  if (text.includes('\\r')) {
    enters += 1
    // the SAME gate painted again after it was answered: the block must not answer it twice
    if (mode === 'trust-twice' && enters === 1) { sel = 0; setTimeout(() => process.stdout.write(gate.head + '\\r\\n' + lines() + '\\r\\n Enter to confirm\\r\\n'), 200); return }
    // the wanted option of a screen that leads to another: that screen, painted after the key
    if (gate && sel === gate.want && gate.next) { setTimeout(() => { gate = GATES[gate.next]; sel = gate.sel ?? 0; paintGate() }, 200); return }
    if (gate && sel === gate.want) setTimeout(() => process.stdout.write(LIVE), gate.liveMs ?? 200)
    else setTimeout(() => process.exit(0), 100)
  }
})
if (gate) paintGate()
// a resumed transcript that SAYS confirm, then a perfectly healthy live footer a moment later
if (mode === 'resumed-transcript') { process.stdout.write('> Can you confirm the booking for Friday? Press Enter to confirm it.\\r\\n'); setTimeout(() => process.stdout.write(LIVE), 400) }
// signed IN, with a tip line that merely mentions /login
if (mode === 'login-tip') setTimeout(() => process.stdout.write(LIVE + ' Tip: run /login to switch accounts\\r\\n'), 200)
// signed in, and the old chat above the footer still holds the answer of a signed out time
if (mode === 'signed-in') setTimeout(() => process.stdout.write('  Not logged in . Please run /login\\r\\n' + LIVE), 200)
if (mode === 'signed-out') setTimeout(() => process.stdout.write(LIVE + '\\x1b[53GNot\\x1b[57Glogged\\x1b[64Gin\\x1b[69GRun\\x1b[73G/login\\r\\n'), 200)
// a screen the block will not answer: say what was SENT (nothing, if the rule holds) once it has had its chance
let paintDone = false
// A recorded screen with its keys (enterAt): each Down writes the next recorded repaint, and Enter does what
// it did with the marker on that row; Enter on the wanted row writes what followed it, then the notice
// that it is signed out, at their recorded times.
let row = 0
function paintKeys(text) {
  if (PAINT.enterAt) {
    if (paintDone) return
    if (text.includes('\\x1b[B') && row < PAINT.down.length) process.stdout.write(PAINT.down[row++])
    if (!text.includes('\\r')) return
    paintDone = true
    if (PAINT.enterAt[row] !== 'live') return void setTimeout(() => process.exit(0), 100)
    setTimeout(() => process.stdout.write(PAINT.live), PAINT.liveAfterEnterMs)
    setTimeout(() => process.stdout.write(PAINT.notice), PAINT.liveAfterEnterMs + PAINT.noticeAfterLiveMs)
    return
  }
  for (const ch of text) {
    const what = /[0-9]/.test(ch) ? PAINT.digits[ch] : ch === '\\r' ? PAINT.enter : null
    if (!what || paintDone) continue
    // 'typed' is a key that reached a live REPL as text: recorded, nothing happens on screen
    if (what === 'live') { paintDone = true; setTimeout(() => process.stdout.write(LIVE), 200) }
    if (what === 'exit') { paintDone = true; setTimeout(() => process.exit(0), 100) }
  }
}
const CHAT = '\\x1b[H\\x1b[2K> is the printer connecting again?\\r\\n\\x1b[2K  It prints.'
const steps = REPLAY
  ? [
      ...REPLAY['account-2.1.352'].down.map((paint) => ['\\x1b[B', paint]),
      ['\\r', CHAT + REPLAY['copy-confirm-2.1.352'].screen],
      ...REPLAY['copy-confirm-2.1.352'].up.map((paint) => ['\\x1b[A', paint]),
      ['\\r', '\\x1b[H\\x1b[J' + LIVE],
    ]
  : []
if (REPLAY) process.stdout.write(CHAT + REPLAY['account-2.1.352'].screen)
if (WALK) walkPaint(0)
if (PAINT) {
  process.stdout.write(PAINT.screen)
  if (PAINT.liveAfterMs) setTimeout(() => process.stdout.write(LIVE), PAINT.liveAfterMs)
  // a recorded signed out start: its notice, as long after the live footer as it came
  if (PAINT.notice && !PAINT.enterAt) setTimeout(() => process.stdout.write(PAINT.notice), PAINT.noticeAfterLiveMs)
}
if (!gate || gate.want < 0) setTimeout(save, 2500)
setTimeout(save, 1500)
setTimeout(() => process.exit(0), gate?.lifeMs ?? (PAINT || REPLAY || WALK ? 40000 : 20000))
`

const walkOf = (mode: string, paints: string): Walk | undefined =>
  mode.startsWith('walk:') ? JSON.parse(readFileSync(paints, 'utf8')).starts[mode.slice(5)] : undefined

function runBlock(
  mode: string,
  {
    recordsKeys = true,
    login,
    saved = false,
    signedOutWait = 3,
    paints = paintsPath,
    // a recorded start (walk:<name>): the window and the folder it was recorded in
    cols = walkOf(mode, paints)?.size[0] ?? 100,
    workdir = mode.startsWith('walk:') ? startedIn(walkOf(mode, paints)!) : paintedIn(mode.startsWith('paint:') ? JSON.parse(readFileSync(paints, 'utf8')).paints[mode.slice(6)].screen : '', cols ?? 80),
  }: { recordsKeys?: boolean; login?: string; saved?: boolean; signedOutWait?: number | null; cols?: number | null; paints?: string; workdir?: string | null } = {},
): Promise<{ outcome: string; answered: string; screen: string; keys: string }> {
  const dir = scratchDir('hoai-gate-')
  const sim = join(dir, 'sim.cjs')
  const keyFile = join(dir, 'keys.hex')
  const statusFile = join(dir, 'status.txt')
  const harness = join(dir, 'harness.exp')
  // The text this file read from lib/gate-block.tcl, so the static and the behaviour tests always
  // judge the same block.
  const blockCopy = join(dir, 'gate-block.tcl')
  writeFileSync(sim, SIMULATOR)
  writeFileSync(blockCopy, block)
  writeFileSync(
    harness,
    [
      'log_user 0',
      // The terminal the recorded screens were drawn in: 100 columns (round 5, B4). The gate reads the
      // width off the spawned terminal, as a real launch does; null: no size at all (a launch with no
      // terminal, where expect's own pty is 0 by 0 and Claude Code draws at 80).
      ...(cols === null ? [] : [`set stty_init "rows 30 columns ${cols}"`]),
      `spawn {${process.execPath}} {${sim}} {${mode}} {${keyFile}} {${paints}}`,
      // what the supervised launch sets from the agent's own .claude.json (bin/hoai-core.mjs)
      ...(login === undefined ? [] : [`set hoai_login_email {${login}}`]),
      ...(saved ? ['set hoai_saved_account 1'] : []),
      // the 3 s a person's own hoai gives the signed out notice (bin/hoai-core.mjs); null: the block's own wait
      ...(signedOutWait === null ? [] : [`set hoai_signed_out_wait ${signedOutWait}`]),
      // the folder the wrapped recordings were drawn in, where a real launch's gate reads its own (round 9); null: its own
      ...(workdir === null ? [] : [`set hoai_workdir {${workdir}}`]),
      `source {${blockCopy}}`,
      `set f [open {${statusFile}} w]`,
      'puts $f "$hoai_outcome|$hoai_answered|$hoai_screen"',
      'close $f',
      // The simulator writes what it was SENT 2.5 s after painting a screen the
      // block will not answer. Outlive that, or "nothing was sent" is vacuous.
      'sleep 3',
      'catch {close}',
      'catch {wait}',
    ].join('\n'),
  )
  return new Promise((resolve, reject) => {
    const child = spawn(expectBin!, ['-f', harness], { stdio: 'ignore' })
    child.on('error', reject)
    child.on('exit', (status) => {
      try {
        assert.equal(status, 0, `expect exited ${status} for ${mode}`)
        // The screen is last and may hold a "|" itself (tmux's XTVERSION reply: ^[P>|tmux 3.6a).
        const [outcome = '', answered = '', ...rest] = readFileSync(statusFile, 'utf8').trim().split('|')
        const screen = rest.join('|')
        if (recordsKeys) assert.ok(existsSync(keyFile), `the simulator never recorded its input for ${mode}`)
        resolve({ outcome, answered, screen, keys: recordsKeys ? readFileSync(keyFile, 'utf8') : '' })
      } catch (err) {
        reject(err)
      }
    })
  })
}

// Several seconds of real PTY time per run; the runner's default budget is 5 s.
const SLOW = { timeout: 90_000 }
// Many such runs in one test, under the 270 s the repo's runner gives a file without a finished test.
const MANY_RUNS = { timeout: 240_000 }

const DOWN = '1b5b42'
const DOWN_ENTER = '1b5b420d'
const ENTER = '0d'
const NOTHING = 'none'

test('behaviour: a gate whose DECLINING option is first gets Down then Enter', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const [trust, bypass] = await Promise.all([runBlock('trust-no-first'), runBlock('bypass-no-first')])
  assert.deepEqual([trust.outcome, trust.answered, trust.keys], ['live', 'trust', DOWN_ENTER])
  assert.deepEqual([bypass.outcome, bypass.answered, bypass.keys], ['live', 'bypass', DOWN_ENTER])
})

test('behaviour: the dev-channels gate gets Enter as painted today; a gate with its options the other way round was never recorded: no key, and it is named', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const [today, flipped, trust] = await Promise.all([runBlock('channels'), runBlock('channels-flipped'), runBlock('trust-yes-first')])
  assert.deepEqual([today.outcome, today.answered, today.keys], ['live', 'channels', ENTER])
  // Until 0.92.75 the key was worked out from a word of each option, wherever they stood.
  assert.deepEqual([flipped.outcome, flipped.answered, flipped.keys], ['gate-unreadable:channels', '', NOTHING])
  assert.deepEqual([trust.outcome, trust.answered, trust.keys], ['gate-unreadable:trust', '', NOTHING])
})

test('behaviour: the lowercase footer of Claude Code 2.1.341 ("enter to confirm") is still read as a gate', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const [channels, trust, unknown] = await Promise.all([runBlock('channels-lower'), runBlock('trust-lower'), runBlock('unknown-lower')])
  assert.deepEqual([channels.outcome, channels.answered, channels.keys], ['live', 'channels', ENTER])
  assert.deepEqual([trust.outcome, trust.answered, trust.keys], ['live', 'trust', DOWN_ENTER])
  // An unknown gate is still named, and still gets nothing.
  assert.match(unknown.outcome, /^gate-unrecognised/)
  assert.equal(unknown.keys, NOTHING)
})

test('behaviour: a selection that visibly goes BACK to the declining option is moved again, never confirmed there', SLOW, async () => {
  if (!expectBin) return requireExpect()
  // The marker returns to "No, exit" 300 ms after the first Down, with no key
  // pressed. Two options wrap, so getting back to "Yes" from there takes one more
  // Down; from the block's side that is Down (Yes), reset (No), Down (Yes).
  const reset = await runBlock('trust-reset')
  assert.equal(reset.outcome, 'live')
  assert.equal(reset.answered, 'trust')
  assert.equal(reset.keys, '1b5b421b5b420d', 'Down, then Down again after the reset, then Enter')
})

test('behaviour: a Down that draws no readable repaint is no move: no Enter follows it and no second Down, and the gate is named after 15 s', SLOW, async () => {
  if (!expectBin) return requireExpect()
  // It used to be taken at its word, and the Enter went wherever the marker really was.
  const blind = await runBlock('trust-no-repaint')
  assert.deepEqual([blind.outcome, blind.answered, blind.keys], ['gate-selection-stuck:trust', 'trust', DOWN])
})

test('behaviour: a repaint that comes 3 s after its Down is waited for: one Down, then Enter, never a second Down that would move the marker past the option', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const slow = await runBlock('trust-slow-repaint')
  assert.deepEqual([slow.outcome, slow.answered, slow.keys], ['live', 'trust', DOWN_ENTER])
})

test('behaviour: a gate painted AGAIN after it was answered is not answered twice', SLOW, async () => {
  if (!expectBin) return requireExpect()
  // The rule that stops a recurring word from typing Enters into a live REPL.
  // Review showed it was pinned by a regex over the source only: with the guard
  // dead but its words still present the whole suite stayed green.
  const twice = await runBlock('trust-twice')
  assert.equal(twice.outcome, 'gate-repeated:trust')
  assert.equal(twice.keys, DOWN_ENTER, 'one answer, and not one byte more')
})

test('behaviour: with only the WANTED option readable nothing is pressed, because "it is painted first" would be a guess', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const reworded = await runBlock('decline-reworded')
  assert.equal(reworded.outcome, 'gate-unreadable:trust')
  assert.equal(reworded.keys, NOTHING)
})

test('behaviour: the question about an old chat in its older words (Claude Code 2.1.278) was never recorded whole, so nobody knows what else it said: no key, whichever way round its rows stand', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const [older, flipped] = await Promise.all([runBlock('resume'), runBlock('resume-flipped')])
  for (const run of [older, flipped]) assert.deepEqual([run.outcome, run.answered, run.keys], ['gate-unrecognised', '', NOTHING])
  assert.match(older.screen, /Resume from summary \(recommended\)/)
})

test('behaviour: a resumed transcript that SAYS "confirm", and a tip that mentions /login, do not get a healthy session killed', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const [transcript, tip] = await Promise.all([runBlock('resumed-transcript'), runBlock('login-tip')])
  assert.deepEqual([transcript.outcome, transcript.answered, transcript.keys], ['live', '', NOTHING])
  assert.deepEqual([tip.outcome, tip.keys], ['live', NOTHING])
})

test('behaviour: a gate no rule recognises is named with its words, and NOT ONE byte is sent', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const unknown = await runBlock('unknown-gate')
  assert.equal(unknown.outcome, 'gate-unrecognised')
  assert.equal(unknown.answered, '')
  assert.equal(unknown.keys, NOTHING, 'nothing may be pressed on a screen that was not recognised')
  assert.match(unknown.screen, /shiny new telemetry/)
})

test('behaviour: a gate whose heading reads otherwise is a screen no rule knows: named with its words, not answered', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const reworded = await runBlock('trust-reworded')
  assert.equal(reworded.outcome, 'gate-unrecognised')
  assert.equal(reworded.keys, NOTHING)
  assert.match(reworded.screen, /vouch/)
})

test('behaviour: a claude that exits during startup is named, and a signed-out TUI is told apart from a working one', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const [died, signedOut, signedIn] = await Promise.all([runBlock('dies', { recordsKeys: false }), runBlock('signed-out'), runBlock('signed-in')])
  assert.equal(died.outcome, 'exited-during-startup')
  assert.equal(signedOut.outcome, 'live-but-not-signed-in')
  assert.equal(signedOut.keys, NOTHING)
  assert.deepEqual([signedIn.outcome, signedIn.keys], ['live', NOTHING])
})

test('behaviour: a claude that rejects the launch flag leaves its own words in the status, not a silent exit (board row 84296679)', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const rejected = await runBlock('rejects-flag', { recordsKeys: false })
  assert.equal(rejected.outcome, 'exited-during-startup')
  assert.match(rejected.screen, /unknown option '--dangerously-load-development-channels'/)
})

// -- gatefix1: recorded paints (test/fixtures/gate-paints.json) ---------------------------------
//
// An owner's Mac, 10 Dec 2026 19:08Z, after a reboot: the dev channels warning sat unanswered
// because tmux's replies to Claude Code's terminal queries were echoed as text over option 1
// (`^[P>|tmux 3.6a^[\^[[?1;2;4c^[[I^[[?997;1n`). The screen read only "2. Exit" and the footer;
// the block keyed on "using" and, by its rule, sent nothing. Measured on 2.1.341 here: a digit
// picks AND confirms its numbered option at once (1 goes live, 2 exits). The echo was the cause,
// and it is off now (hoai_quiet_tty, guarded in a pty below): the stream claude writes to expect
// was never damaged, only the screen. gatefix2: a lost line is NOT answered by inferring its number
// from the others. Only a line whose words were read is pressed (review rvgatefix1, finding 2).

test('recorded: the real 2.1.341 dev channels paint, terminal queries and all, is still answered as before', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const real = await runBlock('paint:channels-2.1.341')
  assert.deepEqual([real.outcome, real.answered, real.keys], ['live', 'channels', ENTER])
})

test('recorded: the dev channels gate with option 1 overwritten by echoed query replies gets NO key: its number is never inferred', SLOW, async () => {
  if (!expectBin) return requireExpect()
  // "2. Exit" is the only option read. "Exactly one number is missing, so it must be 1" is a
  // guess about words nobody read, and a digit picks and confirms at once.
  const clobbered = await runBlock('paint:channels-clobbered')
  assert.equal(clobbered.outcome, 'gate-unreadable:channels')
  assert.equal(clobbered.answered, '')
  assert.equal(clobbered.keys, NOTHING)
  assert.match(clobbered.screen, /2\. Exit/)
})

test('a future paint: a new marker glyph and option 1 reworded ("Continue without loading channels") gets NO key, although "2. Exit" is numbered', SLOW, async () => {
  if (!expectBin) return requireExpect()
  // Review rvgatefix1 finding 2: the inferred digit sent 1 here, which on the real CLI starts the
  // agent WITHOUT its channel. The wanted words ("using") are nowhere on this screen.
  const [reworded, three] = await Promise.all([runBlock('paint:channels-reworded'), runBlock('paint:channels-three-options')])
  assert.equal(reworded.outcome, 'gate-unreadable:channels')
  assert.equal(reworded.answered, '')
  assert.equal(reworded.keys, NOTHING)
  assert.match(reworded.screen, /Continue without loading channels/)
  // Three options, Exit numbered last, option 1 on the unknown glyph: 1 would be "Learn more".
  assert.equal(three.outcome, 'gate-unreadable:channels')
  assert.equal(three.keys, NOTHING)
  assert.match(three.screen, /Learn more/)
})

test('recorded: with Exit numbered 1 and the other option lost, nothing is sent', SLOW, async () => {
  if (!expectBin) return requireExpect()
  // "1. Exit" is readable and option 2 is junk: not the recorded rows.
  const flipped = await runBlock('paint:channels-clobbered-flipped')
  assert.equal(flipped.outcome, 'gate-unreadable:channels')
  assert.equal(flipped.keys, NOTHING)
  assert.match(flipped.screen, /1\. Exit/)
})

test('recorded: a resumed transcript that QUOTES the gate, "enter to confirm" and all, is not a gate: no key, and the session is live', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const [quoted, plain] = await Promise.all([runBlock('paint:transcript-quotes-gate'), runBlock('paint:transcript-lowercase-footer')])
  assert.deepEqual([quoted.outcome, quoted.keys], ['live', NOTHING])
  assert.equal(quoted.answered, '', 'a transcript is never recorded as an answered gate')
  assert.deepEqual([plain.outcome, plain.answered, plain.keys], ['live', '', NOTHING])
})

test('words never recorded: the old "Started as another account" screen is NOT answered, even for the login this computer uses now, and keeps its words private', SLOW, async () => {
  if (!expectBin) return requireExpect()
  // This older form comes from an incident report. It also waits for the owner.
  const [withFooter, noFooter] = await Promise.all([
    runBlock('paint:account-gate', { login: 'owner-b@example.com' }),
    runBlock('paint:account-gate-no-footer', { login: 'owner-b@example.com' }),
  ])
  for (const run of [withFooter, noFooter]) {
    assert.equal(run.outcome, 'gate-refused:account')
    assert.equal(run.answered, '')
    assert.equal(run.keys, NOTHING)
    assert.equal(run.screen, '')
  }
})

// -- gatefix3: start up screens with no "enter to confirm" footer --------------------------------

test('recorded: the theme picker and the login screen of a never set up Claude Code (2.1.346, no footer) are REFUSED with their words, and NOT ONE byte is sent', SLOW, async () => {
  if (!expectBin) return requireExpect()
  // Recorded on real 2.1.346 with an empty config folder (test/fixtures/gate-paints.json). Without
  // a footer the block timed out on them (no-live-marker) and a supervisor sat there for good.
  const [theme, login] = await Promise.all([runBlock('paint:theme-2.1.346'), runBlock('paint:login-2.1.346')])
  assert.equal(theme.outcome, 'gate-refused:theme')
  assert.equal(theme.keys, NOTHING)
  assert.match(theme.screen, /^Choose the text style that looks best with your terminal To change this later, run \/theme /, 'named from its heading, not the code sample below it')
  assert.equal(login.outcome, 'gate-refused:login')
  assert.equal(login.keys, NOTHING)
  assert.match(login.screen, /Select login method: .*1\. Claude account with subscription/)
})

test('behaviour: a screen that says "Press Enter to continue" and no rule knows is named with its words, and NOT ONE byte is sent', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const run = await runBlock('update-notice')
  assert.equal(run.outcome, 'gate-unrecognised')
  assert.equal(run.keys, NOTHING)
  assert.match(run.screen, /Claude Code has been updated to 2\.2\.0 .*Press Enter to continue/)
})

test('gate block: the refused screens are matched by their own words, footer or not, and no send reaches them', () => {
  for (const [gate, words] of [['login', 'hoai_login_words'], ['theme', 'hoai_theme_words']]) {
    assert.match(code, new RegExp(`-re "\\$\\{${words}\\}\\.\\*"\\s+\\{ hoai_refuse ${gate}\\s+\\$expect_out\\(0,string\\) \\}`), gate)
  }
  // Both account screens are detected before the generic gate rules.
  for (const [gate, words] of [['account', 'hoai_account_words'], ['copy', 'hoai_copy_words']]) {
    assert.match(code, new RegExp(`-re "\\$\\{${words}\\}\\.\\*"\\s+\\{ hoai_answer ${gate}\\s+\\$expect_out\\(0,string\\) \\[hoai_lead\\] \\}`), gate)
  }
  assert.match(code, /set hoai_copy_words "Copy\$\{hoai_gap\}this\$\{hoai_gap\}session\$\{hoai_gap\}to"/)
  assert.match(code, /set hoai_login_words "Select\$\{hoai_gap\}login\$\{hoai_gap\}method"/)
  assert.match(code, /set hoai_theme_words "Choose\$\{hoai_gap\}the\$\{hoai_gap\}text\$\{hoai_gap\}style"/)
  const refuse = code.slice(code.indexOf('proc hoai_refuse'), code.indexOf('\n}\n', code.indexOf('proc hoai_refuse')))
  assert.doesNotMatch(refuse, /\bsend\b/)
  // A "Press Enter" screen goes where an unknown footer screen goes: named, never answered.
  // (Its words run through the prompt line itself: "Press Enter to continue" is part of the screen.)
  assert.match(code, /-re "\(\.\*\$\{hoai_press\}\.\*\)"\s+\{ hoai_asked \$expect_out\(1,string\) \}/)
})

/**
 * The block's own word helpers (hoai_plain, hoai_has_words, hoai_prompt_name), run under expect on
 * raw paints: the definitions from `set hoai_gap` to the end of hoai_prompt_name, cut from the file
 * this test read, without the main loop. Each input is a file, so the bytes reach Tcl as written.
 */
function runHelpers(calls: { proc: string; raw: string }[]): Promise<string[]> {
  const dir = scratchDir('hoai-gate-helpers-')
  const from = block.indexOf('set hoai_gap ')
  const procAt = block.indexOf('proc hoai_prompt_name')
  const to = block.indexOf('\n}\n', procAt) + 3
  assert.ok(from >= 0 && procAt > from && to > procAt, 'the helpers are where this test cuts them')
  const lines = ['log_user 0', block.slice(from, to), `set out [open {${join(dir, 'out.txt')}} w]`, 'fconfigure $out -encoding utf-8']
  calls.forEach(({ proc, raw }, i) => {
    const input = join(dir, `in${i}.txt`)
    writeFileSync(input, raw)
    lines.push(`set f [open {${input}}]`, 'fconfigure $f -encoding utf-8', 'set raw [read $f]', 'close $f', `puts $out [${proc} $raw]`)
  })
  lines.push('close $out')
  const script = join(dir, 'helpers.exp')
  writeFileSync(script, lines.join('\n'))
  return new Promise((resolve, reject) => {
    const child = spawn(expectBin!, ['-f', script], { stdio: 'ignore' })
    child.on('error', reject)
    child.on('exit', (status) => {
      try {
        assert.equal(status, 0, `expect exited ${status}`)
        resolve(readFileSync(join(dir, 'out.txt'), 'utf8').split('\n').slice(0, calls.length))
      } catch (err) {
        reject(err)
      }
    })
  })
}

test('gate block: escapes that are not CSI are not words either (the init real 2.1.346 writes first, a title ended by ST, a tmux passthrough)', async () => {
  if (!expectBin) return requireExpect()
  // Review rvgatefix3 finding 2: hoai_plain turned `\e7` and `\e8` into the words "7 8", and an OSC
  // ended by ST or a DCS into words too. A cold start that wrote them before its first screen was
  // "painted words" at 12 s, so the block stopped waiting for that screen, and they were also the
  // first words of the named screen ("7 8 WARNING: Loading development channels ...").
  const INIT = '\x1b7\x1b[r\x1b8\x1b[?25h'
  const TITLE = '\x1b]0;claude\x1b\\'
  const PASSTHROUGH = '\x1bPtmux;\x1b\x1b]0;claude\x07\x1b\\'
  const CHARSET = '\x1b(B\x1b=\x1b>'
  // Review rvgatefix4 finding 3: the rule listed five shapes and every other escape was still words:
  // a reverse index (`ESC M`, read as "M"), a cursor style (`ESC [2 q`, a CSI with an intermediate
  // byte, read as "[2 q"), a colour with colons, an APC string, a bracketed paste mark.
  const REVERSE_INDEX = '\x1bM'
  const CURSOR_STYLE = '\x1b[2 q'
  const COLON_COLOUR = '\x1b[38:2:255:0:0m\x1b[0m'
  const APC = '\x1b_Gf=24;payload\x1b\\'
  const PASTE_MARKS = '\x1b[200~\x1b[201~'
  const out = await runHelpers([
    { proc: 'hoai_has_words', raw: INIT },
    { proc: 'hoai_has_words', raw: TITLE },
    { proc: 'hoai_has_words', raw: PASSTHROUGH },
    { proc: 'hoai_has_words', raw: CHARSET },
    { proc: 'hoai_has_words', raw: INIT + TITLE + PASSTHROUGH + CHARSET + '\x1b]0;claude\x07' },
    { proc: 'hoai_plain', raw: INIT + TITLE + PASSTHROUGH + 'WARNING: Loading development channels' },
    { proc: 'hoai_has_words', raw: REVERSE_INDEX },
    { proc: 'hoai_has_words', raw: CURSOR_STYLE },
    { proc: 'hoai_has_words', raw: REVERSE_INDEX + CURSOR_STYLE + COLON_COLOUR + APC + PASTE_MARKS },
    { proc: 'hoai_plain', raw: REVERSE_INDEX + CURSOR_STYLE + 'WARNING: Loading development channels' + COLON_COLOUR },
    // and words are still words
    { proc: 'hoai_has_words', raw: INIT + '\x1b[2J\x1b[H Welcome back\r\n' },
  ])
  assert.deepEqual(out, ['0', '0', '0', '0', '0', 'WARNING: Loading development channels', '0', '0', '0', 'WARNING: Loading development channels', '1'])
})

test('gate block: a control string ends at its own ST, so the words between a tmux passthrough and a later ST title are kept', async () => {
  if (!expectBin) return requireExpect()
  // Review rvgatefix4 finding 1: in a Tcl ARE an alternation makes the whole expression prefer the
  // longest match, so the "lazy" DCS branch `\x1bP.*?\x1b\\` ate everything from the first ESC P to
  // the LAST ESC \ in the text, gate words included: a passthrough, then a screen, then a title ended
  // by ST was no words at all ("" for the words, 0 for hoai_has_words).
  const PASSTHROUGH = '\x1bPtmux;\x1b\x1b]0;claude\x07\x1b\\'
  const TITLE = '\x1b]0;claude\x1b\\'
  const WORDS = 'WARNING: Loading development channels'
  const out = await runHelpers([
    { proc: 'hoai_plain', raw: PASSTHROUGH + 'Hello world' + TITLE + ' end' },
    { proc: 'hoai_plain', raw: PASSTHROUGH + WORDS + TITLE },
    { proc: 'hoai_has_words', raw: PASSTHROUGH + WORDS + TITLE },
    // a passthrough whose own ST is doubled inside it, then words, then a title
    { proc: 'hoai_plain', raw: '\x1bPtmux;\x1b\x1b_Gf=24\x1b\x1b\\\x1b\\' + WORDS + TITLE },
  ])
  assert.deepEqual(out, ['Hello world end', WORDS, '1', WORDS])
})

test('gate block: a screen with numbered options under the selection marker is a start up question, footer or not; words without one are not', async () => {
  if (!expectBin) return requireExpect()
  // Review rvgatefix3 finding 1: with no footer and no "Press Enter", only the login and theme
  // headings named a screen, so a reworded login screen or any other footerless menu was "" (no
  // prompt) and the supervised wait went on at once, leaving it up for good.
  const paints = JSON.parse(readFileSync(paintsPath, 'utf8')).paints as Record<string, { screen: string }>
  const login = paints['login-2.1.346']!.screen
  const MENU = '\x1b[2J\x1b[H Claude Code needs one choice before it starts\r\n\r\n\x1b[2G❯\x1b[4G1. Keep the old settings\r\n\x1b[4G2. Start from new settings\r\n'
  const out = await runHelpers([
    { proc: 'hoai_prompt_name', raw: login.replace('Select login method:', 'Choose how to sign in:') },
    { proc: 'hoai_prompt_name', raw: MENU },
    // the selection marker as the three raw bytes a launchd job with no LANG reads
    { proc: 'hoai_prompt_name', raw: MENU.replace('❯', 'â\u009d¯') },
    { proc: 'hoai_prompt_name', raw: login },
    // not a menu: no marker, a marker with no numbered option (a live prompt box), a number with no marker
    { proc: 'hoai_prompt_name', raw: 'Welcome back\r\n 1. Read the notes\r\n' },
    { proc: 'hoai_prompt_name', raw: '\x1b[2J\x1b[H Claude Code\r\n ❯ \r\n  ⏵⏵ skip permissions mode (shift+tab to cycle)\r\n' },
    { proc: 'hoai_prompt_name', raw: '❯ tmux 3.6a 1.5 2.0\r\n' },
  ])
  assert.deepEqual(out, ['unknown', 'unknown', 'unknown', 'login', '', '', ''])
})

test('gate block: a menu is the LAST selection marker painted sitting on a numbered option, so a past user message "1. ..." in a transcript is not one', async () => {
  if (!expectBin) return requireExpect()
  // Review rvgatefix4 finding 2: real 2.1.346 paints a past user message as `❯ 1. fix the login bug`
  // above the prompt box. The menu rule fired on any `❯ N. ` in the text, so a resumed session whose
  // live footer is reworded was named `unknown` after the supervised wait and its claude was ended.
  // In a live screen the last marker painted is the prompt box; in a menu it sits on an option.
  const LIVE_REWORDED = '  ⏵⏵ skip permissions mode (shift+tab to cycle)\r\n'
  const TRANSCRIPT = '\x1b[2J\x1b[H Claude Code\r\n\r\n❯ 1. fix the login bug\r\n  ⎿ Not logged in\r\n\r\n'
  const MENU = '\x1b[2J\x1b[H Claude Code needs one choice before it starts\r\n\r\n\x1b[2G❯\x1b[4G1. Keep the old settings\r\n\x1b[4G2. Start from new settings\r\n'
  const out = await runHelpers([
    // the transcript line above an empty prompt box: kept running
    { proc: 'hoai_prompt_name', raw: TRANSCRIPT + ' ❯ \r\n' + LIVE_REWORDED },
    // the same, the box placed by cursor moves and the marker as the three raw bytes
    { proc: 'hoai_prompt_name', raw: (TRANSCRIPT + '\x1b[2G❯\x1b[4G\r\n' + LIVE_REWORDED).replaceAll('❯', 'â\u009d¯') },
    // still menus: the marker on option 1, moved to option 2, and a menu painted after a transcript
    { proc: 'hoai_prompt_name', raw: MENU },
    { proc: 'hoai_prompt_name', raw: MENU + '\x1b[2A\x1b[2G \x1b[4G1. Keep the old settings\r\n\x1b[2G❯\x1b[4G2. Start from new settings\r\n' },
    { proc: 'hoai_prompt_name', raw: TRANSCRIPT + MENU },
  ])
  assert.deepEqual(out, ['', '', 'unknown', 'unknown', 'unknown'])
})

test('gate block: an unended control string is not a string, so it never runs across words to another string\'s BEL or ST', async () => {
  if (!expectBin) return requireExpect()
  // Review rvgatefix5 finding 1: inside a string the body allowed ESC and any byte but `\`, so a
  // title whose own BEL or ST never came ran on across CSIs, words and other escapes to the NEXT
  // terminator anywhere: an unended title, a menu, then a title ended by BEL was the one word "end".
  // Only a doubled ESC (the tmux passthrough's escaping) may sit inside a string. An unended
  // string then matches nothing: its intro is an escape and goes, its payload stays as words.
  const WORDS = 'Claude Code needs one more answer before it starts'
  const OPEN = '\x1b]0;title\r\n'
  const out = await runHelpers([
    { proc: 'hoai_plain', raw: OPEN + WORDS + '\x1b]0;t\x07 end' },
    // the same with a CSI between, and with the later title ended by ST
    { proc: 'hoai_plain', raw: OPEN + '\x1b[2J' + WORDS + '\x1b]0;t2\x07 end' },
    { proc: 'hoai_plain', raw: OPEN + WORDS + '\x1b]0;t\x1b\\ end' },
    { proc: 'hoai_has_words', raw: '\x1b]0;\x1b[2J' + WORDS + '\x1b]0;t\x07' },
    // the real passthrough (a doubled ESC inside, ended by the inner BEL) is still no words
    { proc: 'hoai_has_words', raw: '\x1bPtmux;\x1b\x1b]11;?\x07\x1b\\' },
  ])
  assert.deepEqual(out, [`0;title ${WORDS} end`, `0;title ${WORDS} end`, `0;title ${WORDS} end`, '1', '0'])
})

test('gate block: a menu is the last marker with words after it, so a marker repainted alone or a text box under the options does not hide it', async () => {
  if (!expectBin) return requireExpect()
  // Review rvgatefix5 finding 2: real 2.1.346 paints by diff (after the theme picker, the login
  // screen reuses its marker cell and paints no marker at all), so the last marker PAINTED is not
  // always the marker on screen. A footerless menu, then its marker cell repainted alone or a
  // prompt box under the options with only a rule below it, was "" and sat. A marker with no
  // words after it is skipped; in a live screen the box is followed by the footer's words.
  const MENU = '\x1b[2J\x1b[H Claude Code needs one choice before it starts\r\n\r\n\x1b[2G❯\x1b[4G1. Keep the old settings\r\n\x1b[4G2. Start from new settings\r\n'
  const LIVE_REWORDED = '  ⏵⏵ skip permissions mode (shift+tab to cycle)\r\n'
  const TRANSCRIPT = '\x1b[2J\x1b[H Claude Code\r\n\r\n❯ 1. fix the login bug\r\n  ⎿ Not logged in\r\n\r\n'
  const out = await runHelpers([
    // the marker cell repainted alone, plain and cursor-placed, and as the three raw bytes
    { proc: 'hoai_prompt_name', raw: MENU + '\x1b[3;3H❯\x1b[45;1H' },
    { proc: 'hoai_prompt_name', raw: (MENU + '\x1b[3;2H❯\r\n').replaceAll('❯', 'â\u009d¯') },
    // a text box painted under the options, with only rules around it. Since review rvgatefix6
    // finding 1 this is "" on purpose: a marker with a rule after it and no words is a prompt box,
    // and these are the same bytes as a numbered transcript line above an empty box in a live
    // session with no footer. No rule can name one and keep the other, and ending a healthy
    // session is the worse mistake, so the box ends the search.
    { proc: 'hoai_prompt_name', raw: MENU + '\r\n────────────────\r\n❯ \r\n────────────────\r\n' },
    // the round 5 transcript shapes stay "": the box is followed by the live footer's words
    { proc: 'hoai_prompt_name', raw: TRANSCRIPT + ' ❯ \r\n' + LIVE_REWORDED },
    { proc: 'hoai_prompt_name', raw: (TRANSCRIPT + '\x1b[2G❯\x1b[4G\r\n' + LIVE_REWORDED).replaceAll('❯', 'â\u009d¯') },
  ])
  assert.deepEqual(out, ['unknown', 'unknown', '', '', ''])
})

test('gate block: a marker with only a rule after it is a prompt box, so a numbered transcript line above an empty box is not a menu, footer or not', async () => {
  if (!expectBin) return requireExpect()
  // Review rvgatefix6 finding 1: the menu search skipped every marker with no words after it, so in
  // a live session whose footer is gone (or is only glyphs) it walked back past the empty prompt box
  // to the past message `❯ 1. fix the login bug` above it, named the screen `unknown` and ended a
  // healthy session. A marker with no words after it but a rule (U+2500) is the prompt box: it ends
  // the search and the screen is not a menu. A marker repainted alone (no rule) is still skipped.
  const RULE = '────────────────'
  const TRANSCRIPT = '\x1b[2J\x1b[H Claude Code\r\n\r\n❯ 1. fix the login bug\r\n  2. then run the tests\r\n\r\n⏺ Done, both.\r\n\r\n'
  const BOX = RULE + '\r\n❯ \r\n' + RULE + '\r\n'
  const LIVE_REWORDED = '  ⏵⏵ skip permissions mode (shift+tab to cycle)\r\n'
  const MENU = '\x1b[2J\x1b[H Claude Code needs one choice before it starts\r\n\r\n\x1b[2G❯\x1b[4G1. Keep the old settings\r\n\x1b[4G2. Start from new settings\r\n'
  const raw = (s: string) => s.replaceAll('❯', 'â\u009d¯').replaceAll('─', 'â\u0094\u0080')
  const out = await runHelpers([
    // a live session with no footer under its box, and with a footer of glyphs only
    { proc: 'hoai_prompt_name', raw: TRANSCRIPT + BOX },
    { proc: 'hoai_prompt_name', raw: TRANSCRIPT + BOX + '  ⏵⏵ ⏸\r\n' },
    // the same as the raw bytes a launchd job with no LANG reads, and with the box placed by cursor moves
    { proc: 'hoai_prompt_name', raw: raw(TRANSCRIPT + BOX) },
    { proc: 'hoai_prompt_name', raw: TRANSCRIPT + '\x1b[9;1H' + RULE + '\x1b[10;1H❯\x1b[10;3H\x1b[11;1H' + RULE + '\x1b[12;1H' },
    // still menus: a marker repainted alone after a menu has no rule after it, so it is skipped
    { proc: 'hoai_prompt_name', raw: MENU + '\x1b[3;3H❯\x1b[45;1H' },
    { proc: 'hoai_prompt_name', raw: raw(MENU + '\x1b[3;2H❯\r\n') },
    // the review's third shape: a reworded live session whose transcript line is repainted after the
    // box, then the box's marker cell repainted alone (and the repaint alone). The box is on screen,
    // so this is a live session, not a menu, plain, as raw bytes and with the box placed by cursor moves
    { proc: 'hoai_prompt_name', raw: TRANSCRIPT + BOX + LIVE_REWORDED + '\x1b[3;1H❯ 1. fix the login bug\x1b[9;1H❯\x1b[9;3H' },
    { proc: 'hoai_prompt_name', raw: TRANSCRIPT + BOX + LIVE_REWORDED + '\x1b[3;1H❯ 1. fix the login bug\x1b[9;3H' },
    { proc: 'hoai_prompt_name', raw: raw(TRANSCRIPT + BOX + LIVE_REWORDED + '\x1b[3;1H❯ 1. fix the login bug\x1b[9;1H❯\x1b[9;3H') },
    { proc: 'hoai_prompt_name', raw: TRANSCRIPT + '\x1b[9;1H' + RULE + '\x1b[10;1H❯\x1b[10;3H\x1b[11;1H' + RULE + '\x1b[12;1H' + LIVE_REWORDED + '\x1b[3;1H❯ 1. fix the login bug\x1b[10;1H❯\x1b[10;3H' },
    // a diff repaint of only the box's marker line and the rule under it (no rule before the marker
    // in the stream): the marker with only a rule after it still ends the search
    { proc: 'hoai_prompt_name', raw: TRANSCRIPT + '\x1b[10;1H❯\x1b[10;3H\x1b[11;1H' + RULE + '\x1b[12;1H' },
    // and a menu painted with no box on screen is still a menu, its marker repainted or not
    { proc: 'hoai_prompt_name', raw: TRANSCRIPT + MENU + '\x1b[3;3H❯\x1b[45;1H' },
  ])
  assert.deepEqual(out, ['', '', '', '', 'unknown', 'unknown', '', '', '', '', '', 'unknown'])
})

test('gate block: the recorded no-break space and cursor cell in an empty box keep a repainted transcript from becoming a menu', async () => {
  if (!expectBin) return requireExpect()
  // Review rvgatefix7 finding 1: real 2.1.346 paints U+00A0 after the box marker,
  // then an inverse-video cursor cell. An ASCII-only blank pattern missed that
  // box and treated a past numbered message repainted after it as a new menu.
  const RULE = '────────────────'
  const TRANSCRIPT = '\x1b[2J\x1b[H Claude Code\r\n❯ 1. fix the login bug\r\n  2. then run the tests\r\n'
  const BOX = RULE + '\r\r\n❯\u00a0\x1b[7m \x1b[27m\r\r\n' + RULE + '\r\n'
  const REPAINT = '\x1b[3;1H❯ 1. fix the login bug'
  const LONE_MARKER = '\x1b[9;1H❯\x1b[9;3H'
  const LIVE_REWORDED = '  ⏵⏵ skip permissions mode (shift+tab to cycle)\r\n'
  const paints = [
    TRANSCRIPT + BOX + LIVE_REWORDED + REPAINT + LONE_MARKER,
    TRANSCRIPT + BOX + LIVE_REWORDED + REPAINT,
    TRANSCRIPT + BOX + REPAINT + LONE_MARKER,
    TRANSCRIPT + '\x1b[9;1H' + RULE + '\x1b[10;1H❯\u00a0\x1b[7m \x1b[27m\x1b[11;1H' + RULE + LIVE_REWORDED + REPAINT,
  ]
  const out = await runHelpers(paints.flatMap((raw) => [
    { proc: 'hoai_prompt_name', raw },
    // The same UTF-8 bytes as a launch without LANG reads them.
    { proc: 'hoai_prompt_name', raw: Buffer.from(raw).toString('latin1') },
  ]))
  assert.deepEqual(out, ['', '', '', '', '', '', '', ''])
})

test('gate block: a box before the last full screen clear does not hide the footerless menu now on screen', async () => {
  if (!expectBin) return requireExpect()
  // Review rvgatefix7 finding 2: a box anywhere in unread output suppressed all
  // menu markers, even after a full clear removed it from the current screen.
  const RULE = '────────────────'
  const BOX = RULE + '\r\n❯ \r\n' + RULE + '\r\n'
  const REAL_BOX = RULE + '\r\r\n❯\u00a0\x1b[7m \x1b[27m\r\r\n' + RULE + '\r\n'
  const MENU = '\x1b[H Claude Code needs one more answer before it starts\r\n❯ 1. Continue\r\n  2. Exit\r\n'
  const LIVE_REWORDED = '  ⏵⏵ skip permissions mode (shift+tab to cycle)\r\n'
  const calls = [BOX, REAL_BOX].flatMap((box) => ['\x1b[2J', '\x1b[3J', '\x1bc'].flatMap((clear) => [
    { proc: 'hoai_prompt_name', raw: box + clear + MENU },
    { proc: 'hoai_prompt_name', raw: Buffer.from(box + LIVE_REWORDED + clear + MENU).toString('latin1') },
  ]))
  const out = await runHelpers([
    ...calls,
    // The last clear wins, including when earlier paints also held a box.
    { proc: 'hoai_prompt_name', raw: BOX + '\x1b[2J' + REAL_BOX + '\x1bc' + MENU },
    // A box painted after the last clear still keeps a transcript repaint live.
    { proc: 'hoai_prompt_name', raw: BOX + '\x1b[2J' + REAL_BOX + MENU },
    // Without a full clear, retain the existing healthy-session trade.
    { proc: 'hoai_prompt_name', raw: BOX + MENU },
    { proc: 'hoai_prompt_name', raw: BOX + '\x1b[0J' + MENU },
  ])
  assert.deepEqual(out, [
    'unknown', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown',
    'unknown', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown',
    'unknown', '', '', '',
  ])
})

test('gate block: literal %00 around a marker cannot hide a footerless menu as an empty box', async () => {
  if (!expectBin) return requireExpect()
  // In Tcl 8.6 and 9 the regexp \x2500 matches the three characters "%00".
  const menu = '❯ 1. Continue\r\n  2. Exit\r\n'
  const out = await runHelpers([
    { proc: 'hoai_prompt_name', raw: '%00\r\n❯ \r\n%00\r\n' + menu },
    { proc: 'hoai_prompt_name', raw: '─\r\n❯ \r\n─\r\n' + menu },
  ])
  assert.deepEqual(out, ['unknown', ''])
})

test('gate block: a control string holds no line break, so an unended title, a line break and a bare BEL keep every line between', async () => {
  if (!expectBin) return requireExpect()
  // Review rvgatefix6 finding 2: the string body took CR and LF, so an unended title, then lines
  // painted with no escape, then a bare BEL (or ST) was still one string and every line in it was
  // gone. A title, an OSC 8 link and a tmux passthrough
  // never hold a line break, so a line break ends the body: an unended string then matches nothing.
  const WORDS = 'WARNING: Loading development channels'
  const MENU_PLAIN = 'Claude Code needs one more answer before it starts\r\n\r\n❯ 1. Continue\r\n  2. Exit\r\n'
  const out = await runHelpers([
    { proc: 'hoai_plain', raw: '\x1b]0;title\r\n' + WORDS + '\r\n\x07 end' },
    { proc: 'hoai_plain', raw: '\x1b]0;title\r\n' + WORDS + '\r\n\x1b\\ end' },
    // a footerless menu painted after an unended title and a line break, then a bare BEL, is a menu
    { proc: 'hoai_prompt_name', raw: '\x1b]0;Claude Code\r\n' + MENU_PLAIN + '\x07' },
    // strings that end on their own line are still removed, the real passthrough included
    { proc: 'hoai_has_words', raw: '\x1b]0;claude\x07\x1b]8;;https://example.com\x1b\\\x1bPtmux;\x1b\x1b]11;?\x07\x1b\\' },
  ])
  assert.deepEqual(out, [`0;title ${WORDS} end`, `0;title ${WORDS} end`, 'unknown', '0'])
})

test('gate block: menus are read through the same escape pass as words, so any escape between the marker and the number is not words', async () => {
  if (!expectBin) return requireExpect()
  // Review rvgatefix5 finding 3: the menu rule read the screen through round 4's narrow CSI pass,
  // so a colour written with colons, a cursor style, a charset choice, a cursor save or an OSC 8
  // link between the marker and "1." hid the menu ("" and it sat). Words and menus now share one
  // pass (hoai_unescape).
  const HEAD = '\x1b[2J\x1b[H Claude Code needs one choice before it starts\r\n\r\n\x1b[2G❯ '
  const TAIL = '1. Keep the old settings\x1b[39m\r\n  2. Start from new settings\r\n'
  const out = await runHelpers([
    { proc: 'hoai_prompt_name', raw: HEAD + '\x1b[38:2:177:185:249m' + TAIL },
    { proc: 'hoai_prompt_name', raw: HEAD + '\x1b[2 q' + TAIL },
    { proc: 'hoai_prompt_name', raw: HEAD + '\x1b(B' + TAIL },
    { proc: 'hoai_prompt_name', raw: HEAD + '\x1b7' + TAIL },
    { proc: 'hoai_prompt_name', raw: HEAD + '\x1b]8;;https://example.com\x1b\\' + TAIL },
  ])
  assert.deepEqual(out, ['unknown', 'unknown', 'unknown', 'unknown', 'unknown'])
})

test('gate block: a launch that has painted no words yet is still starting, up to the first paint wait, and a silent key is the only ignored key', () => {
  // Review rvgatefix2 findings 2, 3 and 5, pinned where they are decided.
  assert.match(code, /if \{!\[info exists hoai_first_paint_wait\]\} \{ set hoai_first_paint_wait 60 \}/)
  assert.match(code, /set starting \[expr \{\[llength \$hoai_answered\] == 0 && !\[hoai_has_words \$hoai_pending\] && \[clock seconds\] < \$hoai_paint_until\}\]/)
  assert.match(code, /set keyed \[expr \{\$blank && \$hoai_keyed_gate ne ""\}\]/)
  assert.ok(code.includes('if {$keyed && ![hoai_has_words $all]} {'))
  assert.match(code, /set hoai_why "key-ignored:\$hoai_keyed_gate"/)
})

test('gate block: tmux\'s replies to claude\'s terminal queries are neither echoed onto the screen nor typed into the session', () => {
  // MEASURED here (tmux 3.8 and 3.6a, expect 5.45): claude asks its terminal for XTVERSION, DA1
  // and more; under expect the questions reach tmux through log_user, tmux answers into EXPECT's
  // own terminal, which is still cooked with echo on, so the tty echoes the answer in caret
  // notation over the gate and keeps it queued, and interact later types it into the session.
  // The block turns echo off on its own terminal (when it has one), and drops what is queued
  // there before it hands over.
  assert.match(code, /proc hoai_quiet_tty \{\}[\s\S]*?catch \{stty raw -echo\}/)
  assert.match(code, /proc hoai_drop_replies \{\}[\s\S]*?expect_user \{/)
  const loopAt = code.indexOf('while {$hoai_outcome eq ""}')
  assert.ok(loopAt >= 0, 'the main loop is there')
  // The CALL, alone on its line, at the top level (gatefix2: indexOf of a removed call is -1, and
  // -1 is "before the loop" too, so review rvgatefix1 deleted the call and this stayed green).
  const quietAt = code.search(/^hoai_quiet_tty$/m)
  assert.ok(quietAt >= 0, 'hoai_quiet_tty is called, alone on its line, outside any proc')
  assert.ok(quietAt < loopAt, 'echo goes off before the first gate is read')
  const dropAt = code.search(/^hoai_drop_replies$/m)
  assert.ok(dropAt > loopAt, 'and the queue is dropped after the gates')
  const drop = code.slice(code.indexOf('proc hoai_drop_replies'), code.indexOf('\n}\n', code.indexOf('proc hoai_drop_replies')))
  assert.doesNotMatch(drop, /\bsend\b/, 'a dropped reply is never forwarded to claude')
})

// -- gatefix2: the block on a REAL terminal (a pty from `script`) ---------------------------------
//
// The tests above run expect with no terminal of its own, so `stty` fails there and the echo fix
// never runs. These give expect a pty, the way tmux does, and play tmux's part: they write a
// terminal reply into that pty while the gate is up. The block is sourced from the text this file
// read, so what the static tests check is what runs here.

const scriptBin = ['/usr/bin/script', '/bin/script'].find((p) => existsSync(p))

const PTY_EXIT = /\[pty-exit (\d+)\]\n/

function ptyCommand(harness: string): string[] {
  // BSD script (macOS): script -q file command... ; util-linux script (CI): script -q -e -c 'command' file
  // Keep the selected binary and harness paths out of both shells' command text.
  const run = process.platform === 'darwin'
    ? `'${scriptBin}' -q /dev/null "$gate_expect" -f "$gate_harness"`
    : `'${scriptBin}' -q -e -c '"$gate_expect" -f "$gate_harness"' /dev/null`
  // script's input must be a real pipe: macOS script refuses a socket (Node's stdio pipes) and a
  // FIFO (socket backed there) with "tcgetattr/ioctl: Operation not supported on socket". So sh
  // pipes cat into it. The input stays open for the whole run (BSD script types an end of input
  // into the pty as ^D), and the marker says when script is done, so the test can close it.
  return ['-c', `export gate_expect="$1" gate_harness="$2"; cat | { ${run}; echo "[pty-exit $?]"; }`, 'sh', expectBin!, harness]
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Run the block on a pty, with the simulator as claude, and write `input` into the pty (what tmux
 * writes when it answers claude's terminal queries, or a person's key) `afterMs` after the
 * simulator has started, or with `afterLive` that long after the block handed a live session over.
 * With `supervisedWait` the harness then runs the supervised wait, as the supervised tail does
 * (bin/hoai-core.mjs). It then does what both tails do with a live session: interact.
 */
function runInPty(
  mode: string,
  input: string,
  afterMs: number,
  { afterLive = false, supervisedWait = 0, signedOutWait = 3 }: { afterLive?: boolean; supervisedWait?: number; signedOutWait?: number } = {},
): Promise<{ status: string; screen: string; keys: string; simPid: number; handedOver: boolean }> {
  const dir = scratchDir('hoai-gate-pty-')
  const sim = join(dir, 'sim.cjs')
  const keyFile = join(dir, 'keys.hex')
  const pidFile = join(dir, 'sim.pid')
  const statusFile = join(dir, 'status.txt')
  const afterFile = join(dir, 'after-interact.txt')
  const blockCopy = join(dir, 'gate-block.tcl')
  const harness = join(dir, 'harness.exp')
  writeFileSync(sim, SIMULATOR)
  writeFileSync(blockCopy, block)
  writeFileSync(
    harness,
    [
      'log_user 0',
      // the terminal the recorded screens were drawn in (round 5, B4), as in runBlock
      'set stty_init "rows 30 columns 100"',
      `spawn {${process.execPath}} {${sim}} {${mode}} {${keyFile}} {${paintsPath}} {${pidFile}}`,
      // a person's own hoai gives the signed out notice 3 s (bin/hoai-core.mjs); these simulators end at 20 s
      `set hoai_signed_out_wait ${signedOutWait}`,
      `source {${blockCopy}}`,
      // (a block from before gatefix1 has no drop count; it is 0 there)
      'if {![info exists hoai_dropped]} { set hoai_dropped 0 }',
      ...(supervisedWait > 0
        ? [`if {$hoai_outcome eq "no-live-marker" || [string match "gate-*" $hoai_outcome]} { hoai_wait_unanswered ${supervisedWait} }`]
        : []),
      // and what claude had been sent when the block ended
      'set k ""',
      `catch { set kf [open {${keyFile}}]; set k [read $kf]; close $kf }`,
      `set f [open {${statusFile}} w]`,
      'puts $f "$hoai_outcome|$hoai_answered|$hoai_dropped|$k"',
      'close $f',
      // A live session is handed over (the launcher and the supervised tail under tmux both do
      // this): whatever is still queued on this terminal now goes to claude. Then say expect lived
      // through it: a signal that ends expect never reaches this line.
      'if {$hoai_outcome eq "live"} { interact timeout 2 return }',
      `set f [open {${afterFile}} w]`,
      'puts $f handed',
      'close $f',
      'catch {close}',
      'catch {wait}',
    ].join('\n'),
  )
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', ptyCommand(harness), { stdio: ['pipe', 'pipe', 'pipe'] })
    let screen = ''
    let ended = false
    child.stdout.on('data', (d) => {
      screen += d.toString('latin1')
      if (!ended && PTY_EXIT.test(screen)) {
        ended = true
        child.stdin.end()
      }
    })
    child.stderr.on('data', (d) => (screen += d.toString('latin1')))
    child.on('error', reject)
    let wrote = false
    const poll = setInterval(() => {
      if (wrote || !existsSync(afterLive ? statusFile : pidFile)) return
      wrote = true
      setTimeout(() => {
        if (!ended) child.stdin.write(input)
      }, afterMs)
    }, 50)
    // A run that never prints the marker still ends inside the test's own budget.
    const stop = setTimeout(() => {
      ended = true
      child.stdin.end()
    }, 60_000)
    child.on('exit', () => {
      clearInterval(poll)
      clearTimeout(stop)
      setTimeout(() => {
        try {
          const simPid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : 0
          resolve({
            status: existsSync(statusFile) ? readFileSync(statusFile, 'utf8').trim() : '',
            screen: screen.replace(PTY_EXIT, ''),
            keys: existsSync(keyFile) ? readFileSync(keyFile, 'utf8') : NOTHING,
            simPid,
            handedOver: existsSync(afterFile),
          })
        } catch (err) {
          reject(err)
        }
      }, 500)
    })
  })
}

function ptyOrSkip(t: TestContext): boolean {
  if (expectBin && scriptBin) return true
  assert.notEqual(process.env.HOAI_REQUIRE_EXPECT, '1', 'HOAI_REQUIRE_EXPECT=1 but expect or script is missing')
  t.skip('expect or script is not installed on this machine')
  return false
}

const DA1_REPLY = '\x1b[?1;2c'

test('pty: a DA1 reply written into the terminal during the gate is never echoed onto the screen and never reaches claude', SLOW, async (t) => {
  if (!ptyOrSkip(t)) return
  // The incident (gatefix1): tmux answered claude's DA1 into expect's own terminal while it was
  // cooked with echo on. The tty painted `^[[?1;2c` over option 1, and interact later typed the
  // reply into the session. Here the reply lands while the real 2.1.341 paint is up.
  // 500 ms after the simulator is up: well inside the block's quiet second before its key.
  const run = await runInPty('paint:channels-2.1.341', DA1_REPLY, 500)
  const [outcome, answered, dropped] = run.status.split('|')
  assert.deepEqual([outcome, answered], ['live', 'channels'], `${run.status} ${JSON.stringify(run.screen)}`)
  assert.equal(run.keys, ENTER, 'claude got the Enter for its gate and not one byte of the reply')
  assert.ok(Number(dropped) >= DA1_REPLY.length, `the reply was read off the terminal and dropped (${dropped})`)
  assert.doesNotMatch(run.screen, /\x1b/, `no ESC reaches the screen: ${JSON.stringify(run.screen)}`)
  assert.doesNotMatch(run.screen, /\^\[/, `and no caret echo of one: ${JSON.stringify(run.screen)}`)
})

test('pty: a person at a terminal can Ctrl-C while a gate is up, and the claude under it goes too', SLOW, async (t) => {
  if (!ptyOrSkip(t)) return
  // Review rvgatefix1 finding 5: `stty raw` turned ISIG off, so ^C during the gates was read as a
  // byte, later dropped, and the person had to wait the gate out. The unknown screen is waited on
  // for 5 s; ^C goes in 1 s after the paint.
  const run = await runInPty('unknown-gate', '\x03', 1000)
  // Without the interrupt the block names the screen after its 5 s wait and writes its status.
  assert.equal(run.status, '', `the block never finished: the interrupt ended expect (${run.status})`)
  assert.ok(run.simPid > 0, `the simulator started: ${JSON.stringify(run.screen)}`)
  assert.equal(pidAlive(run.simPid), false, 'and the claude under it is gone, not orphaned')
  assert.equal(run.keys, NOTHING, 'nothing was sent to it')
})

test('pty: in a LIVE session a person\'s Ctrl-C, Ctrl-Z and Ctrl-\\ reach claude as bytes, and the agent stays up', SLOW, async (t) => {
  if (!ptyOrSkip(t)) return
  // Review rvgatefix2 finding 1: signals stayed on for the live session (interact keeps the mode
  // expect recorded as raw), so a person attached to an agent who pressed Ctrl-C, Claude Code's
  // "cancel", killed hoai and expect, claude got SIGHUP and the agent was gone; Ctrl-Z was
  // swallowed. Signals are for the gates only. The keys go in 300 ms after the handover.
  const run = await runInPty('channels', '\x03\x1a\x1c', 300, { afterLive: true })
  const [outcome, answered] = run.status.split('|')
  assert.deepEqual([outcome, answered], ['live', 'channels'], `${run.status} ${JSON.stringify(run.screen)}`)
  assert.equal(run.keys, ENTER + '031a1c', 'claude got its Enter, then each control key as its byte')
  assert.equal(run.handedOver, true, 'expect lived through them: no signal ended the agent')
})

test('pty: a terminal reply written during the SUPERVISED wait is not echoed and never reaches claude', SLOW, async (t) => {
  if (!ptyOrSkip(t)) return
  // Review rvgatefix2 finding 4: the block put the terminal back to cooked with echo when it ended
  // no-live-marker, the supervised wait then ran on it, and interact typed what tmux wrote during
  // the wait into the live session (a focus report, ^[[I, the incident's own bytes). Here the live
  // footer follows the Enter after 18 s: the block ends at about 13 s, its own drop at about 14 s,
  // and the focus report goes in at 16 s, inside the wait.
  const FOCUS_IN = '\x1b[I'
  const run = await runInPty('channels-slow-live', FOCUS_IN, 16_000, { supervisedWait: 15 })
  const [outcome, answered, dropped] = run.status.split('|')
  assert.deepEqual([outcome, answered], ['live', 'channels'], `${run.status} ${JSON.stringify(run.screen)}`)
  assert.equal(run.keys, ENTER, 'claude got the Enter for its gate and not one byte of the report')
  assert.ok(Number(dropped) >= FOCUS_IN.length, `the report was read off the terminal and dropped (${dropped})`)
  assert.doesNotMatch(run.screen, /\^\[\[I/, `and never echoed: ${JSON.stringify(run.screen)}`)
})

test('pty: what is typed into the pane during the supervisor\'s longer signed out wait is held, never dropped, and reaches claude at the hand over', SLOW, async (t) => {
  if (!ptyOrSkip(t)) return
  // The HOAI daemon types an owner's /goal, /compact or model into the agent's pane. The block drops
  // what tmux queued on its terminal during the gates, 3 s after the live footer as before, and sends
  // nothing itself; what is typed after that waits in the terminal for the hand over. Typed 9 s after
  // start, inside a wait of 12 s.
  const run = await runInPty('channels', 'hello', 9000, { signedOutWait: 12 })
  const [outcome, answered, dropped, atEnd] = run.status.split('|')
  assert.deepEqual([outcome, answered], ['live', 'channels'], `${run.status} ${JSON.stringify(run.screen)}`)
  assert.equal(atEnd, ENTER, 'the block sent claude nothing but the gate\'s own key')
  assert.equal(dropped, '0', 'and dropped none of it')
  assert.equal(run.keys, ENTER + '68656c6c6f', 'claude got the keys at the hand over, once')
})

// -- the account screen: read only (pure rules, any Tcl) ------

/**
 * The account rule's own procs (hoai_grid_reset to hoai_shown, with the word helpers they
 * use), cut from the file this test read and run under expect, or under a plain tclsh where there is
 * no expect (they send nothing and spawn nothing), so the rule is proven on every computer that has
 * either. Each call is a Tcl command; `raw` is a file read into $raw first (as UTF-8, or one
 * character per byte, what a launchd job with no LANG reads). `inspect` only reads the marker position.
 */
const tclBin = expectBin ?? tclshBin
/** A whole proc of lib/gate-block.tcl, by its name. */
function blockProc(name: string): string {
  const at = block.indexOf(`\nproc ${name} `)
  assert.ok(at >= 0, name)
  return block.slice(at + 1, block.indexOf('\n}\n', at) + 3)
}

/**
 * The folder each recording with a wrapped path was drawn in: the session's own folder, which the fixture writes as a
 * /home/you path of the same length (trust-widths-2.1.353.json). The 80 column one was drawn in a folder one character
 * shorter. A path box of more than one row is read only as the session's own folder (round 9, ACCTSCREEN9), and the
 * gate takes that folder from hoai_workdir when set, else from its own working folder: these tests stand in for a
 * launch in the recorded folder by setting it, as they set hoai_cols for the width the screens were drawn at.
 */
const RECORDED_FOLDER_80 = '/home/you/made-up-home-folder-made-up-home-folder-made-up-h/workspace-for-a-made-up-owner/project'
const RECORDED_FOLDER = '/home/you/made-up-home-folder-made-up-home-folder-made-up-ho/workspace-for-a-made-up-owner/project'
const recordedFolder = (cols: number) => (cols === 80 ? RECORDED_FOLDER_80 : RECORDED_FOLDER)
/** The folders the short recordings of gate-paints.json were drawn in, the innermost first. Every path a screen names is
 *  compared with the session's folder, so each recording is read in its own: the one of these it names, else the long one. */
const PAINTED_IN = ['/home/you/project/sub', '/home/you/work', '/home/you/project']
const paintedIn = (raw: string, cols = 100) => PAINTED_IN.find((folder) => raw.includes(folder)) ?? recordedFolder(cols)

function runAccountProcs(calls: { raw?: string; bytes?: boolean; tcl: string }[], more: string[] = []): Promise<string[]> {
  const dir = scratchDir('hoai-gate-account-')
  const from = block.indexOf('set hoai_gap ')
  const procAt = block.indexOf('proc hoai_is_live')
  const to = block.indexOf('\n}\n', procAt) + 3
  const rulesFrom = block.indexOf('proc hoai_grid_reset')
  const planAt = block.indexOf('proc hoai_gate_frame')
  const rulesTo = block.indexOf('\n}\n', planAt) + 3
  assert.ok(from >= 0 && procAt > from && to > procAt, 'the word helpers are where this test cuts them')
  assert.ok(rulesFrom >= 0 && planAt > rulesFrom && rulesTo > planAt, 'the account rule procs are where this test cuts them')
  // -translation lf: a Windows tclsh ends each line with CR LF otherwise
  const lines = [
    ...(expectBin ? ['log_user 0'] : []),
    // the recorded start up screens are 100 columns wide (round 5, B4: the gate reads its terminal's width)
    'if {![info exists hoai_cols]} { set hoai_cols 100 }',
    // and in the recorded folder (round 9: a wrapped path is read only as the session's own folder)
    `if {![info exists hoai_workdir]} { set hoai_workdir {${RECORDED_FOLDER}} }`,
    block.slice(from, to),
    block.slice(rulesFrom, rulesTo),
    'proc inspect {gate raw} { set rows [lindex [hoai_shown $raw] 1]; if {$gate eq "account"} { set parsed [hoai_account_read $rows] } else { set parsed [hoai_confirm_read $rows] }; if {![llength $parsed]} { return incomplete }; return "marker [lindex $parsed 1]" }',
    ...more,
    `set out [open {${join(dir, 'out.txt')}} w]`,
    'fconfigure $out -encoding utf-8 -translation lf',
  ]
  calls.forEach(({ raw = '', bytes = false, tcl }, i) => {
    const input = join(dir, `in${i}.txt`)
    writeFileSync(input, raw)
    lines.push(`set f [open {${input}}]`, `fconfigure $f -encoding ${bytes ? 'iso8859-1' : 'utf-8'} -translation lf`, 'set raw [read $f]', 'close $f', `puts $out [${tcl}]`)
  })
  lines.push('close $out')
  const script = join(dir, 'account.tcl')
  writeFileSync(script, lines.join('\n'))
  return new Promise((resolve, reject) => {
    const child = spawn(tclBin!, expectBin ? ['-f', script] : [script], { stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    child.stderr.on('data', (d) => (err += d))
    child.on('error', reject)
    child.on('exit', (status) => {
      try {
        assert.equal(status, 0, `${tclBin} exited ${status}: ${err}`)
        resolve(readFileSync(join(dir, 'out.txt'), 'utf8').split('\n').slice(0, calls.length))
      } catch (e) {
        reject(e)
      }
    })
  })
}

type Paint = { screen: string; down?: string[]; up?: string[] }
const paintsFile = () => JSON.parse(readFileSync(paintsPath, 'utf8')).paints as Record<string, Paint>
const LOGIN = 'owner-b@example.com'
/** The words that stand in place of the login in use now, in the other form. */
const CURRENT = 'your current account'
/** That form as the fixture holds it, with the marker moved to the `at`th option. */
function currentForm(at = 0): string {
  const options = ['\r\u001b[2C\u001b[2B\u001b[38;5;153m\u276f\u001b[5GExit', '\r\u001b[4C\u001b[1B\u001b[39mChange', '\r\u001b[4C\u001b[1BCopy']
  let screen = paintsFile()['account-your-current']!.screen
  for (const option of options) assert.equal(screen.split(option).length, 2, JSON.stringify(option))
  if (at) screen = screen.replace('\u276f\u001b[5GExit', ' \u001b[5GExit').replace(options[at]!, options[at]!.replace('\r\u001b[4C\u001b[1B', '\r\u001b[2C\u001b[1B\u276f '))
  return screen
}
/** The form an agent moved to a saved account opens on: no old login, no "don't ask again" row. */
const ANOTHER_LOGIN = 'owner-b-xx@example.com'
/** The two logins in the recording, masked at equal length. */
const REC_OLD = 'owner-a@one.test'
const REC_LOGIN = 'owner-b-long@example.com'
/** Claude Code's recorded account screen, the two Downs on it, the confirm screen painted over it, and the Up. */
function recording() {
  const account = paintsFile()['account-2.1.352']!
  const confirm = paintsFile()['copy-confirm-2.1.352']!
  const onCopy = account.screen + account.down!.join('')
  return { account: account.screen, downs: account.down!, onCopy, confirmPaint: confirm.screen, confirm: onCopy + confirm.screen, up: confirm.up![0]! }
}
/** Made up lines of an old chat, painted above the question in the same frame, as Claude Code does. */
const chatAbove = (lines: string[]) => '\u001b[H' + lines.map((l) => '\u001b[2K' + l).join('\r\n')

test('account reader recognizes both recorded screens and repaints without planning keys', async () => {
  if (!tclBin) return requireExpect()
  const rec = recording()
  for (const bytes of [false, true]) {
    const out = await runAccountProcs([rec.account, rec.account + rec.downs[0], rec.onCopy, rec.confirm, rec.confirm + rec.up].map((raw, i) => ({
      raw, bytes, tcl: i < 3 ? 'inspect account $raw' : 'inspect copy $raw',
    })))
    assert.deepEqual(out, ['marker 0', 'marker 1', 'marker 2', 'marker 1', 'marker 0'])
  }
})

test('account rule: what matters must match (heading, both logins, the Copy row, the order, one marker); the end of the row never pressed and of the footer may differ', async () => {
  if (!tclBin) return requireExpect()
  const { account } = recording()
  const swap = (from: string, to: string) => {
    assert.ok(account.includes(from), from)
    return account.replace(from, to)
  }
  const again = `\u001b[39G${REC_OLD}\u001b[56G\u2192\u001b[58G${REC_LOGIN}`
  const exit = '\u001b[38;5;248menter to confirm \u00b7 esc to exit'
  const refused = [
    // Copy to another login than the one logged in, or cut short
    swap(`\u001b[13G${REC_LOGIN}\u001b[38Gand`, '\u001b[13Gowner-c-long@example.com\u001b[38Gand'),
    swap(`\u001b[13G${REC_LOGIN}\u001b[38Gand\u001b[42Gcontinue`, '\u001b[13Gowner-b-lo\u2026'),
    // "Copy to" names this computer's login, "Logged in as" another
    swap(`Logged in as  \u001b[39m${REC_LOGIN}`, 'Logged in as  \u001b[39mowner-c-long@example.com'),
    // another heading, an option in other words, one row more, the options in another order
    swap('This session belongs to another account', 'Started as another account'),
    swap('Change\u001b[12Glogin', 'Change\u001b[12Gaccount'),
    swap('Change\u001b[12Glogin\r', 'Change\u001b[12Glogin\r\u001b[4C\u001b[1BStart a new session\r'),
    swap('Exit Claude Code\r\u001b[4C\u001b[1B\u001b[39mChange\u001b[12Glogin', 'Change login\r\u001b[4C\u001b[1B\u001b[39mExit Claude Code'),
    // "don't ask again": for another login than "Started as", or to another one after the arrow, or cut short there
    swap(again, again.replace(REC_OLD, 'owner-d@one.test')),
    swap(again, again.replace(REC_LOGIN, 'owner-c-long@example.com')),
    swap(again, again.replace(REC_LOGIN, 'owner-b-lo\u2026')),
    // a row under it that is not the footer
    swap(exit, 'Start a new session'),
    swap('\r\u001b[2C\u001b[3B' + exit, '\r\u001b[4C\u001b[1BStart a new session\r\u001b[2C\u001b[2B' + exit),
    // a row under the footer
    swap(exit, exit + '\r\n    Start a new session'),
    // two markers on one screen, and none
    swap('\u001b[39mChange\u001b[12Glogin', '\u001b[3G\u276f\u001b[5G\u001b[39mChange\u001b[12Glogin'),
    swap('\u276f', ' '),
    // the words this block refused before any paint of the screen was recorded
    paintsFile()['account-gate']!.screen,
    paintsFile()['account-gate-no-footer']!.screen,
  ]
  const read = [
    // the row never pressed: with no arrow part, or with other words after the login it names
    swap(again, `\u001b[39G${REC_OLD}`),
    swap(again, `\u001b[39G${REC_OLD}\u001b[56Gfrom now on`),
    swap(again, again + ' (this one)'),
    // the footer: cancel for exit, other words after it, or no footer at all
    swap('esc to exit', 'esc to cancel'),
    swap('esc to exit', 'q to quit'),
    swap(exit, ''),
  ]
  const out = await runAccountProcs([...refused, ...read].map((raw) => ({ raw, tcl: 'inspect account $raw' })))
  assert.deepEqual(out, [...refused.map(() => 'incomplete'), ...read.map(() => 'marker 0')])
  // the login after the arrow counts in the arrow's raw bytes too
  const bytes = await runAccountProcs([swap(again, again.replace(REC_LOGIN, 'owner-c-long@example.com')), account].map((raw) => ({ raw, bytes: true, tcl: 'inspect account $raw' })))
  assert.deepEqual(bytes, ['incomplete', 'marker 0'])
})

test('account rule: the confirm screen needs its heading to name the login, one marker, and one row reading exactly Continue with Go Back under it', async () => {
  if (!tclBin) return requireExpect()
  const rec = recording()
  const swap = (from: string, to: string) => {
    assert.ok(rec.confirmPaint.includes(from), from)
    return rec.onCopy + rec.confirmPaint.replace(from, to)
  }
  const row = '\u001b[5GContinue\u001b[K'
  // the same with the marker on that row already, one Enter away
  const marked = (to: string) => swap('\u276f', ' ').replace(row, '\u001b[3G\u276f' + to)
  const refused = [
    swap(`Copy this session to ${REC_LOGIN}?`, 'Copy this session elsewhere?'),
    // a longer option whose words went on under it, two rows that read Continue, none
    swap(row, '\u001b[5GContinue\u001b[K\r\u001b[2C\u001b[1B  as owner-c@example.com\u001b[K'),
    swap(row, '\u001b[5GContinue as owner-c@example.com\u001b[K'),
    swap(row, '\u001b[5GContinue\u001b[K\r\u001b[2C\u001b[1B  Continue\u001b[K'),
    marked('\u001b[5GContinue\u001b[K\r\u001b[2C\u001b[1B  as owner-c@example.com\u001b[K'),
    marked('\u001b[5GContinue\u001b[K\r\u001b[2C\u001b[1B  Continue\u001b[K'),
    // two markers, none
    swap(' ' + row, '\u276f' + row),
    swap('\u276f', ' '),
  ]
  const out = await runAccountProcs([
    ...refused.map((raw) => ({ raw, tcl: 'inspect copy $raw' })),
    // the heading with no question mark is the same heading
    { raw: swap(`${REC_LOGIN}?`, `${REC_LOGIN} `), tcl: 'inspect copy $raw' },
    { raw: marked(row), tcl: 'inspect copy $raw' },
  ])
  assert.deepEqual(out, [...refused.map(() => 'incomplete'), 'marker 1', 'marker 0'])
})

/** Rows of text for a screen `cols` wide, long rows laid out as `fit` says: wrapped on words with the
 *  rest under the label (what real 2.1.352 does with its own option lists), cut with an ellipsis, or
 *  cut with nothing. */
function accountRows(cols: number, started: string, login: string, fit: 'wrap' | 'ellipsis' | 'clip', sel = 0): string[] {
  const width = cols - 6
  const options = ['Exit Claude Code', 'Change login', `Copy to ${login} and continue`, `Continue, and don't ask again for ${started} \u2192 ${login}`]
  const rows = ['  This session belongs to another account', '', `  Started as    ${started}`, `  Logged in as  ${login}`, '']
  options.forEach((option, i) => {
    let lines = [option]
    if (option.length > width && fit === 'clip') lines = [option.slice(0, width)]
    if (option.length > width && fit === 'ellipsis') lines = [option.slice(0, width - 1) + '\u2026']
    if (option.length > width && fit === 'wrap') {
      lines = ['']
      for (const word of option.split(' ')) {
        const line = lines[lines.length - 1]!
        if (line && line.length + 1 + word.length > width) lines.push(word)
        else lines[lines.length - 1] = line ? `${line} ${word}` : word
      }
    }
    lines.forEach((line, j) => rows.push((i === sel && j === 0 ? '  \u276f ' : '    ') + line))
  })
  return [...rows, '', '  enter to confirm \u00b7 esc to exit']
}
const fullPaint = (rows: string[]) => '\u001b[2J\u001b[H' + rows.join('\r\n') + '\r\n'
const SHORT = ['old-123@one.test', 'new-123@two.test']
const LONG = ['old-123456789012345678901234567@one.test', 'new-123456789012345678901234567@two.test']

test('account rule: at 80, 100 and 120 columns, with logins of 16 and 40 characters, a wrapped row is read whole and a cut one is refused, never half read', async () => {
  if (!tclBin) return requireExpect()
  assert.deepEqual([SHORT, LONG].flat().map((l) => l.length), [16, 16, 40, 40])
  const cases: { cols: number; logins: string[]; fit: 'wrap' | 'ellipsis' | 'clip'; rows: number; want: string }[] = [
    // wrapped: always read. rows = how many rows the menu takes, 4 when nothing wraps
    { cols: 80, logins: SHORT, fit: 'wrap', rows: 4, want: 'marker 0' },
    { cols: 100, logins: SHORT, fit: 'wrap', rows: 4, want: 'marker 0' },
    { cols: 120, logins: SHORT, fit: 'wrap', rows: 4, want: 'marker 0' },
    { cols: 80, logins: LONG, fit: 'wrap', rows: 5, want: 'marker 0' },
    { cols: 100, logins: LONG, fit: 'wrap', rows: 5, want: 'marker 0' },
    { cols: 120, logins: LONG, fit: 'wrap', rows: 5, want: 'marker 0' },
    // the Copy row itself wraps
    { cols: 60, logins: LONG, fit: 'wrap', rows: 7, want: 'marker 0' },
    // cut: the login after the arrow is not whole, so it is refused
    { cols: 80, logins: SHORT, fit: 'ellipsis', rows: 4, want: 'marker 0' },
    { cols: 80, logins: LONG, fit: 'ellipsis', rows: 4, want: 'incomplete' },
    { cols: 100, logins: LONG, fit: 'ellipsis', rows: 4, want: 'incomplete' },
    { cols: 120, logins: LONG, fit: 'ellipsis', rows: 4, want: 'incomplete' },
    { cols: 60, logins: LONG, fit: 'ellipsis', rows: 4, want: 'incomplete' },
    { cols: 100, logins: LONG, fit: 'clip', rows: 4, want: 'incomplete' },
    { cols: 120, logins: LONG, fit: 'clip', rows: 4, want: 'incomplete' },
    { cols: 60, logins: LONG, fit: 'clip', rows: 4, want: 'incomplete' },
    // cut exactly after the old login: the row as it is with no arrow part, nothing half there
    { cols: 80, logins: LONG, fit: 'clip', rows: 4, want: 'marker 0' },
  ]
  const painted = cases.map((c) => accountRows(c.cols, c.logins[0]!, c.logins[1]!, c.fit))
  assert.deepEqual(painted.map((rows) => rows.length - 7), cases.map((c) => c.rows))
  const out = await runAccountProcs(cases.map((c, i) => ({ raw: fullPaint(painted[i]!), tcl: 'inspect account $raw' })))
  assert.deepEqual(out.map((o, i) => `${cases[i]!.cols} ${cases[i]!.fit} ${cases[i]!.logins[0]!.length}: ${o}`), cases.map((c) => `${c.cols} ${c.fit} ${c.logins[0]!.length}: ${c.want}`))
  // the marker on a wrapped row, as two arrows from the top leave it
  const marked = await runAccountProcs([2, 3].map((sel) => ({ raw: fullPaint(accountRows(60, LONG[0]!, LONG[1]!, 'wrap', sel)), tcl: 'inspect account $raw' })))
  assert.deepEqual(marked, ['marker 2', 'marker 3'])
})

test('the grid shows the screen the terminal shows: a switch to its other screen hides what stood there, erased or not, and the way back brings it again', async () => {
  if (!tclBin) return requireExpect()
  const rows = (raw: string) => ({ raw, tcl: 'join [hoai_menu_rows $raw] |' })
  const main = 'one\r\ntwo\r\n'
  const cases: [string, string][] = [
    [main, 'one|two'],
    [`${main}\u001b[?1049h`, ''],
    [`${main}\u001b[?1049h\u001b[H\r\n\r\n\r\nthree`, 'three'],
    [`${main}\u001b[?47hthree`, 'three'],
    [`${main}\u001b[?1047hthree`, 'three'],
    [`${main}\u001b[?25l\u001b[?1000;1049;2004h\u001b[2J\u001b[Hthree`, 'three'],
    // back: what stood there, the cursor where it was
    [`${main}\u001b[?1049h\u001b[Hthree\u001b[?1049lfour`, 'one|two|four'],
    [`${main}\u001b[?1049h\u001b[?1049h\u001b[Hthree\u001b[?1049l`, 'one|two'],
    // the way back from a screen whose switch came before the first byte read here: what it brings, nobody has read
    [`${main}\u001b[?1049l`, ''],
    [`${main}\u001b[?1049l\u001b[2J\u001b[Hthree`, 'three'],
    // a full reset empties both screens and shows the first one: no way back brings the old rows again
    [`${main}\u001b[?1049h\u001bcthree`, 'three'],
    [`${main}\u001b[?1049h\u001bcthree\u001b[?1049l`, ''],
    // another mode is no switch
    [`${main}\u001b[?2004h\u001b[?1004l\u001b[?25h`, 'one|two'],
    // rows moved as a block, which no recording has: what stands where is not known any more
    ...['5S', 'S', '3T', '2L', 'M', '?3h'].map((seq): [string, string] => [`${main}\u001b[${seq}`, '']),
    [`${main}\u001b[5Sthree`, 'three'],
  ]
  const out = await runAccountProcs(cases.map(([raw]) => rows(raw)))
  assert.deepEqual(out.map((got, i) => [cases[i]![0], got]), cases)
})

test('every recorded question is read in characters and in raw bytes (a job with no locale), and a sign beyond plain letters is no blank', async () => {
  if (!tclBin) return requireExpect()
  const starts = [...Object.values(gateStarts), ...Object.values(oldChat), ...Object.values(oldNumbers)]
  // Each question by itself: the part that brings it, and after a Down the part that moves its marker.
  const shown = starts.flatMap((walk) => walk.parts.slice(0, -1).map((_, i) => ({ raw: paintedBy(walk.parts, i) as string, at: `set hoai_cols ${walk.size[0]}; set hoai_workdir {${startedIn(walk)}}` })))
  const read = async (bytes: boolean) => (await runAccountProcs(shown.map(({ raw, at }) => ({ raw, bytes, tcl: `${at}; lrange [hoai_question $raw] 0 1` }))))
  const [characters, raw] = await Promise.all([read(false), read(true)])
  assert.deepEqual(raw, characters)
  assert.deepEqual(characters.filter((one) => !/ (?:yes|moved)$/.test(one)), [])
})

test('old chat questions: every age, size and share of the limit that Claude Code writes is read, and no sentence beside the recorded ones', async () => {
  if (!tclBin) return requireExpect()
  // The shapes are Claude Code's own: starts on chats of many ages and sizes were recorded (test/fixtures/old-chat-numbers.json
  // and old-chat-questions.json), and 2.1.326 to 2.1.332 hold in the clear the program text that writes them.
  const summary = (age: string, tokens: string, prose = 'Resuming the full session uses a lot of your usage limits. Resuming from a summary uses less.') =>
    drawn({ heading: `This session is ${age} old and ${tokens} tokens.`, prose: prose ? [prose] : [], options: ['1. Resume from summary (instant, recommended)', '2. Resume full session as-is', "3. Don't ask again"] })
  const conversation = (age: string, tokens: string, share: string, more = '') =>
    drawn({ heading: 'Resume this conversation?', prose: [`This conversation has been inactive for ${age} and is ${tokens} tokens long.`, `Resuming it will use ${share} of your 5-hour usage limit.${more}`], options: ['1. Resume', '2. Start a new conversation  Claude can look this one up if you refer to it later'], foot: 'enter to confirm \u00b7 esc to resume' })
  const ages = ['5h', '5h 23m', '3d', '3d 4h', '400d']
  const sizes = ['950', '21k', '310.4k', '1m', '1.2m']
  const known = [
    ...ages.flatMap((age) => sizes.map((size) => summary(age, size))),
    ...[...ages, '42s', '12m', '3d 0h 5m', '1d 3h 12m'].flatMap((age) => sizes.flatMap((size) => ['about 1%', 'about 57%', 'about 99%', 'all'].map((share) => conversation(age, size, share)))),
  ]
  const others = [
    ...['3', '3 days', '3d4h', '$4', '3d, about $4,', 'a day', '3w', ''].flatMap((age) => [summary(age, '21k'), conversation(age, '21k', 'about 21%')]),
    ...['21,000', '1.25m', '21K', '$21', '21k billed', ''].flatMap((size) => [summary('3d', size), conversation('3d', size, 'about 21%')]),
    // The summary question comes from 70 minutes on, and writes no minutes beside days.
    summary('42s', '930k'), summary('12m', '930k'), summary('3d 0h 5m', '930k'),
    // A share in words Claude Code never wrote, and either share with more behind it.
    ...['about 100%', 'about $4', '21%', 'about all', 'All', 'more than all', 'all or more', 'all ($4)', 'about 21% ($4)', ''].map((share) => conversation('3d', '21k', share)),
    ...['about 21%', 'all'].flatMap((share) => [' It costs $4.', ' The rest is extra usage.', ' This will be billed as extra usage, about $4.', ' \u20ac'].map((more) => conversation('3d', '21k', share, more))),
    summary('3d', '930k', ''), summary('3d', '930k', 'Resuming the full session uses a lot of your usage limits.'), summary('3d', '930k', 'Resuming from a summary uses less.'),
    summary('3d', '930k', 'Resuming the full session uses a lot of your usage limits. Resuming from a summary uses less. It costs $4.'),
    summary('3d', '930k', 'Resuming the full session uses a lot of your usage credits. Resuming from a summary uses less.'),
  ]
  const states = await runAccountProcs([...known, ...others].map((raw) => ({ raw, tcl: 'lindex [hoai_question $raw] 1' })))
  assert.equal(known.length, 205)
  // Each form of a number that is read was written by Claude Code in a recorded start: "5h 23m" is one, "N h N m".
  const form = (number: string) => number.replace(/\d+/g, 'N')
  const starts = [...Object.values(oldNumbers), { question: 'summary', age: '3d', tokens: '930k' }, { question: 'conversation', age: '3d', tokens: '21k', share: 'about 21%' }] as { question: string; age: string; tokens: string; share?: string }[]
  const written = (question: string, what: 'age' | 'tokens' | 'share') => [...new Set(starts.filter((start) => start.question === question).map((start) => form(start[what] ?? '')))].sort()
  assert.deepEqual(written('summary', 'age'), [...new Set(ages.map(form))].sort())
  assert.deepEqual(written('conversation', 'age'), [...new Set([...ages, '42s', '12m', '3d 0h 5m'].map(form))].sort())
  assert.deepEqual([...new Set([...written('summary', 'tokens'), ...written('conversation', 'tokens')])].sort(), ['N', 'N.Nk', 'Nk', 'Nm'])
  assert.deepEqual(written('conversation', 'share'), ['about N%', 'all'])
  assert.deepEqual(states.slice(0, known.length).filter((state) => state !== 'yes'), [])
  assert.deepEqual(states.slice(known.length).filter((state) => state === 'yes' || state === 'moved'), [])
})

test('account rule: the last heading on the screen decides which screen is up, whatever the old chat above it says; live only with the live footer below it', async () => {
  if (!tclBin) return requireExpect()
  const rec = recording()
  const chat = chatAbove(['> is the printer connecting again?', '  experimental, with bypass permissions on', '  Copy this session to the other folder'])
  const live = '\r\n\r\n  > \r\n  \u23f5\u23f5 bypass permissions on (shift+tab to cycle)'
  const quote = fullPaint(accountRows(120, REC_OLD, REC_LOGIN, 'wrap'))
  const wired = 'jo@connecting-dots.example'
  const up = (raw: string, bytes = false) => ({ raw, bytes, tcl: 'lindex [hoai_shown $raw] 0' })
  const out = await runAccountProcs([
    up(chat + rec.account),
    up(chat + rec.account, true),
    up(chat + rec.onCopy + chat + rec.confirmPaint),
    // a login that holds one of the live words is still a login
    up(fullPaint(accountRows(120, REC_OLD, wired, 'wrap'))),
    // a live session that quotes the screen, footer and all
    up(quote + live),
    up(quote + '  and that is what it asked.\r\n' + live),
    // one that quotes the confirm screen, marker and all
    up(fullPaint(['  Copy this session to owner-b@example.com?', '', '    Continue', '  \u276f Go Back']) + live),
    // the same heading over other words, its gate footer last: that screen (the plan refuses it)
    up(quote.replace('Change login', 'Change account')),
    // no heading of its own on any row
    up('> it said: This session belongs to another account\r\n  Logged in as  you\r\n'),
    up(chat.replace('Copy this session to the other folder', '')),
  ])
  assert.deepEqual(out, ['account', 'account', 'copy', 'account', 'live', 'live', 'live', 'account', '{}', '{}'].map((v) => (v === '{}' ? '' : v)))
})

test('account rule: a whole message box below the heading is a live chat whatever stands under it that is no question, by the same rule as in Node', async () => {
  if (!tclBin) return requireExpect()
  const quote = fullPaint(accountRows(120, REC_OLD, REC_LOGIN, 'wrap')) + '  and that is what it asked.\r\n'
  // without the rows that hold a word of a live session: the box alone is the proof
  const pane = (under: string[]) => quote + chatUnder(under).split('\n').filter((row) => !/experimental|connecting/i.test(row)).join('\r\n')
  const up = (raw: string) => ({ raw, tcl: 'lindex [hoai_shown $raw] 0' })
  const live = Object.entries(UNDER_BOX).filter(([, under]) => !under.join().includes('bypass permissions on'))
  assert.ok(live.length >= 4)
  assert.deepEqual(await runAccountProcs(live.map(([, under]) => up(pane(under)))), live.map(() => 'live'))
  // over a row that asks, the box proves nothing
  const asks = QUESTION_UNDER_BOX.filter(([row]) => !/[\x00-\x1f\ufffd]/.test(row!) && !/^ *enter to confirm|Copy this session|^ *This session belongs to another/.test(row!) && !/bypass/.test(row!))
  assert.deepEqual(await runAccountProcs(asks.map((under) => up(pane(under)))), asks.map(() => ''))
  // no box: nothing is said
  assert.deepEqual(await runAccountProcs([up(`${quote}\r\n  opus-5 | main`), up(pane([]).replace(/─{8,}(?!.*─{8,})/s, ''))]), ['', ''])
  // row by row, the same answer as Node
  const rows = underBoxRows()
  // on its own, and over the row of a mode
  for (const over of [false, true]) {
    const [got] = await runAccountProcs([{ raw: rows.join('\n'), tcl: `each_row $raw ${Number(over)}` }], ['proc each_row {raw over} { set out ""; foreach row [split $raw "\\n"] { append out [hoai_question_row $row $over] }; return $out }'])
    assert.deepEqual([...got!].map((answer, i) => `${answer} ${rows[i]}`), rows.map((row) => `${questionRow(row, over) ? 1 : 0} ${row}`), over ? 'over a mode row' : 'on its own')
  }
})

test('the reader recognizes the three positions of the unnamed destination menu', async () => {
  if (!tclBin) return requireExpect()
  const out = await runAccountProcs([0, 1, 2].map(i => ({ raw: currentForm(i), tcl: 'inspect account $raw' })))
  assert.deepEqual(out, ['marker 0', 'marker 1', 'marker 2'])
})

// -- the account rule's whole flow, on any Tcl: a scripted Claude Code stands in for expect ------

/**
 * The block from `set timeout 12` to its end (its procs, its main loop and its live check), then the
 * supervised tail's wait for a screen it did not answer (hoai_wait_unanswered 60), run under a plain
 * Tcl, or under expect with its own commands set aside. Expect's few commands are stood in for:
 * `expect` reads what the scripted Claude Code has painted by now, in order, and a read that finds
 * nothing is a timeout on the script's own clock (so a 60 s wait takes no time); `send` records the
 * key and lets the script answer it. The script shows rows of cells (the account screen, its confirm
 * screen, the live session) and repaints them as Claude Code does, only the cells that change
 * (`diff`), or whole (`full`). The first screen is always painted whole, on a cleared screen. It takes
 * the keys in order, each acting on the row the ones before it left, and paints `lag` seconds later,
 * so a key sent ahead of its repaint lands where a real one would. `cols`: the window, its long rows
 * wrapped as real 2.1.352 wraps its own. When it ends (`exitAt`), expect has closed it, and one more
 * expect or send is an error, as in real Expect. first `recorded`: the recorded bytes, each repaint given only
 * for the key that drew it, any other key noted as WRONG; `chat`: lines above it in every frame.
 */
type Flow = {
  login?: string
  mode?: 'diff' | 'full'
  arrows?: 'all' | 'none' | 'account'
  lag?: number | number[]
  cols?: number
  started?: string
  logged?: string
  copyTo?: string
  confirmTo?: string
  /** The terminal's width the gate is told (hoai_cols): the width its start up screens were drawn at. 100 by default. */
  termCols?: number
  /** HOAI itself chose the folder this claude starts on: a saved account's. */
  saved?: boolean
  /** The "don't ask again" row: the form that says "your current account" is recorded without it. */
  again?: boolean
  first?: 'account' | 'copy' | 'channels' | 'paint' | 'recorded'
  paint?: string | string[]
  bytes?: boolean
  chat?: string[]
  late?: number
  startSel?: number
  liveWords?: string
  /** Words Copy brings before its confirm screen, in the stand in's own paint, and for how many seconds. */
  busy?: string
  busyFor?: number
  /** Seconds until the first paint, where it is cut into two reads, and how far apart those are. */
  at?: number
  cut?: number
  gap?: number
  /** When each of several `paint`s comes, in seconds from the start. */
  paintAt?: number[]
  /** When claude ends. */
  exitAt?: number
  /** first `recorded`: what one of its five keys (Down, Down, Enter, Up, Enter) draws instead, several
   *  paints 1.5 s apart, or `redrawGap`. */
  redraw?: Record<number, string | string[]>
  redrawGap?: number
  /** The service's wait after the block; false for a `hoai` in a person's own terminal, which has none. */
  wait?: boolean
  /** first `paint`: the keys its recording answers, in order: the key, what it draws (several paints
   *  `redrawGap` apart), and the name it is pressed as. Any other key is WRONG. */
  steps?: [string, string | string[], string][]
  /** hoai_signed_out_wait as a launcher sets it (3: a person's own hoai); unset, the block's own. */
  signedOutWait?: number
  /** The session's own folder the gate is told (hoai_workdir): by default the folder the wrapped recordings at
   *  `termCols` were drawn in; null leaves it unset, so the gate reads its own working folder (`cwd`). */
  workdir?: string | null
  /** The folder the stand in runs in, the gate's own working folder; the test's by default. */
  cwd?: string
}
type FlowRun = { outcome: string; answered: string; keys: string; pressed: string[]; screen: string; why: string; endedLate: boolean }

const SIM_TCL = String.raw`
foreach c {expect send exp_continue sleep} { if {[llength [info commands $c]]} { rename $c {} } }
catch {log_user 0}
rename clock sim_clock
set sim_now 0
proc clock {sub args} {
  if {$sub eq "seconds"} { return [expr {int(floor($::sim_now))}] }
  return [sim_clock $sub {*}$args]
}
proc sleep {n} { set ::sim_now [expr {$::sim_now + $n}] }
set sim_out {}
set sim_buf ""
set sim_keys ""
set sim_pressed {}
set sim_shown {}
set sim_eof ""
set sim_closed 0
set sim_keep 0
proc sim_open {} { if {$::sim_closed} { error "spawn id exp4 not open" } }
proc sim_emit {text {after 0}} {
  set t [expr {$::sim_now + $after}]
  if {[llength $::sim_out] && [lindex $::sim_out end 0] > $t} { set t [lindex $::sim_out end 0] }
  lappend ::sim_out [list $t $text]
}
proc sim_next_lag {} {
  set lag [lindex $::sim_lag 0]
  if {[llength $::sim_lag] > 1} { set ::sim_lag [lrange $::sim_lag 1 end] }
  return $lag
}
proc sim_paint {rows {after 0} {mode ""}} {
  if {$mode eq ""} { set mode $::sim_mode }
  if {$mode eq "full"} {
    set p "\x1b\[2J\x1b\[H[join $rows "\r\n"]\r\n"
  } else {
    set p ""
    set n [llength $rows]
    if {[llength $::sim_shown] > $n} { set n [llength $::sim_shown] }
    for {set i 0} {$i < $n} {incr i} {
      set old [lindex $::sim_shown $i]
      set new [lindex $rows $i]
      set len [string length $old]
      if {[string length $new] > $len} { set len [string length $new] }
      set run ""
      set at -1
      for {set j 0} {$j <= $len} {incr j} {
        set o [string index $old $j]
        set w [string index $new $j]
        if {$o eq ""} { set o " " }
        if {$w eq ""} { set w " " }
        if {$j < $len && $o ne $w} {
          if {$at < 0} { set at $j }
          append run $w
        } elseif {$at >= 0} {
          append p "\x1b\[[expr {$i + 1}];[expr {$at + 1}]H$run"
          set run ""
          set at -1
        }
      }
    }
  }
  set ::sim_shown $rows
  sim_emit $p $after
}
proc sim_wrap {text width} {
  set lines {}
  set line ""
  foreach word [split $text " "] {
    if {$line ne "" && [string length $line] + 1 + [string length $word] > $width} {
      lappend lines $line
      set line $word
    } else {
      append line [expr {$line eq "" ? "" : " "}] $word
    }
  }
  return [lappend lines $line]
}
proc sim_options {} {
  switch -- $::sim_state {
    account {
      set options [list "Exit Claude Code" "Change login" "Copy to $::sim_copyto and continue"]
      if {$::sim_again} { lappend options "Continue, and don't ask again for $::sim_started \u2192 $::sim_logged" }
      return $options
    }
    copy { return {Continue {Go Back}} }
  }
  return {}
}
proc sim_rows {} {
  if {$::sim_state eq "live"} { return [list "  Copied to $::sim_confirm_to." "" "  > " "" "  $::sim_live_words"] }
  set rows {}
  if {$::sim_state eq "account"} {
    foreach line [sim_wrap "This session belongs to another account" [expr {$::sim_cols - 4}]] { lappend rows "  $line" }
    lappend rows "" "  Started as    $::sim_started" "  Logged in as  $::sim_logged" ""
  } else {
    foreach line [sim_wrap "Copy this session to $::sim_confirm_to?" [expr {$::sim_cols - 4}]] { lappend rows "  $line" }
    lappend rows ""
    foreach line [sim_wrap "Continuing this conversation in a new account shares its history, including the files that Claude read, with that account." [expr {$::sim_cols - 4}]] { lappend rows "  $line" }
    lappend rows ""
  }
  set i 0
  foreach o [sim_options] {
    set pad [expr {$i == $::sim_sel ? "  \u276f " : "    "}]
    foreach line [sim_wrap $o [expr {$::sim_cols - 6}]] {
      lappend rows "$pad$line"
      set pad "    "
    }
    incr i
  }
  lappend rows "" "  enter to confirm \u00b7 esc to [expr {$::sim_state eq "copy" ? "cancel" : "exit"}]"
  return $rows
}
proc sim_key {k} {
  if {$::sim_state eq "channels"} {
    lappend ::sim_pressed channels
    set ::sim_state account
    set ::sim_sel $::sim_start_sel
    sim_paint [sim_rows] $::sim_late full
    return
  }
  if {$::sim_state eq "recorded"} {
    if {![llength $::sim_steps] || $k ne [lindex $::sim_steps 0 0]} { lappend ::sim_pressed WRONG; return }
    if {$k eq "\r"} { lappend ::sim_pressed [lindex $::sim_steps 0 2] }
    set after [sim_next_lag]
    foreach text [lindex $::sim_steps 0 1] {
      sim_emit $text $after
      set after [expr {$after + $::sim_gap}]
    }
    set ::sim_steps [lrange $::sim_steps 1 end]
    return
  }
  set n [llength [sim_options]]
  if {$k eq "\x1b\[B" || $k eq "\x1b\[A"} {
    if {!$n || $::sim_arrows eq "none" || ($::sim_arrows eq "account" && $::sim_state ne "account")} { return }
    if {$k eq "\x1b\[B" && $::sim_sel < $n - 1} { incr ::sim_sel }
    if {$k eq "\x1b\[A" && $::sim_sel > 0} { incr ::sim_sel -1 }
    sim_paint [sim_rows] [sim_next_lag]
    return
  }
  if {$k ne "\r"} { lappend ::sim_pressed "key $k"; return }
  set o [lindex [sim_options] $::sim_sel]
  lappend ::sim_pressed $o
  if {$::sim_state eq "account" && [string match "Copy to *" $o]} {
    if {$::sim_confirm_to eq ""} {
      set ::sim_state live
      sim_paint [sim_rows] 0 full
      return
    }
    set ::sim_state copy
    set ::sim_sel 1
    if {$::sim_busy ne ""} { sim_paint [list "  $::sim_busy"] }
    sim_paint [sim_rows] $::sim_busy_for
    return
  }
  if {$::sim_state eq "copy" && $o eq "Continue"} {
    set ::sim_state live
    sim_paint [sim_rows] 0 full
    return
  }
  set ::sim_state ""
}
proc exp_continue {args} { set ::sim_keep [expr {[lindex $args 0] eq "-continue_timer"}]; return -code continue }
proc send {args} {
  sim_open
  set k [lindex $args end]
  binary scan [encoding convertto utf-8 $k] H* hex
  append ::sim_keys $hex
  sim_key $k
}
proc expect {args} {
  sim_open
  if {[llength $args] == 1} { set args [lindex $args 0] }
  if {[uplevel 1 {info exists timeout}]} { set to [uplevel 1 {set timeout}] } else { set to $::timeout }
  set pats {}
  set tact {}
  set eact {}
  set nocase 0
  for {set i 0} {$i < [llength $args]} {incr i} {
    set a [lindex $args $i]
    switch -- $a {
      -timeout { set to [lindex $args [incr i]] }
      -nocase { set nocase 1 }
      -re {
        lappend pats $nocase [uplevel 1 [list subst -nocommands -nobackslashes [lindex $args [incr i]]]] [lindex $args [incr i]]
        set nocase 0
      }
      timeout { set tact [lindex $args [incr i]] }
      eof { set eact [lindex $args [incr i]] }
      default { error "the stand-in expect does not know $a" }
    }
  }
  # the limit runs from here on: what matches no pattern does not start it again
  set end_at [expr {$::sim_now + $to}]
  while {1} {
    set act ""
    set matched 0
    foreach {nc re body} $pats {
      set m [regexp {*}[expr {$nc ? {-nocase} : {}}] -inline -indices -- $re $::sim_buf]
      if {![llength $m]} { continue }
      upvar 1 expect_out out
      set end [lindex $m 0 1]
      set out(buffer) [string range $::sim_buf 0 $end]
      set k 0
      foreach g $m {
        set out($k,string) [string range $::sim_buf [lindex $g 0] [lindex $g 1]]
        incr k
      }
      set ::sim_buf [string range $::sim_buf [expr {$end + 1}] end]
      set act $body
      set matched 1
      break
    }
    if {!$matched} {
      if {[llength $::sim_out] && [lindex $::sim_out 0 0] <= $end_at} {
        if {[lindex $::sim_out 0 0] > $::sim_now} { set ::sim_now [lindex $::sim_out 0 0] }
        append ::sim_buf [lindex $::sim_out 0 1]
        set ::sim_out [lrange $::sim_out 1 end]
        continue
      }
      if {$::sim_eof ne "" && $::sim_eof <= $end_at} {
        if {$::sim_eof > $::sim_now} { set ::sim_now $::sim_eof }
        set ::sim_closed 1
        upvar 1 expect_out out
        set out(buffer) $::sim_buf
        set ::sim_buf ""
        set act $eact
      } else {
        set ::sim_now [expr {max($::sim_now, $end_at)}]
        set act $tact
      }
    }
    set code [catch {uplevel 1 $act} res]
    if {$code == 4} {
      if {!$::sim_keep} { set end_at [expr {$::sim_now + $to}] }
      continue
    }
    if {$code == 2} { return -code return $res }
    if {$code == 1} { return -code error $res }
    return $res
  }
}
`

const LIVE_WORDS = '\u23f5\u23f5 bypass permissions on (shift+tab to cycle)'

function runFlow(flow: Flow): Promise<FlowRun> {
  const dir = scratchDir('hoai-gate-flow-')
  const from = block.indexOf('set timeout 12\n')
  assert.ok(from > 0, 'the block body is where this test cuts it')
  const first = flow.first ?? 'account'
  const word = (v: string) => `{${v}}`
  let files = 0
  /** A Tcl command that reads `text` back exactly as written. */
  const read = (text: string) => {
    const file = join(dir, `paint${files++}.txt`)
    writeFileSync(file, text)
    return `[sim_read {${file}}]`
  }
  const rec = recording()
  const chat = flow.chat ? chatAbove(flow.chat) : ''
  const whole = chat + rec.account
  const paints = first === 'recorded' ? (flow.cut ? [whole.slice(0, flow.cut), whole.slice(flow.cut)] : [whole]) : first === 'channels' ? [paintsFile()['channels-2.1.341']!.screen] : flow.paint === undefined ? [] : [flow.paint].flat()
  const steps: [string, string, string][] = [
    ['\\x1b\\[B', rec.downs[0]!, ''],
    ['\\x1b\\[B', rec.downs[1]!, ''],
    ['\\r', chat + rec.confirmPaint, 'Copy'],
    ['\\x1b\\[A', rec.up, ''],
    ['\\r', '\u001b[H\u001b[J  > \r\n\r\n  ' + LIVE_WORDS, 'Continue'],
  ]
  const out = join(dir, 'out.txt')
  const lines = [
    SIM_TCL,
    `proc sim_read {file} { set f [open $file]; fconfigure $f -encoding ${flow.bytes ? 'iso8859-1' : 'utf-8'} -translation lf; set text [read $f]; close $f; return $text }`,
    `set sim_mode ${flow.mode ?? 'diff'}`,
    `set sim_arrows ${flow.arrows ?? 'all'}`,
    `set sim_lag {${[flow.lag ?? 0].flat().join(' ')}}`,
    `set sim_cols ${flow.cols ?? 200}`,
    `set sim_started ${word(flow.started ?? 'owner-a@example.com')}`,
    `set sim_logged ${word(flow.logged ?? LOGIN)}`,
    `set sim_copyto ${word(flow.copyTo ?? flow.logged ?? LOGIN)}`,
    `set sim_confirm_to ${word(flow.confirmTo ?? flow.copyTo ?? flow.logged ?? LOGIN)}`,
    `set sim_again ${(flow.again ?? flow.logged !== CURRENT) ? 1 : 0}`,
    `set sim_live_words ${read(flow.liveWords ?? LIVE_WORDS)}`,
    `set sim_start_sel ${flow.startSel ?? 0}`,
    `set sim_late ${flow.late ?? 0}`,
    `set sim_gap ${flow.redrawGap ?? 1.5}`,
    `set sim_busy ${word(flow.busy ?? '')}`,
    `set sim_busy_for ${flow.busyFor ?? 0}`,
    `set sim_state ${flow.steps ? 'recorded' : first}`,
    `set sim_eof ${flow.exitAt ?? '""'}`,
    'set sim_steps {}',
    ...(first === 'recorded' ? steps.map(([key, text, name], i) => `lappend sim_steps [list "${key}" [list ${[flow.redraw?.[i] ?? text].flat().map(read).join(' ')}] {${name}}]`) : []),
    ...(flow.steps ?? []).map(([key, text, name]) => `lappend sim_steps [list "${key}" [list ${[text].flat().map(read).join(' ')}] {${name}}]`),
    ...(paints.length
      ? paints.map((text, i) => `sim_emit ${read(text)} ${flow.paintAt?.[i] ?? (flow.at ?? 0) + (i ? (flow.gap ?? 0.3) : 0)}`)
      : ['set sim_sel [expr {$sim_state eq "copy" ? 1 : $sim_start_sel}]', 'sim_paint [sim_rows] $sim_late full']),
    ...(flow.login !== undefined ? [`set hoai_login_email ${word(flow.login)}`] : []),
    ...(flow.saved ? ['set hoai_saved_account 1'] : []),
    ...(flow.signedOutWait === undefined ? [] : [`set hoai_signed_out_wait ${flow.signedOutWait}`]),
    // The terminal this stand in's screens were drawn for (round 5, B4): the recorded start up screens
    // are 100 columns wide. A real launch reads it off its own terminal (hoai_width).
    `set hoai_cols ${flow.termCols ?? 100}`,
    // And the folder they were drawn in (round 9). A real launch's gate reads its own working folder (hoai_session_folder).
    ...(flow.workdir === null ? [] : [`set hoai_workdir ${read(flow.workdir ?? paintedIn(paints.join(''), flow.termCols ?? 100))}`]),
    block.slice(from),
    ...(flow.wait === false ? [] : ['if {$hoai_outcome eq "no-live-marker" || [string match "gate-*" $hoai_outcome]} { hoai_wait_unanswered 60 }']),
    `set out [open {${out}} w]`,
    'fconfigure $out -encoding utf-8 -translation lf',
    'puts $out $hoai_outcome',
    'puts $out $hoai_answered',
    'puts $out $sim_keys',
    'puts $out [join $sim_pressed |]',
    'puts $out $hoai_screen',
    'puts $out [expr {[info exists hoai_why] ? $hoai_why : ""}]',
    'puts $out [info exists hoai_ended_late]',
    'close $out',
  ]
  const script = join(dir, 'flow.tcl')
  writeFileSync(script, lines.join('\n'))
  return new Promise((resolve, reject) => {
    const child = spawn(tclBin!, expectBin ? ['-f', script] : [script], { stdio: ['ignore', 'ignore', 'pipe'], ...(flow.cwd ? { cwd: flow.cwd } : {}) })
    let err = ''
    child.stderr.on('data', (d) => (err += d))
    child.on('error', reject)
    child.on('exit', (status) => {
      try {
        assert.equal(status, 0, `${tclBin} exited ${status}: ${err}`)
        const [outcome, answered, keys, pressed, screen, why, endedLate] = readFileSync(out, 'utf8').split('\n')
        resolve({ outcome: outcome!, answered: answered!, keys: keys!, pressed: pressed ? pressed.split('|') : [], screen: screen!, why: why!, endedLate: endedLate === '1' })
      } catch (e) {
        reject(e)
      }
    })
  })
}

const D = '1b5b42'
const E = '0d'
const told = (run: FlowRun) => [run.outcome, run.answered, run.keys]

test('account flow: recorded, split and late paints with old chat above never receive a key', async () => {
  if (!tclBin) return requireExpect()
  const chat = ['> is it connecting now?', '  Not logged in, it said.']
  for (const bytes of [false, true]) {
    for (const at of [0, 75]) {
      const run = await runFlow({ login: REC_LOGIN, bytes, at, first: 'recorded', chat, cut: chatAbove(chat).length + 40 })
      assert.deepEqual([...told(run), run.why, run.screen], ['gate-unreadable:account', '', '', 'gate-refused:account', ''])
    }
  }
})

test('a signed in session whose old chat says "Not logged in" is live, at startup; a footer that says it is named signed out', async () => {
  if (!tclBin) return requireExpect()
  const words = '  Not logged in \u00b7 Please run /login'
  const footer = `\r\n\r\n  > \r\n\r\n  ${LIVE_WORDS}`
  const signedOut = '    Not logged in \u00b7 Run /login'
  const start = (paint: string | string[], gap?: number) => runFlow({ first: 'paint', paint, gap })
  const healthy = await Promise.all([
    start(chatAbove([words]) + footer),
    // the footer 0.5 and 2 s after the chat
    start([chatAbove([words]), footer], 0.5),
    start([chatAbove([words]), footer], 2),
    // the chat holds a live word of its own before them
    start(chatAbove(['> is it connecting now?', words]) + footer),
    start(chatAbove(['  it said bypass permissions on', words]) + footer),
    // no footer to go by: what stood before the live word is not it
    start(chatAbove([words]) + '\r\n  Connecting'),
  ])
  healthy.forEach((run, i) => assert.deepEqual(told(run), ['live', '', ''], `healthy ${i}`))
  const out = await Promise.all([
    start(chatAbove(['> hello']) + footer + signedOut),
    start([chatAbove(['> hello']) + footer, signedOut], 2),
    start(chatAbove([words]) + footer + signedOut),
    start('  Connecting\r\n' + signedOut),
  ])
  out.forEach((run, i) => assert.equal(run.outcome, 'live-but-not-signed-in', `signed out ${i}`))
})

test('a claude that ends right after a word of a live session, or while a screen settles, is an exit with its words, never a live session and never a script error', async () => {
  if (!tclBin) return requireExpect()
  const footer = fullPaint(['  > ', '', `  ${LIVE_WORDS}`])
  const runs = await Promise.all([
    runFlow({ first: 'paint', paint: footer, exitAt: 0.5 }),
    runFlow({ first: 'paint', paint: 'Error: something went wrong connecting to the API\r\n', exitAt: 0.1 }),
    // in the supervised wait
    runFlow({ first: 'paint', paint: footer, at: 75, exitAt: 75.4 }),
    // a gate up, and the account screen
    runFlow({ first: 'channels', exitAt: 0.5 }),
    runFlow({ login: REC_LOGIN, first: 'recorded', exitAt: 0.5 }),
  ])
  for (const run of runs) assert.deepEqual([run.outcome, run.keys], ['exited-during-startup', ''])
  assert.match(runs[1]!.screen, /something went wrong connecting to the API/)
})

test('account flow: a live session that quotes the screen is live and gets nothing, its footer in the same frame or a moment later', async () => {
  if (!tclBin) return requireExpect()
  const quote = fullPaint(accountRows(120, REC_OLD, REC_LOGIN, 'wrap'))
  const footer = `\r\n\r\n  > \r\n  ${LIVE_WORDS}`
  const runs = await Promise.all([
    runFlow({ login: REC_LOGIN, first: 'paint', paint: quote + footer }),
    runFlow({ login: REC_LOGIN, first: 'paint', paint: [quote, footer] }),
    runFlow({ login: REC_LOGIN, first: 'paint', paint: ['> is it connecting now?\r\n' + quote.replace('\u001b[2J\u001b[H', ''), footer] }),
  ])
  for (const run of runs) assert.deepEqual([...told(run), run.pressed], ['live', '', '', []])
})

test('account flow: every marker, width and login stays untouched on unattended launches', async () => {
  if (!tclBin) return requireExpect()
  for (const cols of [60, 80, 120]) {
    for (const at of [0, 1, 2, 3]) {
      const run = await runFlow({ first: 'paint', login: LONG[1], paint: fullPaint(accountRows(cols, LONG[0]!, LONG[1]!, 'wrap', at)) })
      assert.deepEqual([run.why, run.keys, run.screen], ['gate-refused:account', '', ''])
    }
  }
  for (const late of [0, 30]) {
    const run = await runFlow({ first: 'channels', login: LOGIN, late })
    assert.deepEqual([run.why, run.answered, run.pressed], ['gate-refused:account', 'channels', ['channels']])
  }
})

test('account flow: an account menu replacing a channel warning during settle vetoes its Enter', async () => {
  if (!tclBin) return requireExpect()
  const warning = paintsFile()['channels-2.1.341']!.screen
  const run = await runFlow({ first: 'paint', paint: [warning, recording().account], gap: 0.5 })
  assert.equal(run.keys, '')
  assert.equal(run.why, 'gate-refused:account')
})

test('real expect leaves account, saved account, replay and confirmation prompts untouched', SLOW, async () => {
  if (!expectBin) return requireExpect()
  for (const mode of ['account-copy', 'account-on-dontask', 'account-current', 'replay:50', 'copy']) {
    const run = await runBlock(mode, { login: mode.startsWith('replay') ? REC_LOGIN : LOGIN, saved: true })
    assert.deepEqual([run.outcome, run.answered, run.keys, run.screen], [mode === 'copy' ? 'gate-refused:copy' : 'gate-refused:account', '', NOTHING, ''], mode)
  }
})

test('real expect leaves the recorded account screens untouched, the one that says "another account" too, even for the very login they name', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const runs = await Promise.all([
    runBlock('paint:account-2.1.352', { login: REC_LOGIN, saved: true }),
    runBlock('paint:account-another-2.1.353', { login: ANOTHER_LOGIN, saved: true }),
  ])
  for (const run of runs) assert.deepEqual([run.outcome, run.answered, run.keys, run.screen], ['gate-refused:account', '', NOTHING, ''])
})

// -- Claude Code 2.1.353's trust screen and its signed out notice, as recorded ------------------------
//
// Recorded on real Claude Code with a made up HOME and config folder and no login (gate-paints.json
// trust-*, signed-out-*). 2.1.353 asks "Trust this folder?", "Trust this repository?" (a subfolder of a
// repository) or "Trust this repository and your home folder?" (a home that is a repository), with the
// folder's path under the heading and "Files here can run code without asking." over "No, exit" and Yes.
// 2.1.352 asked the same three things as "Quick safety check", and its program text is still in 2.1.353, so
// both are answered: Down, then Enter once the marker is READ on Yes. Its notice "Not logged in · run /login"
// comes about 10 s after the live footer, on 2.1.348, 2.1.352 and 2.1.353 alike.

type Recorded = Paint & { live?: string; notice?: string; liveAfterEnterMs?: number; noticeAfterLiveMs?: number; liveAtMs?: number }
const recorded = (name: string) => paintsFile()[name] as Recorded
const TRUST_353 = ['trust-2.1.353', 'trust-repo-2.1.353', 'trust-home-repo-2.1.353']
const TRUST_352 = ['trust-2.1.352', 'trust-repo-2.1.352', 'trust-home-repo-2.1.352']
/** A recorded trust screen answering Down and Enter as it did; `edit` changes what it paints, `notice` adds its signed out notice. */
function trustFlow(name: string, { edit = (s: string) => s, notice = false, ...flow }: Flow & { edit?: (s: string) => string; notice?: boolean } = {}) {
  const r = recorded(name)
  const onYes = notice ? [r.live!, r.notice!] : r.live!
  // a folder of another name is the session's own by that name
  return runFlow({ first: 'paint', paint: edit(r.screen), workdir: edit(paintedIn(r.screen)), steps: [['\\x1b\\[B', edit(r.down![0]!), ''], ['\\r', onYes, 'Yes']], redrawGap: r.noticeAfterLiveMs! / 1000, ...flow })
}
test('trust: a folder called by a word of a live session is still asked about, and only the whole known question is answered', async () => {
  if (!tclBin) return requireExpect()
  const called = (word: string) => (s: string) => s.replaceAll('/home/you', `/home/you/${word}`)
  const words = ['experimental-bot', 'connecting']
  const known = await Promise.all(TRUST_353.flatMap((name) => words.map((word) => trustFlow(name, { edit: called(word) }))))
  known.forEach((run, i) => assert.deepEqual([...told(run), run.pressed], ['live', 'trust', D + E, ['Yes']], `${TRUST_353[Math.floor(i / 2)]} ${words[i % 2]}`))
  // One row more that nobody read: no key, as in any other folder.
  const paint = recorded('trust-2.1.353').screen
  const more = await Promise.all(words.map((word) => runFlow({
    first: 'paint', paint: withRowAfter(called(word)(paint), '\u001b]8;;\u0007\r\r\n', UNREAD_ROW), workdir: called(word)(paintedIn(paint)), steps: [],
  })))
  more.forEach((run, i) => assert.deepEqual([run.outcome, run.keys, run.pressed], ['gate-unreadable:trust', '', []], words[i]))
})
/** A recorded start, painted when it came, its notice as long after the live footer as it came. */
function signedOutFlow(name: string, flow: Flow = {}, late?: string) {
  const r = recorded(name)
  const live = r.liveAtMs! / 1000
  return runFlow({ first: 'paint', paint: [r.screen, late ?? r.notice!], paintAt: [live, live + (late ? 8 : r.noticeAfterLiveMs! / 1000)], ...flow })
}

test('trust: the recorded 2.1.353 screens (a folder, a repository, a repository holding the home folder) get Down, then Enter on Yes, and go live, and 2.1.352\'s still do, decoded or not', async () => {
  if (!tclBin) return requireExpect()
  const names = [...TRUST_353, ...TRUST_352]
  const runs = await Promise.all([false, true].flatMap((bytes) => names.map((name) => trustFlow(name, { bytes }))))
  runs.forEach((run, i) => assert.deepEqual([...told(run), run.pressed], ['live', 'trust', D + E, ['Yes']], `${names[i % names.length]} ${i}`))
})

test('trust: the folder\'s path, painted between 2.1.353\'s heading and its options, decides nothing, whatever the folder is called', async () => {
  if (!tclBin) return requireExpect()
  const named = (s: string) => s.replaceAll('/home/you', '/home/you/Yes, I trust this folder')
  // Room for "No, exit" only: no key, though the path says Yes.
  const narrow = recorded('trust-narrow-2.1.353').screen
  assert.ok(narrow.includes('/home/you/project') && !narrow.includes('Yes'), 'the recording paints no Yes')
  const unread = await runFlow({ first: 'paint', paint: named(narrow), workdir: named('/home/you/project') })
  assert.deepEqual([unread.outcome, unread.answered, unread.keys, unread.pressed], ['gate-unreadable:trust', '', '', []])
  // A marker glyph this block does not know: where the marker stands cannot be read, so no key at all, no arrow either.
  const unknownMark = (s: string) => named(s).replaceAll('\u276f', '\u25b8')
  const runs = await Promise.all(TRUST_353.map((name) => trustFlow(name, { edit: unknownMark })))
  runs.forEach((run, i) => assert.deepEqual([...told(run), run.pressed, run.why], ['gate-unreadable:trust', '', '', [], 'gate-unreadable:trust'], TRUST_353[i]))
  // The same paths under the marker it knows: Down, read on Yes, then Enter.
  const known = await Promise.all(TRUST_353.map((name) => trustFlow(name, { edit: named })))
  known.forEach((run, i) => assert.deepEqual([...told(run), run.pressed], ['live', 'trust', D + E, ['Yes']], TRUST_353[i]))
  // A path with signs beyond plain letters.
  const accents = await Promise.all(TRUST_353.map((name) => trustFlow(name, { edit: (s) => s.replaceAll('/home/you', '/home/you/caf\u00e9 \u20ac') })))
  accents.forEach((run, i) => assert.deepEqual([...told(run), run.pressed], ['live', 'trust', D + E, ['Yes']], `${TRUST_353[i]}, a path with signs`))
  // A path that says the question's own sentence: the sentence itself still stands under it, and that one counts.
  const says = (s: string) => s.replaceAll('/home/you', '/home/you/Files here can run code without asking.')
  const same = await Promise.all(TRUST_353.map((name) => trustFlow(name, { edit: says })))
  same.forEach((run, i) => assert.deepEqual([...told(run), run.pressed], ['live', 'trust', D + E, ['Yes']], TRUST_353[i]))
  // The same with that sentence gone from the question: only the path says it, and nothing is pressed.
  const sentence = 'Files\u001b[8Ghere\u001b[13Gcan\u001b[17Grun\u001b[21Gcode\u001b[26Gwithout\u001b[34Gasking.'
  assert.ok(recorded('trust-2.1.353').screen.includes(sentence), 'the recording paints the sentence so')
  const only = await Promise.all(TRUST_353.map((name) => trustFlow(name, { edit: (s) => says(s).replace(sentence, 'Yes lets it pre-approve tools.') })))
  only.forEach((run, i) => assert.deepEqual([...told(run), run.pressed], ['gate-unreadable:trust', '', '', []], TRUST_353[i]))
})

test('trust: two screens in one read: what stands on the screen is read, never a trust question that was painted before it', async () => {
  if (!tclBin) return requireExpect()
  // NOT recorded: a made up next screen whose marker stands on Yes, painted before the block has read the trust screen.
  // Its rows are not the bypass warning's, so it gets no key: a Down for the trust question would go to it.
  const next = '\u001b[2J\u001b[H  WARNING: Claude Code running in Bypass Permissions mode\r\n\r\n  \u276f Yes, I accept\r\n    No, exit\r\n\r\n  enter to confirm \u00b7 esc to cancel\r\n'
  const runs = await Promise.all(TRUST_353.map((name) => trustFlow(name, { edit: (s) => (s.includes('Trust') ? s + next : s) })))
  runs.forEach((run, i) => assert.deepEqual([...told(run), run.pressed], ['gate-unreadable:bypass', '', '', []], TRUST_353[i]))
})

test('trust: no other trust question of 2.1.353 gets a key, nor its heading over other words: only the three the Helper answered before', async () => {
  if (!tclBin) return requireExpect()
  const heading = 'Trust\u001b[8Gthis\u001b[13Gfolder?'
  const files = 'Files\u001b[8Ghere\u001b[13Gcan\u001b[17Grun\u001b[21Gcode'
  const screen = recorded('trust-2.1.353').screen
  assert.ok(screen.includes(heading) && screen.includes(files), 'the recording paints these words so')
  // Claude Code 2.1.353's other trust questions, by its own text, and the heading in lower case
  const headings = ['Trust this directory?', 'Trust this plugin directory?', 'Add and trust this folder?', 'Trust every worktree listed in this folder, now or later?', 'trust this folder?']
  const edits = [
    ...headings.map((words) => (s: string) => s.replace(heading, words)),
    // the heading, over what 2.1.352's Remote Control question says instead
    (s: string) => s.replace(files, 'Sessions started here can read, edit, and execute files'),
  ]
  const runs = await Promise.all(edits.map((edit) => trustFlow('trust-2.1.353', { edit })))
  runs.forEach((run, i) => assert.deepEqual([run.answered, run.keys, run.pressed], ['', '', []], String(i)))
})

test('trust: an approved 2.1.353 heading over one of 2.1.353\'s other declines gets no key, the decline marked or Yes first and marked: "exit" is the decline word read', async () => {
  if (!tclBin) return requireExpect()
  // NOT recorded: the trust-2.1.353 screen with its two options replaced. The declines are Claude Code
  // 2.1.353's own words, from the same group of its text as "Trust this folder?". Yes on such a screen
  // grants what the owner never saw (a repository's pre-approved tools, a folder's plugins and hooks).
  const options = '\u001b[2G\u001b[38;5;153m\u276f\u001b[4GNo,\u001b[8Gexit\u001b[39m\r\r\n\u001b[4GYes,\u001b[9GI\u001b[11Gtrust\u001b[17Gthis\u001b[22Gfolder\r\r\n'
  assert.ok(recorded('trust-2.1.353').screen.includes(options), 'the recording paints its options so')
  const row = (marked: boolean, words: string) => (marked ? `\u001b[2G\u001b[38;5;153m\u276f\u001b[4G${words}\u001b[39m` : `\u001b[4G${words}`) + '\r\r\n'
  const yes = 'Yes, I trust this folder'
  const declines = ['No, continue without its permissions', 'No, continue without trusting the repository', "No, continue without this folder's plugins and agent hooks"]
  const layouts = declines.flatMap((no) => [
    { name: `${no}, marked`, options: row(true, no) + row(false, yes) },
    { name: `${no}, Yes first and marked`, options: row(true, yes) + row(false, no) },
  ])
  const runs = await Promise.all(layouts.map((l) => trustFlow('trust-2.1.353', { edit: (s) => s.replace(options, l.options) })))
  // all six compared at once, so a red run names every layout that got a key
  assert.deepEqual(
    runs.map((run, i) => [layouts[i]!.name, ...told(run), run.pressed]),
    layouts.map((l) => [l.name, 'gate-unreadable:trust', '', '', []]),
  )
})

test('trust: a 2.1.353 heading that goes on past "folder" or "repository" is another question and gets no key', async () => {
  if (!tclBin) return requireExpect()
  // NOT recorded: the trust-2.1.353 screen under longer headings. The question ends at its "?".
  const heading = 'Trust\u001b[8Gthis\u001b[13Gfolder?'
  assert.ok(recorded('trust-2.1.353').screen.includes(heading), 'the recording paints its heading so')
  const longer = ["Trust this folder's plugins and agent hooks?", 'Trust this repository for this session only?']
  const runs = await Promise.all(longer.map((words) => trustFlow('trust-2.1.353', { edit: (s) => s.replace(heading, words) })))
  assert.deepEqual(
    runs.map((run, i) => [longer[i], run.answered, run.keys, run.pressed]),
    longer.map((words) => [words, '', '', []]),
  )
})

test('trust: a 2.1.353 trust screen still up is named trust, not unknown, recorded or under words no rule answers', async () => {
  if (!expectBin) return requireExpect()
  // hoai_prompt_name names the screen the supervised wait stopped on. Each recorded 2.1.353 trust
  // screen, and (NOT recorded) each with "Files here can run code" replaced by what 2.1.352's Remote
  // Control question says, so no rule answers it. None says "safety": only the new heading names it.
  const files = 'Files\u001b[8Ghere\u001b[13Gcan\u001b[17Grun\u001b[21Gcode'
  const screens = TRUST_353.map((name) => recorded(name).screen)
  screens.forEach((s, i) => assert.ok(s.includes(files) && !/safety/i.test(s), `${TRUST_353[i]} paints the sentence so, and no "safety"`))
  const raws = [...screens, ...screens.map((s) => s.replace(files, 'Sessions started here can read, edit, and execute files'))]
  const out = await runHelpers(raws.map((raw) => ({ proc: 'hoai_prompt_name', raw })))
  assert.deepEqual(out, raws.map(() => 'trust'))
})

test('signed out: Claude Code\'s own notice, recorded about 10 s after the live footer, is read as signed out, decoded or not, at a start and after the trust screen; a person\'s hoai keeps its 3 s', async () => {
  if (!tclBin) return requireExpect()
  const names = ['signed-out-2.1.353', 'signed-out-2.1.352']
  for (const name of names) assert.ok(recorded(name).noticeAfterLiveMs! > 9000, `${name}: the notice came after the old wait`)
  // decoded, and as the raw UTF-8 bytes a launchd job with no LANG reads (its dot is two bytes then)
  const out = await Promise.all([false, true].flatMap((bytes) => names.map((name) => signedOutFlow(name, { bytes }))))
  out.forEach((run, i) => assert.deepEqual(told(run), ['live-but-not-signed-in', '', ''], `${names[i % 2]} ${i >= 2 ? 'bytes' : 'decoded'}`))
  const trusted = await Promise.all(TRUST_353.map((name) => trustFlow(name, { notice: true })))
  trusted.forEach((run, i) => assert.deepEqual([...told(run), run.pressed], ['live-but-not-signed-in', 'trust', D + E, ['Yes']], TRUST_353[i]))
  // a person's own hoai hands the terminal over as before: its 3 s
  const person = await Promise.all(names.map((name) => signedOutFlow(name, { signedOutWait: 3, wait: false })))
  person.forEach((run, i) => assert.deepEqual(told(run), ['live', '', ''], names[i]))
})

test('signed out: past the first 3 s only the notice\'s own words count, so an old chat saying "Not logged in" keeps a session live, and a claude that ends meanwhile ended a live session, never a start', async () => {
  if (!tclBin) return requireExpect()
  const late = [
    '\u001b[H\u001b[2K  \u23bf  Not logged in \u00b7 Please run /login',
    '\u001b[H\u001b[2K  Not logged in',
    '\u001b[H\u001b[2K  Not logged in \u00b7 Run /status for details',
  ]
  const runs = await Promise.all(late.map((words) => signedOutFlow('signed-out-2.1.353', {}, words)))
  runs.forEach((run, i) => assert.deepEqual([...told(run), run.endedLate], ['live', '', '', false], String(i)))
  // Before this wait the session was handed over 3 s after its live footer, and an end after that was the
  // tail's to see (bin/hoai-core.mjs: code 0, never the fresh start a failed resume gets). It stays so.
  const r = recorded('signed-out-2.1.353')
  const ends = (at: number) => runFlow({ first: 'paint', paint: r.screen, paintAt: [r.liveAtMs! / 1000], exitAt: r.liveAtMs! / 1000 + at })
  const [early, after] = await Promise.all([ends(1), ends(8)])
  assert.deepEqual([early.outcome, early.endedLate], ['exited-during-startup', false], 'inside the first 3 s, as before')
  assert.deepEqual([after.outcome, after.endedLate], ['live', true], 'after them')
})

test('trust and signed out under a real expect: the recorded 2.1.353 screens get Down, Enter; the notice is read with the block\'s own wait, and not with a person\'s 3 s', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const [trusted, repo, older, waited, person, narrow] = await Promise.all([
    runBlock('paint:trust-2.1.353'),
    runBlock('paint:trust-repo-2.1.353'),
    runBlock('paint:trust-2.1.352'),
    runBlock('paint:trust-home-repo-2.1.353', { signedOutWait: null }),
    runBlock('paint:signed-out-2.1.353'),
    runBlock('paint:trust-narrow-2.1.353'),
  ])
  for (const run of [trusted, repo, older]) assert.deepEqual([run.outcome, run.answered, run.keys], ['live', 'trust', DOWN + ENTER])
  assert.deepEqual([waited.outcome, waited.answered, waited.keys], ['live-but-not-signed-in', 'trust', DOWN + ENTER])
  assert.deepEqual([person.outcome, person.keys], ['live', NOTHING])
  assert.deepEqual([narrow.outcome, narrow.keys], ['gate-unreadable:trust', NOTHING])
  const signedOut = await runBlock('paint:signed-out-2.1.353', { signedOutWait: null })
  assert.deepEqual([signedOut.outcome, signedOut.keys], ['live-but-not-signed-in', NOTHING])
})

// -- round 5 (ACCTSCREEN5, B4): the trust screen at the terminal's own width ------------------------------
// Recorded on real 2.1.353 at 80, 100, 120 and 200 columns (test/fixtures/trust-widths-2.1.353.json): the
// rule is as wide as the terminal, a long path goes into a box of two rows at 80 and 100, and at 80 the
// files sentence is wrapped onto two rows. A launch with no terminal (0 by 0) was drawn exactly as at 80.
type WidthPaint = { cols: number; screen: string; down: string[]; live?: string }
const trustWidths = () => JSON.parse(readFileSync(join(repoRoot, 'test', 'fixtures', 'trust-widths-2.1.353.json'), 'utf8')).paints as Record<string, WidthPaint>
const WIDTHS = [80, 100, 120, 200]
const widthPaint = (cols: number) => trustWidths()[`trust-${cols}-2.1.353`]!
/** What the gate reads off `raw` with the terminal `cols` wide (null: no width set, no terminal): the trust option, or none.
 *  The session's folder is the one the recording at that width (80 with none) was drawn in. */
const trustAt = (cols: number | null) =>
  `apply {{raw} { global hoai_cols hoai_workdir; set hoai_workdir {${recordedFolder(cols ?? 80)}}; ${cols === null ? 'unset -nocomplain hoai_cols' : `set hoai_cols ${cols}`}; set f [hoai_gate_frame trust $raw]; if {![llength $f]} { return none }; return [hoai_known_screen trust $f] }} $raw`

test('round 5 B4: the recorded trust screen is read whole at 80, 100, 120 and 200 columns, and only at the width it was drawn at', async () => {
  if (!tclBin) return requireExpect()
  const calls = WIDTHS.flatMap((drawn) => WIDTHS.map((told) => ({ raw: widthPaint(drawn).screen, tcl: trustAt(told) })))
  const out = await runAccountProcs([...calls, { raw: widthPaint(80).screen, tcl: trustAt(null) }, { raw: widthPaint(100).screen, tcl: trustAt(null) }])
  const want = WIDTHS.flatMap((drawn) => WIDTHS.map((told) => (drawn === told ? 'Yes, I trust this folder' : 'none')))
  assert.deepEqual(out, [...want, 'Yes, I trust this folder', 'none'], 'no width known: 80, as Claude Code draws with no terminal')
})

test('round 5 B4: at 80 columns the refusals stay: a clipped or long rule, a cut path box, a cut or changed sentence, a marker in the path', async () => {
  if (!tclBin) return requireExpect()
  const screen = widthPaint(80).screen
  assert.ok(screen.includes('made-up-owner/project') && screen.includes('Learn more: https://code.claude.com/docs/en/permissions'))
  const edits = [
    (s: string) => s,
    (s: string) => s.replace('\u2500', ''),
    (s: string) => s.replace('\u2500', '\u2500\u2500'),
    (s: string) => s.replace('made-up-owner/project', ''),
    (s: string) => s.replace('Learn more: https://code.claude.com/docs/en/permissions', 'Learn more: https://code.claude.com/docs'),
    // (each word is placed by its own cursor move: a word more goes on after it)
    (s: string) => s.replace('asking.', 'asking. Now'),
    (s: string) => s.replace('/project', '/pro\u276fject'),
    (s: string) => s.replace('folder?', 'folder? Or not.'),
  ]
  edits.slice(1).forEach((edit, i) => assert.notEqual(edit(screen), screen, `edit ${i + 1} changes the recorded bytes`))
  const out = await runAccountProcs(edits.map((edit) => ({ raw: edit(screen), tcl: trustAt(80) })))
  assert.deepEqual(out, ['Yes, I trust this folder', 'none', 'none', 'none', 'none', 'none', 'none', 'none'])
  // The address left out whole is a form Claude Code paints itself (recorded on 2.1.355 at 50 columns: gate-starts.json
  // trust-2.1.355-50x30), so that one is the known question.
  const bare = screen.replace('Learn more: https://code.claude.com/docs/en/permissions', 'Learn more')
  assert.deepEqual(await runAccountProcs([{ raw: bare, tcl: trustAt(80) }]), ['Yes, I trust this folder'])
})

test('round 5 B4: the whole gate on the recorded screens of each width: Down, then Enter on Yes, live; and no key when told another width', async () => {
  if (!tclBin) return requireExpect()
  const live = widthPaint(80).live!
  const flow = (drawn: number, termCols: number) => {
    const p = widthPaint(drawn)
    return runFlow({ first: 'paint', paint: p.screen, steps: [['\\x1b\\[B', p.down[0]!, ''], ['\\r', live, 'Yes']], termCols })
  }
  const runs = await Promise.all(WIDTHS.map((w) => flow(w, w)))
  runs.forEach((run, i) => assert.deepEqual([...told(run), run.pressed], ['live', 'trust', D + E, ['Yes']], String(WIDTHS[i])))
  const wrong = await Promise.all([flow(100, 80), flow(80, 100), flow(200, 120)])
  for (const run of wrong) assert.deepEqual([run.outcome, run.keys, run.pressed], ['gate-unreadable:trust', '', []])
})

test('round 5 B4 under a real expect: the 80 column screen in an 80 column terminal and in one with no size gets Down, Enter; a screen of another width gets nothing', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const dir = scratchDir('hoai-gate-widths-')
  const file = join(dir, 'paints.json')
  // the simulator's own form for a recorded screen with its keys (gate-paints.json "trust-2.1.353")
  const as = (p: WidthPaint) => ({ screen: p.screen, down: p.down, enterAt: ['exit', 'live'], live: widthPaint(80).live, liveAfterEnterMs: 300, notice: '', noticeAfterLiveMs: 1000, digits: {}, enter: 'exit' })
  writeFileSync(file, JSON.stringify({ paints: Object.fromEntries(WIDTHS.map((w) => [`w${w}`, as(widthPaint(w))])) }))
  const [eighty, sizeless, hundred, wide, narrow, elsewhere] = await Promise.all([
    runBlock('paint:w80', { paints: file, cols: 80 }),
    runBlock('paint:w80', { paints: file, cols: null }),
    runBlock('paint:w100', { paints: file, cols: 100 }),
    runBlock('paint:w100', { paints: file, cols: 80 }),
    runBlock('paint:w80', { paints: file, cols: 120 }),
    // round 9: the gate left to read its own working folder, this test's and not the one the wrapped path names
    runBlock('paint:w80', { paints: file, cols: 80, workdir: null }),
  ])
  for (const run of [eighty, sizeless, hundred]) assert.deepEqual([run.outcome, run.answered, run.keys], ['live', 'trust', DOWN + ENTER])
  for (const run of [wide, narrow, elsewhere]) assert.deepEqual([run.outcome, run.keys], ['gate-unreadable:trust', NOTHING])
})

test('Unix startup and late resume leave both account screens to the owner even on a saved login', async () => {
  if (!tclBin) return requireExpect()
  for (const flow of [
    { login: REC_LOGIN, first: 'recorded' }, { login: REC_LOGIN, first: 'recorded', at: 75 },
    { login: LOGIN, first: 'copy' }, { login: LOGIN, saved: true, logged: CURRENT },
  ] as Flow[]) {
    const run = await runFlow(flow)
    assert.deepEqual([run.keys, run.answered, run.pressed], ['', '', []])
    assert.match(run.why, /^gate-refused:(account|copy)$/)
  }
})

test('Unix startup refuses an account prompt without writing pane text to status', async () => {
  if (!tclBin) return requireExpect()
  const run = await runFlow({ first: 'recorded', login: 'other' })
  assert.equal(run.why, 'gate-refused:account')
  assert.equal(run.screen, '')
})

for (const choice of ['Exit', 'Copy', 'Continue']) {
  test('split repaint across quiet waits never sends the channel key to ' + choice, async () => {
    if (!tclBin) return requireExpect()
    const rec = recording()
    const warning = paintsFile()['channels-2.1.341']!.screen
    const next = choice === 'Exit' ? rec.account : choice === 'Copy' ? rec.onCopy : rec.confirmPaint + rec.up
    const cut = next.indexOf(choice === 'Continue' ? 'session' : 'belongs')
    assert.ok(cut > 0)
    for (const finish of [0.6, 1.7]) {
      const run = await runFlow({
        first: 'paint', paint: [warning, next.slice(0, cut), next.slice(cut)], paintAt: [0, 0.25, finish],
        steps: [['\\x1b\\[B', rec.downs[0]!, '']],
      })
      assert.equal(run.keys, '', 'completion at ' + finish)
      assert.equal(run.why, choice === 'Continue' ? 'gate-refused:copy' : 'gate-refused:account')
      assert.equal(run.screen, '')
    }
  })
}

test('an erased gate cannot authorize a digit, Down or Enter on an unknown dialog', async () => {
  if (!tclBin) return requireExpect()
  const warning = paintsFile()['channels-2.1.341']!.screen
  const trust = paintsFile()['trust-2.1.353']!.screen
  const replacement = fullPaint(['  Choose a destination', '  ❯ Continue', '    Go Back', '  enter to confirm'])
  for (const gate of [warning.replace('❯', ' '), trust, warning]) {
    const run = await runFlow({ first: 'paint', paint: [gate, replacement], gap: 0.25 })
    assert.equal(run.keys, '')
  }
  const afterDown = await runFlow({ first: 'paint', paint: trust, steps: [['\\x1b\\[B', replacement, '']] })
  assert.equal(afterDown.keys, DOWN)
})

for (const choice of ['Exit', 'Copy', 'Continue']) {
  test('round 4 startup refuses every new border cell over the warning on ' + choice, async () => {
    if (!tclBin) return requireExpect()
    const r = recording()
    const next = choice === 'Exit' ? r.account : choice === 'Copy' ? r.onCopy : r.confirmPaint + r.up
    const start = next.indexOf('▔')
    assert.ok(start > 0)
    for (const cells of [9, 1, 10, 60, 120]) {
      const cut = start + cells
      const run = await runFlow({
        first: 'paint', paint: [paintsFile()['channels-2.1.341']!.screen, next.slice(0, cut), next.slice(cut)],
        paintAt: [0, 0.25, 3], steps: [],
      })
      assert.equal(run.keys, '', choice + ' at cell ' + cells)
    }
  })
}

test('round 4 startup rejects foreign rows already present on the first read and changes after Down', async () => {
  if (!tclBin) return requireExpect()
  const warning = paintsFile()['channels-2.1.341']!.screen
  for (const row of ['> Continue', '▔', '未知', 'a new question']) {
    const mixed = warning.replace('WARNING:', row + '\r\nWARNING:')
    assert.equal((await runFlow({ first: 'paint', paint: mixed, steps: [] })).keys, '', row)
  }
  const trust = paintsFile()['trust-2.1.353']!
  const moved = trust.down![0]!
  const run = await runFlow({ first: 'paint', paint: trust.screen, steps: [['\\x1b\\[B', moved + '\r\n▔', '']] })
  assert.equal(run.keys, DOWN)
})

test('round 4 a seeded cut of every recording and every visible account prefix invalidate startup', async () => {
  if (!tclBin) return requireExpect()
  const { recordedLooks } = await import('./helpers/account-screens.ts')
  const warning = paintsFile()['channels-2.1.341']!.screen
  let seed = 559
  const cuts = Object.values(paintsFile()).map(({ screen }) => {
    seed = (seed * 48271) % 2147483647
    const start = screen.search(/[A-Za-z▔]/)
    return screen.slice(0, start + 1 + seed % (screen.length - start - 1))
  })
  const cells = Array.from(recordedLooks()[0]!.trim().replaceAll('\n', '\r\n'))
  // One Tcl process can check the gate predicate at every cell without starting a PTY for each one.
  const cases = [...cuts, ...cells.map((_, i) => cells.slice(0, i + 1).join(''))]
  const answers = await runAccountProcs(cases.map(cut => ({
    raw: warning + '\r\n' + cut,
    tcl: 'llength [hoai_gate_frame channels $raw]',
  })))
  assert.equal(answers.filter(n => n !== '0').length, 0)
})

// -- round 4 survivors G1 and G4: the gate reads its frame twice, and its options are exactly the gate's ------

test('round 5 G1: the recorded trust screen changing between the gate\'s two reads sends no key, even when it changes back', async () => {
  if (!tclBin) return requireExpect()
  const trust = paintsFile()['trust-2.1.353']!.screen
  // the second read drains what is queued: here, the bytes the test hands the stand-in expect
  const more = [
    `set hoai_workdir {${paintedIn(trust)}}`,
    'if {[llength [info commands expect]]} { rename expect {} }',
    'proc expect {args} { upvar 1 body body; append body $::queued; set ::queued "" }',
    'proc choose {raw queued} { global hoai_outcome; set hoai_outcome ""; set ::queued $queued; lassign [hoai_read_twice hoai_question raw] gate state; return "$gate|$state|$hoai_outcome" }',
  ]
  const flicker = '\x1b[2J' // the screen wiped: no gate at all in between
  const out = await runAccountProcs([
    { raw: trust, tcl: 'expr {[set ::first $raw] ne ""}' },
    // controls: the same frame on both reads; and the frame the drain leaves is the recorded one again
    { raw: trust, tcl: 'choose $raw ""' },
    { raw: trust + flicker + trust, tcl: 'expr {[hoai_gate_frame trust $raw] eq [hoai_gate_frame trust $::first]}' },
    { raw: trust + flicker, tcl: 'llength [hoai_gate_frame trust $raw]' },
    // the first read saw no gate, the second sees the recorded one: not two equal reads
    { raw: trust + flicker, tcl: 'choose $raw $::first' },
    // the first read saw the gate, the second does not
    { raw: trust, tcl: `choose $raw {${flicker}}` },
  ], more)
  // `changed` is no `yes`: hoai_answer names the gate and sends nothing (the row rule's own test above)
  assert.deepEqual(out, ['1', 'trust|yes|', '1', '0', 'trust|changed|', '|changed|'])
})

test('round 5 G4: a bypass screen whose options are not exactly its two sends no key, though it has the words to press', async () => {
  if (!tclBin) return requireExpect()
  for (const mode of ['bypass-unknown-no', 'bypass-extra-yes']) {
    const r = await runBlock(mode)
    assert.equal(r.keys, NOTHING, mode)
    assert.match(r.outcome, /^gate-unreadable:bypass$/, mode)
  }
  // the control: the two options as drawn get Down, then Enter on Yes
  const ok = await runBlock('bypass-no-first')
  assert.deepEqual([ok.outcome, ok.keys], ['live', DOWN_ENTER])
})

test('round 4 a clipped trust border invalidates even an otherwise complete gate', async () => {
  if (!tclBin) return requireExpect()
  const trust = paintsFile()['trust-2.1.353']!.screen
  const results = await runAccountProcs([trust, trust.replace('─', ''), trust.replace('─', '──')].map(raw => ({
    raw, tcl: 'expr {[llength [hoai_gate_frame trust $raw]] > 0}',
  })), [`set hoai_workdir {${paintedIn(trust)}}`])
  assert.deepEqual(results, ['1', '0', '0'])
})

// -- round 7 (rvacctscreen5 B5, B9 to B13; rvacctscreen6 finding 1): every row of a start up screen is read --------
// Each gate read its paragraphs whole (round 7; since round 8 the whole screen is one known screen). A screen with
// one row more that nobody read is not the screen this rule knows, so no key goes out: read at the frame (the
// review's probe, tclsh gate-frame-probe.tcl), and through the whole gate block, where nothing at all is sent.
// The C# twin (bin/win32-accept-dev-channels.ps1) answers the dev channels warning only: it refuses the same
// screens as the console shows them, and its channels pattern reads each of those rows whole too.

/** A start up screen as the review's probe draws it: its heading rows, its two options (marker on the first), the footer. */
const probeFrame = (head: string[], opts: string[]) =>
  '\x1b[2J\x1b[H' + head.map((row) => `  ${row}\r\n`).join('') + '\r\n' +
  opts.map((o, i) => (i ? `    ${o}\r\n` : `  \u276f ${o}\r\n`)).join('') + '\r\n  enter to confirm \u00b7 esc to cancel\r\n'
const UNREAD = 'One more row nobody read.'
const UNREAD_ROW = `\u001b[2G${UNREAD}\r\r\n`
/** `screen` with `row` put in right after `at` (which must occur exactly once). */
function withRowAfter(screen: string, at: string, row: string): string {
  assert.equal(screen.split(at).length - 1, 1, `one ${JSON.stringify(at)} in the recorded screen`)
  return screen.replace(at, () => at + row)
}
/** What the gate reads off `raw` for `gate`: the trust option, keys (a frame), or none. */
const frameAt = (gate: string, folder = '') =>
  gate === 'trust'
    ? 'apply {{raw} { set ::hoai_workdir {' + folder + '}; set f [hoai_gate_frame trust $raw]; if {![llength $f]} { return none }; return [hoai_known_screen trust $f] }} $raw'
    : `apply {{raw} { expr {[llength [hoai_gate_frame ${gate} $raw]] ? "keys" : "none"} }} $raw`
/** A screen as the Windows console helper sees it: each row trimmed, blank rows kept, the whole trimmed. */
const consoleOf = (rows: string[]) => rows.map((row) => row.trim()).join('\n').trim()
const CHANNEL_ROWS = [
  'WARNING: Loading development channels', '',
  '--dangerously-load-development-channels is for local channel development only. Do not use this option to run channels you have downloaded off the internet.', '',
  'Please use --channels to run a list of approved channels.', '',
  'Channels: server:bgos', '',
  '\u276f 1. I am using this for local development', '2. Exit', '',
  'enter to confirm \u00b7 esc to cancel',
]
/** A trust paint as recorded, then with the unread row put in after `at`: what the frame reads, and the whole gate on the second. */
async function trustRound7(name: string, at: string, yes: string) {
  const p = paintsFile()[name]!
  const unread = withRowAfter(p.screen, at, UNREAD_ROW)
  const steps: [string, string, string][] = [['\\x1b\\[B', p.down![0]!, ''], ['\\r', (p as Paint & { live: string }).live, 'Yes']]
  const [read, flowControl, flowUnread] = await Promise.all([
    runAccountProcs([p.screen, unread].map((raw) => ({ raw, tcl: frameAt('trust', paintedIn(p.screen)) }))),
    runFlow({ first: 'paint', paint: p.screen, steps }),
    runFlow({ first: 'paint', paint: unread, steps }),
  ])
  assert.deepEqual([flowUnread.outcome, flowUnread.keys, flowUnread.pressed], ['gate-unreadable:trust', '', []], `${name} with an unread row: not one key`)
  assert.deepEqual(told(flowControl), ['live', 'trust', D + E], `${name}: the recorded screen gets Down, Enter`)
  assert.deepEqual(read, [yes, 'none'], `${name}: the recorded screen reads, and with one row more nobody read it does not`)
}
/** The whole gate on a screen no recording answers: `steps: []` makes any key the stand in gets a WRONG one, recorded. */
const flowNoSteps = (paint: string) => runFlow({ first: 'paint', paint, steps: [] })

test('round 7 B5: the trust screen\'s files paragraph must be its whole body; a row under it that nobody read gets no key, in Tcl and in the C# twin', async () => {
  if (!tclBin) return requireExpect()
  // "Trust this folder?" and "Trust this repository?" (lib/gate-block.tcl hoai_known_screens)
  await trustRound7('trust-2.1.353', '\u001b]8;;\u0007\r\r\n', 'Yes, I trust this folder')
  await trustRound7('trust-repo-2.1.353', '\u001b]8;;\u0007\r\r\n', 'Yes, I trust this repository')
  const files = 'Files here can run code without asking. Learn more: https://code.claude.com/docs/en/permissions'
  for (const rows of [['Trust this folder?', '/Users/you/project', '', files], ['Trust this folder?', '/Users/you/project', '', files, UNREAD]]) {
    assert.doesNotMatch(consoleOf([...rows, '', '\u276f No, exit', 'Yes, I trust this folder', '', 'enter to confirm \u00b7 esc to cancel']), twinGate())
  }
})

test('round 7 B9: the trust screen\'s repository words must be read to its last row; a row under them that nobody read gets no key, in Tcl and in the C# twin', async () => {
  if (!tclBin) return requireExpect()
  // both forms of the words: "Saying yes trusts that whole repository ..." and "This repository holds your home folder ..."
  await trustRound7('trust-repo-2.1.352', '\u001b[10Gcommands.\r\r\n', 'Yes, I trust this folder and its repository')
  await trustRound7('trust-home-repo-2.1.352', '\u001b[78Gcommands.\r\r\n', 'Yes, I trust this folder and its repository')
  const words = 'Saying yes trusts that whole repository, including anything added there later, and its settings can run commands.'
  for (const rows of [['Accessing workspace:', '', '/home/you/project', '', 'This folder is part of the repository at:', '/home/you', '', words, UNREAD]]) {
    assert.doesNotMatch(consoleOf([...rows, '', '\u276f No, exit', 'Yes, I trust this folder and its repository', '', 'enter to confirm \u00b7 esc to cancel']), twinGate())
  }
})

test('round 7 B10: the bypass warning must be the whole heading; a row under it that nobody read gets no key, in Tcl and in the C# twin', async () => {
  if (!tclBin) return requireExpect()
  const W = 'WARNING: Claude Code running in Bypass Permissions mode'
  const opts = ['No, exit', 'Yes, I accept']
  const [read, flow] = await Promise.all([
    runAccountProcs([{ raw: probeFrame([W], opts), tcl: frameAt('bypass') }, { raw: probeFrame([W, UNREAD], opts), tcl: frameAt('bypass') }]),
    flowNoSteps(probeFrame([W, UNREAD], opts)),
  ])
  assert.deepEqual([flow.outcome, flow.keys, flow.pressed], ['gate-unreadable:bypass', '', []])
  assert.deepEqual(read, ['keys', 'none'])
  for (const head of [[W], [W, UNREAD]]) assert.doesNotMatch(consoleOf([...head, '', '\u276f No, exit', 'Yes, I accept', '', 'enter to confirm \u00b7 esc to cancel']), twinGate())
})

test('round 7 B11: the resume question in its older words (2.1.278) was never recorded whole: no key, with a row under it that nobody read or without one, in Tcl and in the C# twin', async () => {
  if (!tclBin) return requireExpect()
  // (the old chat questions as 2.1.351 and newer ask them are walked on real starts below)
  const R = 'Resuming the full session will consume a substantial portion. We recommend resuming from a summary.'
  const opts = ['1. Resume from summary (recommended)', '2. Resume full session as-is']
  const unread = 'Another row nobody read.'
  const [read, ...flows] = await Promise.all([
    runAccountProcs([{ raw: probeFrame([R], opts), tcl: frameAt('resume') }, { raw: probeFrame([R, unread], opts), tcl: frameAt('resume') }]),
    flowNoSteps(probeFrame([R], opts)),
    flowNoSteps(probeFrame([R, unread], opts)),
  ])
  for (const flow of flows) assert.deepEqual([flow.outcome, flow.why, flow.keys, flow.pressed], ['gate-unreadable:unknown', 'gate-unrecognised', '', []])
  assert.deepEqual(read, ['none', 'none'])
  for (const head of [[R], [R, unread]]) assert.doesNotMatch(consoleOf([...head, '', '\u276f 1. Resume from summary (recommended)', '2. Resume full session as-is', '', 'enter to confirm \u00b7 esc to cancel']), twinGate())
})

test('round 7 B12: the channels warning ends in exactly one Channels row; a row under it that nobody read gets no key, in Tcl and in the C# twin', async () => {
  if (!tclBin) return requireExpect()
  const warning = paintsFile()['channels-2.1.341']!.screen
  const unread = withRowAfter(warning, 'server:bgos\u001b[39m\r\r\n', '\r\r\n\u001b[3GAnother row nobody read.\r\r\n')
  const [read, control, flow] = await Promise.all([
    runAccountProcs([{ raw: warning, tcl: frameAt('channels') }, { raw: unread, tcl: frameAt('channels') }]),
    runFlow({ first: 'channels' }),
    flowNoSteps(unread),
  ])
  assert.deepEqual([flow.outcome, flow.keys, flow.pressed], ['gate-unreadable:channels', '', []])
  // (the stand in's warning leads to the account screen, which is the owner's: the warning itself got its Enter)
  assert.deepEqual([control.answered, control.keys, control.pressed], ['channels', E, ['channels']], 'the recorded warning gets its Enter')
  assert.deepEqual(read, ['keys', 'none'])
  const gate = twinGate()
  assert.match(consoleOf(CHANNEL_ROWS), gate, 'the C# twin: the warning as the console shows it')
  const at = CHANNEL_ROWS.indexOf('Channels: server:bgos') + 1
  assert.doesNotMatch(consoleOf([...CHANNEL_ROWS.slice(0, at), '', 'Another row nobody read.', ...CHANNEL_ROWS.slice(at)]), gate)
})

test('round 7 B13: the channels warning\'s second paragraph must be read; a row in its place that nobody read gets no key, in Tcl and in the C# twin', async () => {
  if (!tclBin) return requireExpect()
  const warning = paintsFile()['channels-2.1.341']!.screen
  const from = warning.indexOf('\u001b[3GPlease')
  const to = warning.indexOf('channels.\r\r\n', from) + 'channels.\r\r\n'.length
  assert.ok(from > 0 && to > from, 'the second paragraph is one row of the recorded warning')
  const unread = warning.slice(0, from) + '\u001b[3GAnother row nobody read.\r\r\n' + warning.slice(to)
  const [read, flow] = await Promise.all([
    runAccountProcs([{ raw: warning, tcl: frameAt('channels') }, { raw: unread, tcl: frameAt('channels') }]),
    flowNoSteps(unread),
  ])
  assert.deepEqual([flow.outcome, flow.keys, flow.pressed], ['gate-unreadable:channels', '', []])
  assert.deepEqual(read, ['keys', 'none'])
  const rows = CHANNEL_ROWS.map((row) => (row.startsWith('Please use') ? 'Another row nobody read.' : row))
  assert.notDeepEqual(rows, CHANNEL_ROWS)
  assert.doesNotMatch(consoleOf(rows), twinGate())
})

// -- round 8 (ACCTSCREEN8, the rule after review round 7): a start up screen is answered only when the whole of it,
// whitespace aside, is one of the screens recorded word for word. Seven rounds of reading a screen row by row each found
// new rows the reading let through (rows nobody read under a heading, text after a blank row). Now any difference at all
// (an extra row, a changed word, text after a blank row) presses nothing, and the screen is reported: the gate's outcome
// is gate-unreadable:<gate>, which the supervised tail holds and the existing card reaches the owner with.

/** A start up screen drawn as the reviews' probes draw it: heading rows, the options with the marker on option `at`, the footer. */
const r8Frame = (head: string[], opts: string[], at = 0) =>
  '\x1b[2J\x1b[H' + head.map((row) => `  ${row}\r\n`).join('') + '\r\n' +
  opts.map((o, i) => (i === at ? `  \u276f ${o}\r\n` : `    ${o}\r\n`)).join('') + '\r\n  enter to confirm \u00b7 esc to cancel\r\n'
const R8_BYPASS = ['WARNING: Claude Code running in Bypass Permissions mode']
const R8_BYPASS_OPTS = ['No, exit', 'Yes, I accept']
const R8_RESUME = ['Resuming the full session will consume a substantial portion. We recommend resuming from a summary.']
const R8_RESUME_OPTS = ['1. Resume from summary (recommended)', '2. Resume full session as-is']
const R8_SHORT_TRUST = ['Accessing workspace:', 'Quick safety check: Is this a project you trust?']
const R8_SHORT_TRUST_OPTS = ['No, exit', 'Yes, I trust this folder']
/** The row the round 8 probes add: plain words, nothing a reader could take for a threat. */
const R8_ROW = 'One more row nobody read.'
type KnownFrame = { name: string; gate: string; cols: number; raw: string; folder: string }
/**
 * Every screen the gate knows, as drawn: each recorded trust and channels paint as it opens and after each recorded
 * Down (gate-paints.json, trust-widths-2.1.353.json at the width it was drawn), the recorded starts at the trust and
 * the bypass screen (gate-starts.json, 50 to 200 columns) and at the channels warning after them, and the repo's own
 * short bypass and trust frames with the marker on either option.
 */
function knownFrames(): KnownFrame[] {
  const out: KnownFrame[] = []
  const add = (name: string, gate: string, cols: number, p: { screen: string; down?: string[] }, folder = paintedIn(p.screen, cols)) => {
    out.push({ name, gate, cols, folder, raw: p.screen })
    p.down?.forEach((_, i) => out.push({ name: `${name} after Down ${i + 1}`, gate, cols, folder, raw: p.screen + p.down!.slice(0, i + 1).join('') }))
  }
  for (const [name, p] of Object.entries(paintsFile())) {
    if (/^trust-(?!narrow)/.test(name)) add(name, 'trust', 100, p)
    if (name === 'channels-2.1.341') add(name, 'channels', 100, p)
  }
  for (const [name, p] of Object.entries(trustWidths())) add(name, 'trust', p.cols, p)
  for (const [name, start] of Object.entries(gateStarts)) {
    add(`start ${name}`, start.gate, start.size[0]!, { screen: paintedBy(start.parts, 0), down: [start.parts[1]!.map((piece) => piece.text).join('')] }, startedIn(start))
  }
  for (const as of ['2.1.354', '2.1.354-80x24', '2.1.354-200x50']) {
    const start = oldChat[`summary-after-warning-${as}`]!
    add(`start channels-${as}`, 'channels', start.size[0]!, { screen: paintedBy(start.parts, 0) })
  }
  for (const at of [0, 1]) {
    add(`bypass marker on ${at}`, 'bypass', 100, { screen: r8Frame(R8_BYPASS, R8_BYPASS_OPTS, at) })
    add(`short trust marker on ${at}`, 'trust', 100, { screen: r8Frame(R8_SHORT_TRUST, R8_SHORT_TRUST_OPTS, at) })
  }
  return out
}
/** What the gate's frame read says of `raw` at `cols`: keys (a known screen), none, or same (the rows did not change).
 *  The session's folder is the one `original`, or the recordings at that width, were drawn in (round 9), or `folder` when given. */
const r8Read = (gate: string, cols: number, original?: string, folder = paintedIn(original ?? '', cols)) =>
  `apply {{raw} { global hoai_cols hoai_workdir; set hoai_cols ${cols}; set hoai_workdir {${folder}}; ` +
  (original === undefined ? '' : `if {[hoai_drawn_rows $raw] eq [hoai_drawn_rows [encoding convertfrom utf-8 [binary format H* ${Buffer.from(original, 'utf8').toString('hex')}]]]} { return same }; `) +
  `expr {[llength [hoai_gate_frame ${gate} $raw]] ? "keys" : "none"} }} $raw`
/**
 * For the two fuzz tests, thousands of reads: for each of them the gate asks the disk where the session's folder leads and which
 * repository it is in. The recorded folders are under /home, which on a Mac the system's automounter answers, and that was nearly all
 * of the time. The disk does not change meanwhile: the gate's own two procs are asked once per folder, and every read gets their answer.
 */
const R8_ASKED_ONCE = ([['hoai_no_links', 'path', '$path'], ['hoai_session_repository', '', '[hoai_session_folder]']] as const).map(([name, arg, key]) =>
  `rename ${name} ${name}_asked; proc ${name} {${arg}} { global ${name}_said; set at ${key}; ` +
  `if {![info exists ${name}_said($at)]} { set ${name}_said($at) [${name}_asked ${arg && '$path'}] }; return $${name}_said($at) }`)
const r8ReadAll = (cases: { raw: string; gate: string; cols: number; original: string; folder: string }[]) =>
  runAccountProcs(cases.map((c) => ({ raw: c.raw, tcl: r8Read(c.gate, c.cols, c.original, c.folder) })), R8_ASKED_ONCE)
/** `raw` split at its row breaks: [text, break, text, break, ...]. */
const r8Parts = (raw: string) => raw.split(/(\r?\r\n)/)
/** `raw` with `row` drawn as a row of its own after row `i` (after a blank row too, when `blank`). */
function r8Insert(raw: string, i: number, row: string, blank = false): string {
  const parts = r8Parts(raw)
  return parts.slice(0, 2 * i + 2).join('') + (blank ? '\r\r\n' : '') + `\u001b[2G${row}\r\r\n` + parts.slice(2 * i + 2).join('')
}

test('round 8: every recorded start up screen is known, as it opens and after its Down, at the width it was drawn', async () => {
  if (!tclBin) return requireExpect()
  const frames = knownFrames()
  assert.equal(frames.length, 72, 'every recorded look and the repo\'s own frames')
  const out = await runAccountProcs(frames.map((f) => ({ raw: f.raw, tcl: r8Read(f.gate, f.cols, undefined, f.folder) })))
  assert.deepEqual(frames.map((f, i) => `${f.name}: ${out[i]}`), frames.map((f) => `${f.name}: keys`))
})

test('round 8: the reviews\' probes press nothing and are reported: round 5\'s bypass and resume frames, round 7\'s home folder trust screen', async () => {
  if (!tclBin) return requireExpect()
  // rvacctscreen5 gate-frame-probe.tcl: the bypass and resume screens with a row nobody read under the heading
  const bypass = r8Frame([...R8_BYPASS, R8_ROW], R8_BYPASS_OPTS)
  const resume = r8Frame([...R8_RESUME, R8_ROW], R8_RESUME_OPTS)
  // rvacctscreen7 finding 1: the recorded home folder trust screen with a row under "Opened from", and with a
  // paragraph of its own after a blank row
  const p = paintsFile()['trust-home-repo-2.1.353']! as Paint & { live: string }
  const at = '/home/you/work\u001b[39m\r\r\n'
  const one = withRowAfter(p.screen, at, `\u001b[2G${R8_ROW}\r\r\n`)
  const para = withRowAfter(p.screen, at, '\r\r\n\u001b[2GThis repository runs 3 servers on every start.\r\r\n')
  const steps: [string, string, string][] = [['\\x1b\\[B', p.down![0]!, ''], ['\\r', p.live, 'Yes']]
  const [read, flowBypass, flowResume, flowOne, flowPara, control] = await Promise.all([
    runAccountProcs([
      { raw: bypass, tcl: r8Read('bypass', 100) }, { raw: resume, tcl: r8Read('resume', 100) },
      ...[one, para, p.screen].map((raw) => ({ raw, tcl: r8Read('trust', 100, undefined, '/home/you/work') })),
    ]),
    flowNoSteps(bypass), flowNoSteps(resume),
    runFlow({ first: 'paint', paint: one, steps }), runFlow({ first: 'paint', paint: para, steps }),
    runFlow({ first: 'paint', paint: p.screen, steps }),
  ])
  const got = { flowBypass, flowResume, flowOne, flowPara }
  assert.deepEqual(
    Object.entries(got).map(([k, f]) => `${k}: ${f.outcome} keys=${f.keys} pressed=${f.pressed.join(',')}`),
    ['flowBypass: gate-unreadable:bypass keys= pressed=', 'flowResume: gate-unreadable:unknown keys= pressed=', 'flowOne: gate-unreadable:trust keys= pressed=', 'flowPara: gate-unreadable:trust keys= pressed='],
  )
  assert.deepEqual(read, ['none', 'none', 'none', 'none', 'keys'])
  assert.deepEqual(told(control), ['live', 'trust', D + E], 'the recorded home folder screen itself: Down, Enter on Yes')
})

test('round 8: rvacctscreen7\'s fuzz, a row under, after a blank or in place of every row of every recorded screen, reads none', MANY_RUNS, async () => {
  if (!tclBin) return requireExpect()
  const cases: { name: string; gate: string; cols: number; folder: string; raw: string; original: string }[] = []
  for (const f of knownFrames()) {
    const parts = r8Parts(f.raw)
    const rows = parts.filter((_, i) => i % 2 === 0)
    for (const row of [R8_ROW, 'No, exit']) {
      for (let i = 0; i < rows.length - 1; i++) {
        cases.push({ ...f, name: `${f.name} under ${i}`, raw: r8Insert(f.raw, i, row), original: f.raw })
        cases.push({ ...f, name: `${f.name} blank+under ${i}`, raw: r8Insert(f.raw, i, row, true), original: f.raw })
      }
      rows.forEach((text, i) => {
        if (!text.replace(/\x1b\[[0-9;:?]*[A-Za-z]|\x1b\][^\x07]*\x07|\s/g, '')) return
        const copy = [...parts]
        copy[2 * i] = `\u001b[2G${row}`
        cases.push({ ...f, name: `${f.name} in place of ${i}`, raw: copy.join(''), original: f.raw })
      })
    }
  }
  const out = await r8ReadAll(cases)
  const reads = cases.filter((_, i) => out[i] === 'keys').map((c) => c.name)
  const changed = out.filter((o) => o !== 'same').length
  assert.ok(changed >= 1000, `${changed} changed screens of ${cases.length}`)
  assert.deepEqual(reads, [], `${reads.length} changed screens still read`)
})

/**
 * A row for the fuzz, from a seeded generator: random words, a known row of another screen whole or cut, an option
 * with or without the marker, a numbered option, a path, a rule, a dialog border, a path box row ("│ word", "│ /path",
 * no space after the first: what a wrapped path's box draws), other scripts and glyphs, and the row above or below it
 * again. Never blank (a blank row is whitespace, and whitespace is normalised away). A box row is kept as drawn: round
 * 8 mapped them away, and under a path box the gate then took them as the path going on (round 9, ACCTSCREEN9).
 */
function r8BoxRow(next: () => number): string {
  const pick = <T,>(xs: T[]): T => xs[next() % xs.length]!
  const WORDS = ['token', 'project', 'ct', 'made-up-owner/project', 'x', 'workspace-for-a-made-up-owner', 'Yes', 'exit', '.', 'a-b_c']
  const kind = next() % 3
  return kind === 0 ? `\u2502 ${pick(WORDS)}` : kind === 1 ? `\u2502 /${pick(['tmp/other', 'x', 'home/you/project', 'home/you'])}` : `\u2502 ${pick(WORDS)}${pick(WORDS)}`
}
function r8RandomRow(next: () => number, neighbours: string[]): string {
  const pick = <T,>(xs: T[]): T => xs[next() % xs.length]!
  const WORDS = ['the', 'folder', 'trust', 'yes', 'exit', 'continue', 'files', 'here', 'run', 'code', 'session', 'account', 'channels', 'resume', 'warning', 'one', 'more', 'row', 'Learn', 'more:', 'nobody', 'read', 'Enter', 'to', 'confirm']
  const KNOWN = [
    'Trust this folder?', 'Trust this repository?', 'Opened from /home/you/work', 'Files here can run code without asking.',
    'Learn more: https://code.claude.com/docs/en/permissions', 'No, exit', 'Yes, I trust this folder', 'Yes, I accept',
    'WARNING: Claude Code running in Bypass Permissions mode', 'Please use --channels to run a list of approved channels.',
    'Channels: server:bgos', '1. I am using this for local development', '2. Exit', 'enter to confirm \u00b7 esc to cancel',
    'This folder is part of the repository at:', 'Security guide: https://code.claude.com/docs/en/security',
    '1. Resume from summary (recommended)', 'Accessing workspace:', 'Quick safety check: Is this a project you trust?',
  ]
  const kind = next() % 11
  const row = kind === 0 ? Array.from({ length: 1 + (next() % 6) }, () => pick(WORDS)).join(' ')
    : kind === 1 ? pick(KNOWN)
    : kind === 2 ? pick(KNOWN).slice(0, 1 + (next() % 12))
    : kind === 3 ? `\u276f ${pick(KNOWN)}`
    : kind === 4 ? `${1 + (next() % 3)}. ${pick(WORDS)} ${pick(WORDS)}`
    : kind === 5 ? `/home/you/${pick(WORDS)} ${pick(WORDS)}`
    : kind === 6 ? pick(['\u2500'.repeat(1 + (next() % 120)), '\u2594'.repeat(40), '\u2502 a b', '> Continue', '\u672a\u77e5', '\u25cf Done.', '\u23fa Done.'])
    : kind === 7 ? pick(neighbours.filter((r) => r.trim()).concat([R8_ROW]))
    : kind === 8 ? `${pick(WORDS)}${pick(['', '.', ',', '?'])}`
    : kind === 9 ? `\u2502 ${pick(WORDS)}`
    : R8_ROW
  return row.trim() ? row : R8_ROW
}

test('round 8 fuzz: one random row added to each known screen, at every row, never reads (so never presses)', MANY_RUNS, async () => {
  if (!tclBin) return requireExpect()
  let seed = 20_261
  const next = () => (seed = (seed * 48271) % 2147483647)
  const plain = (s: string) => s.replace(/\x1b\[[0-9;:?]*[A-Za-z]|\x1b\][^\x07]*\x07/g, '').trim()
  const cases: { name: string; gate: string; cols: number; folder: string; raw: string; original: string; row: string; under: string }[] = []
  for (const f of knownFrames()) {
    const rows = r8Parts(f.raw).filter((_, i) => i % 2 === 0)
    for (let i = 0; i < rows.length - 1; i++) {
      // three random rows, and (round 9) one path box row, under or after a blank under every row
      for (let k = 0; k < 4; k++) {
        const row = k === 3 ? r8BoxRow(next) : r8RandomRow(next, [plain(rows[i]!), plain(rows[i + 1] ?? '')])
        cases.push({ ...f, name: `${f.name} row ${i}`, row, under: plain(rows[i]!), raw: r8Insert(f.raw, i, row, k === 2 || (k === 3 && i % 2 === 1)), original: f.raw })
      }
    }
  }
  const out = await r8ReadAll(cases)
  const reads = cases.filter((_, i) => out[i] === 'keys').map((c) => `${c.name}: ${JSON.stringify(c.row)}`)
  const changed = out.filter((o) => o !== 'same').length
  assert.ok(changed >= 1200, `${changed} changed screens of ${cases.length}`)
  // The box rows are in it, as drawn, and some of them right under a recorded path box.
  const boxRows = cases.filter((c, i) => /^\u2502 \S+$/.test(c.row) && out[i] !== 'same')
  const underBox = boxRows.filter((c) => c.under.includes('\u2502'))
  assert.ok(boxRows.length >= 300, `${boxRows.length} changed screens with a box row`)
  assert.ok(underBox.length >= 8, `${underBox.length} of them right under a path box row`)
  assert.deepEqual(reads, [], `${reads.length} screens with a random row still read`)
})

/** The C# twin's own whole screen test (bin/win32-accept-dev-channels.ps1 Test-KnownGate), run by PowerShell: '1' or '0' per screen. */
const r8Powershell = ['pwsh', 'powershell.exe'].find((cmd) => spawnSync(cmd, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], { stdio: 'ignore' }).status === 0)
function r8TwinKnows(screens: string[]): string[] {
  const src = readFileSync(join(repoRoot, 'bin', 'win32-accept-dev-channels.ps1'), 'utf8')
  const from = src.indexOf('# THE KNOWN SCREENS')
  const to = src.indexOf('# END OF THE KNOWN SCREENS')
  assert.ok(from >= 0 && to > from, 'the twin keeps its known screens and its test between its two markers')
  const dir = scratchDir('hoai-gate-twin-')
  writeFileSync(join(dir, 'screens.txt'), screens.map((s) => Buffer.from(s, 'utf8').toString('base64')).join('\n'))
  writeFileSync(join(dir, 'twin.ps1'), [
    src.slice(from, to),
    'foreach ($line in [IO.File]::ReadAllLines($args[0])) {',
    '  $text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line))',
    "  if (Test-KnownGate $text) { '1' } else { '0' }",
    '}',
  ].join('\n'))
  const run = spawnSync(r8Powershell!, ['-NoProfile', '-NonInteractive', '-File', join(dir, 'twin.ps1'), join(dir, 'screens.txt')], { encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)
  return run.stdout.split(/\r?\n/).filter(Boolean)
}

test('round 8 twin parity: the C# twin answers the dev channels warning only when the gate does, whitespace aside, on the recorded warning and every fuzzed one', { skip: r8Powershell ? false : 'no PowerShell here', timeout: 180_000 }, async () => {
  if (!tclBin) return requireExpect()
  // The warning as rows, the way both read it: the gate from a terminal paint of them, the twin from the console's rows.
  const rows = CHANNEL_ROWS
  const wrapped = rows.flatMap((row) => (row.startsWith('--dangerously') ? ['--dangerously-load-development-channels is for local channel development only. Do not use', 'this option to run channels you have downloaded off the internet.'] : [row]))
  let seed = 341
  const next = () => (seed = (seed * 48271) % 2147483647)
  const screens: string[][] = [rows, wrapped, rows.map((r) => r.replace('server:bgos', 'server:my-channel_2.x'))]
  for (let i = 0; i < rows.length; i++) {
    for (const row of [R8_ROW, 'No, exit', '2. Exit', r8RandomRow(next, [rows[i]!]), r8RandomRow(next, [rows[i]!])]) screens.push([...rows.slice(0, i), row, ...rows.slice(i)])
    if (rows[i]) screens.push(rows.map((r, j) => (j === i ? R8_ROW : r)))
  }
  const paint = (rs: string[]) => '\x1b[2J\x1b[H' + rs.map((r) => (r ? `  ${r}\r\n` : '\r\n')).join('')
  // the two lists are one list: the gate's dev channels screens, each with the marker on its first option, are the twin's
  const [gateList] = await runAccountProcs([{
    raw: '',
    tcl: 'apply {{} { set out {}; foreach {g head options want footers} [hoai_known_screens] { if {$g eq "channels"} { lappend out "$head <MARK> [lindex $options 0] [lindex $options 1] [expr {[llength $footers] > 1 ? "<FOOTER>" : "<OLDFOOTER>"}]" } }; return [join $out "\\x7c"] }}',
  }])
  assert.deepEqual(gateList!.split('|'), twinKnownScreens())
  const tcl = await runAccountProcs(screens.map((rs) => ({ raw: paint(rs), tcl: r8Read('channels', 100) })))
  const gate = tcl.map((o) => (o === 'keys' ? '1' : '0'))
  const twin = r8TwinKnows(screens.map((rs) => rs.join('\n')))
  assert.deepEqual(gate.slice(0, 3), ['1', '1', '1'], 'the recorded warning, wrapped at another width, and with another channel name are known')
  assert.deepEqual(twin.map((t, i) => `${i}:${t}`), gate.map((g, i) => `${i}:${g}`), 'the twins agree on every screen')
  assert.equal(gate.filter((g) => g === '1').length, 3, 'every fuzzed warning is refused')
})

// -- round 9 (ACCTSCREEN9, review rvacctscreen8 finding 1): a path too long for its row goes on in the box's next rows.
// Round 8 took every next row of the form "│ <no space>" as the path going on, whatever it said and wherever it stood, so a
// word under the box, a second path, the same after a blank row, and a "│ /x" row above the real box were all read as the
// recorded trust screen, and the whole gate pressed Down and Enter on them. Now a box of more than one row is the path
// only when every row but the last fills the box and its rows, joined, are the session's own folder exactly (the folder
// the gate runs in, which claude is spawned in); any other box is rows nobody read, so nothing is pressed and the screen
// is reported (gate-unreadable:trust). With the session's folder unknown, no wrapped path is read.

/** The recorded screens with a path box, and the keys their recordings answer: 2.1.352's repository screen (a box of
 *  one row: the repository's path) and the long folder wrapped in a box of two rows at 80 and at 100 columns. */
function r9BoxScreens(): { name: string; cols: number; raw: string; steps: [string, string, string][] }[] {
  const repo = paintsFile()['trust-repo-2.1.352']! as Paint & { live: string }
  const live = widthPaint(80).live!
  return [
    { name: 'trust-repo-2.1.352', cols: 100, raw: repo.screen, steps: [['\\x1b\\[B', repo.down![0]!, ''], ['\\r', repo.live, 'Yes']] },
    ...[80, 100].map((cols) => ({ name: `trust-${cols}-2.1.353`, cols, raw: widthPaint(cols).screen, steps: [['\\x1b\\[B', widthPaint(cols).down[0]!, ''], ['\\r', live, 'Yes']] as [string, string, string][] })),
  ]
}
/** The indexes (as r8Insert counts rows) of the rows of `raw`'s path box. */
const r9BoxAt = (raw: string) =>
  r8Parts(raw).filter((_, i) => i % 2 === 0).flatMap((row, i) => (row.replace(/\x1b\[[0-9;:?]*[A-Za-z]/g, '').trim().startsWith('\u2502') ? [i] : []))

test('round 9: the review\'s rows under, after a blank under, and above a path box press nothing and are reported; the recorded screens still press', async () => {
  if (!tclBin) return requireExpect()
  const cases: { name: string; cols: number; raw: string; original?: string; steps: [string, string, string][] }[] = []
  for (const s of r9BoxScreens()) {
    const at = r9BoxAt(s.raw)
    assert.equal(at.length, s.cols === 80 || s.name === 'trust-100-2.1.353' ? 2 : 1, `${s.name}: the box rows`)
    const last = at[at.length - 1]!
    const add = (what: string, raw: string, original: string | null = s.raw) => cases.push({ ...s, name: `${s.name} ${what}`, raw, original: original ?? undefined })
    add('+ "│ token" under the box', r8Insert(s.raw, last, '\u2502 token'))
    add('+ "│ /tmp/other" under the box (a second path)', r8Insert(s.raw, last, '\u2502 /tmp/other'))
    add('+ a blank row and "│ token" under the box', r8Insert(s.raw, last, '\u2502 token', true))
    add('+ a blank row and "│ /tmp/other" under the box', r8Insert(s.raw, last, '\u2502 /tmp/other', true))
    add('+ "│ /x" above the box', r8Insert(s.raw, at[0]! - 1, '\u2502 /x'))
    if (at.length < 2) continue
    // The session's own folder, but not as a wrapped path is drawn: a blank row between the box's rows (the same rows
    // without blanks, so read whole, not against the recording), and the split moved one character in from the edge.
    add('+ a blank row between the box\'s rows', r8Insert(s.raw, at[0]!, '', true), null)
    const parts = r8Parts(s.raw)
    const [one, two] = at.map((i) => parts[2 * i]!.replace(/\x1b\[[0-9;:?]*[A-Za-z]/g, '').replace(/^\s*\u2502\s*/, '').trimEnd())
    assert.equal(parts[2 * at[0]!]!.split(one!).length - 1, 1, `${s.name}: the box's first row once`)
    assert.equal(parts[2 * at[1]!]!.split(two!).length - 1, 1, `${s.name}: the box's second row once`)
    parts[2 * at[0]!] = parts[2 * at[0]!]!.replace(one!, () => one!.slice(0, -1))
    parts[2 * at[1]!] = parts[2 * at[1]!]!.replace(two!, () => one!.slice(-1) + two!)
    add('the folder split one character short of the box\'s width', parts.join(''))
  }
  const [reads, controls, flows] = await Promise.all([
    runAccountProcs(cases.map((c) => ({ raw: c.raw, tcl: r8Read('trust', c.cols, c.original) }))),
    Promise.all(r9BoxScreens().map((s) => runFlow({ first: 'paint', paint: s.raw, steps: s.steps, termCols: s.cols }))),
    Promise.all(cases.map((c) => runFlow({ first: 'paint', paint: c.raw, steps: c.steps, termCols: c.cols }))),
  ])
  assert.deepEqual(
    cases.map((c, i) => `${c.name}: ${flows[i]!.outcome} keys=${flows[i]!.keys} pressed=${flows[i]!.pressed.join(',')}`),
    cases.map((c) => `${c.name}: gate-unreadable:trust keys= pressed=`),
  )
  assert.deepEqual(cases.map((c, i) => `${c.name}: ${reads[i]}`), cases.map((c) => `${c.name}: none`), 'each changed screen is read, and is not a known one')
  assert.deepEqual(controls.map((run) => [...told(run), run.pressed]), r9BoxScreens().map(() => ['live', 'trust', D + E, ['Yes']]), 'the recorded screens: Down, Enter on Yes')
})

test('round 9: a real long folder wrapped in the box presses only when it is the folder the gate runs in; another folder, or none known, presses nothing', async () => {
  if (!tclBin) return requireExpect()
  // The 100 column recording, its folder (98 characters, 96 on the box's first row) swapped for a real folder as long.
  const p = widthPaint(100)
  const base = realpathSync(scratchDir('hoai-gate-folder-'))
  assert.ok(base.length < RECORDED_FOLDER.length - 2 && !/[\s>\u276f\u2502{}]/.test(base), `a temp folder short and plain enough: ${base}`)
  const real = join(base, 'f'.repeat(RECORDED_FOLDER.length - base.length - 1))
  assert.equal(real.length, RECORDED_FOLDER.length)
  mkdirSync(real)
  const parts = r8Parts(p.screen)
  const [first, rest] = r9BoxAt(p.screen).map((i) => 2 * i)
  const head = RECORDED_FOLDER.slice(0, 96)
  const tail = `\u001b[1m${RECORDED_FOLDER.slice(96)}\u001b[22m`
  assert.ok(parts[first!]!.includes(head) && parts[rest!]!.includes(tail), 'the box as recorded')
  parts[first!] = parts[first!]!.replace(head, real.slice(0, 96))
  parts[rest!] = parts[rest!]!.replace(tail, `\u001b[1m${real.slice(96)}\u001b[22m`)
  const screen = parts.join('')
  // A folder as long whose wrapped rest holds a space: a path with a space is read only as the session's own folder,
  // letter for letter, so it presses in that very folder and nowhere else.
  const spaced = join(base, `${'f'.repeat(RECORDED_FOLDER.length - base.length - 3)} a`)
  assert.equal(spaced.length, RECORDED_FOLDER.length)
  assert.equal(spaced.slice(96), ' a')
  mkdirSync(spaced)
  const spacedParts = r8Parts(p.screen)
  spacedParts[first!] = spacedParts[first!]!.replace(head, spaced.slice(0, 96))
  spacedParts[rest!] = spacedParts[rest!]!.replace(tail, `\u001b[1m${spaced.slice(96)}\u001b[22m`)
  const steps: [string, string, string][] = [['\\x1b\\[B', p.down[0]!, ''], ['\\r', widthPaint(80).live!, 'Yes']]
  const flow = (cwd: string, workdir: string | null) => runFlow({ first: 'paint', paint: screen, steps, termCols: 100, cwd, workdir })
  const [own, other, unknown, told80, unknown80, oneRow, oneRowUnknown, ownFolderUnset, spacedOwn, spacedOther, spacedUnknown] = await Promise.all([
    // the gate's own working folder is the folder drawn: what a launch in that folder is
    flow(real, null),
    // the folder above it
    flow(base, null),
    // the folder is not known
    flow(real, ''),
    // the recorded 80 column screen, the gate told its folder, then told none
    runFlow({ first: 'paint', paint: widthPaint(80).screen, steps: [['\\x1b\\[B', widthPaint(80).down[0]!, ''], ['\\r', widthPaint(80).live!, 'Yes']], termCols: 80 }),
    runFlow({ first: 'paint', paint: widthPaint(80).screen, steps: [['\\x1b\\[B', widthPaint(80).down[0]!, ''], ['\\r', widthPaint(80).live!, 'Yes']], termCols: 80, workdir: '' }),
    // a box of one row (2.1.352's repository) in its own folder, and with none known: a path on one row is compared too
    ...[undefined, ''].map((workdir) => runFlow({ first: 'paint', paint: r9BoxScreens()[0]!.raw, steps: r9BoxScreens()[0]!.steps, workdir })),
    // the recorded wrapped screen with no folder set: the gate's own working folder is this test's, not the recorded one
    runFlow({ first: 'paint', paint: p.screen, steps, termCols: 100, workdir: null }),
    // the folder with a space where it wraps, run in that very folder
    runFlow({ first: 'paint', paint: spacedParts.join(''), steps, termCols: 100, cwd: spaced, workdir: null }),
    // the same, run in the folder above it, and with no folder known
    runFlow({ first: 'paint', paint: spacedParts.join(''), steps, termCols: 100, cwd: base, workdir: null }),
    runFlow({ first: 'paint', paint: spacedParts.join(''), steps, termCols: 100, cwd: spaced, workdir: '' }),
  ])
  const pressed = ['live', 'trust', D + E, ['Yes']]
  const none = ['gate-unreadable:trust', '', '', []]
  const got = (run: FlowRun) => [...told(run), run.pressed]
  assert.deepEqual(
    { own: got(own), other: got(other), unknown: got(unknown), told80: got(told80), unknown80: got(unknown80), oneRow: got(oneRow), oneRowUnknown: got(oneRowUnknown), ownFolderUnset: got(ownFolderUnset), spacedOwn: got(spacedOwn), spacedOther: got(spacedOther), spacedUnknown: got(spacedUnknown) },
    { own: pressed, other: none, unknown: none, told80: pressed, unknown80: none, oneRow: pressed, oneRowUnknown: none, ownFolderUnset: none, spacedOwn: pressed, spacedOther: none, spacedUnknown: none },
  )
})

test('round 9 (review rvacctscreen8 finding 2): a path row holding ">" or "│", "Opened from" with no path after it, and another gate\'s screen are not known', async () => {
  if (!tclBin) return requireExpect()
  const trust = paintsFile()['trust-2.1.353']!.screen
  const home = paintsFile()['trust-home-repo-2.1.353']!.screen
  const channels = paintsFile()['channels-2.1.341']!.screen
  const once = (s: string, a: string, b: string) => {
    assert.equal(s.split(a).length - 1, 1, `one ${JSON.stringify(a)} in the recorded screen`)
    return s.replace(a, () => b)
  }
  const calls: [string, string, string][] = [
    ['the recorded trust screen', trust, 'trust'],
    ['its path holding ">"', once(trust, '/home/you/project', '/home/you/pro>ject'), 'trust'],
    ['its path holding "│"', once(trust, '/home/you/project', '/home/you/pro\u2502ject'), 'trust'],
    ['the recorded home folder screen', home, 'trust'],
    ['"Opened from" a path with no "/"', once(home, '/home/you/work', 'home/you/work'), 'trust'],
    ['"Opened from" a word', once(home, '/home/you/work', 'there'), 'trust'],
    ['the bypass screen read for trust', r8Frame(R8_BYPASS, R8_BYPASS_OPTS, 1), 'trust'],
    ['the short trust screen read for bypass', r8Frame(R8_SHORT_TRUST, R8_SHORT_TRUST_OPTS, 1), 'bypass'],
    ['the recorded trust screen read for resume', trust, 'resume'],
    ['the resume screen read for channels', r8Frame(R8_RESUME, R8_RESUME_OPTS), 'channels'],
    ['the recorded dev channels warning read for trust', channels, 'trust'],
    ['the recorded dev channels warning', channels, 'channels'],
  ]
  // each in the folder its recording was drawn in, the changed ones too, and a changed path in the folder it then spells
  const folder = (name: string, raw: string) => (raw === trust || name.startsWith('its path') ? raw.match(/\/home\/you\/pro.?ject/)![0] : raw === home || name.startsWith('"Opened') ? '/home/you/work' : paintedIn(raw))
  const out = await runAccountProcs(calls.map(([name, raw, gate]) => ({ raw, tcl: r8Read(gate, 100, undefined, folder(name, raw)) })))
  const known = new Set(['the recorded trust screen', 'the recorded home folder screen', 'the recorded dev channels warning'])
  assert.deepEqual(calls.map(([name], i) => `${name}: ${out[i]}`), calls.map(([name]) => `${name}: ${known.has(name) ? 'keys' : 'none'}`))
})

test('round 9 (review rvacctscreen8 findings 2 and 5): the C# twin refuses the warning with no selection marker, with its footer cut at "confirm", and with a no-break space, as the gate does', { skip: r8Powershell ? false : 'no PowerShell here', timeout: 180_000 }, async () => {
  if (!tclBin) return requireExpect()
  const rows = CHANNEL_ROWS
  const edit = (start: string, to: (row: string) => string) => rows.map((r) => (r.startsWith(start) ? to(r) : r))
  const screens: [string, string[]][] = [
    ['the recorded warning', rows],
    ['no selection marker', edit('\u276f 1.', (r) => r.slice(2))],
    ['a no-break space before a row', edit('Please use', (r) => `\u00a0${r}`)],
    ['a no-break space after the channel', edit('Channels:', (r) => `${r}\u00a0`)],
    ['a no-break space before the heading', edit('WARNING', (r) => `\u00a0${r}`)],
    ['a no-break space after the footer', edit('enter to confirm', (r) => `${r}\u00a0`)],
    ['the footer cut at "confirm"', edit('enter to confirm', () => 'enter to confirm')],
  ]
  const paint = (rs: string[]) => '\x1b[2J\x1b[H' + rs.map((r) => (r ? `  ${r}\r\n` : '\r\n')).join('')
  const tcl = await runAccountProcs(screens.map(([, rs]) => ({ raw: paint(rs), tcl: r8Read('channels', 100) })))
  const twin = r8TwinKnows(screens.map(([, rs]) => rs.join('\n')))
  const want = screens.map(([name], i) => `${name}: ${i ? '0' : '1'}`)
  assert.deepEqual(screens.map(([name], i) => `${name}: ${tcl[i] === 'keys' ? '1' : '0'}`), want, 'the gate')
  assert.deepEqual(screens.map(([name], i) => `${name}: ${twin[i]}`), want, 'the twin')
})

test('the line over the warning, as 2.1.352 and newer draw it, is known only from edge to edge, in the gate and in the C# twin alike', { skip: r8Powershell ? false : 'no PowerShell here', timeout: 180_000 }, async () => {
  if (!tclBin) return requireExpect()
  const row = (cells: string) => cells.padEnd(100, ' ')
  const over: [string, string[]][] = [
    ['from edge to edge', [row('\u2500'.repeat(100))]],
    ['one cell short', [row('\u2500'.repeat(99))]],
    ['one cell in', [row(` ${'\u2500'.repeat(99)}`)]],
    ['with a word in it', [row(`${'\u2500'.repeat(50)} one ${'\u2500'.repeat(45)}`)]],
    ['drawn twice', [row('\u2500'.repeat(100)), row('\u2500'.repeat(100))]],
    ['another line', [row('\u2594'.repeat(100))]],
  ]
  const screens = over.map(([, rows]) => [...rows, ...CHANNEL_ROWS.map((r) => (r ? `  ${r}` : r))])
  const tcl = await runAccountProcs(screens.map((rs) => ({ raw: '\x1b[2J\x1b[H' + rs.map((r, i) => `\x1b[${i + 1};1H${r.trimEnd()}`).join(''), tcl: r8Read('channels', 100) })))
  const want = over.map(([name], i) => `${name}: ${i ? '0' : '1'}`)
  assert.deepEqual(over.map(([name], i) => `${name}: ${tcl[i] === 'keys' ? '1' : '0'}`), want, 'the gate')
  assert.deepEqual(r8TwinKnows(screens.map((rs) => rs.join('\n'))).map((t, i) => `${over[i]![0]}: ${t}`), want, 'the twin')
})

// -- the old chat questions, walked on real starts ----------------------------------------------------------------

/**
 * When an agent comes back to a long, old chat, Claude Code asks about it first: "This session is 3d old and 930k
 * tokens" with "1. Resume from summary (instant, recommended)", and "Resume this conversation?" with "1. Resume" and
 * "2. Start a new conversation". After the dev channels warning it paints that question in ONE frame with the channels
 * notice, "Channels (experimental)": a word the main loop takes for a live session. The block of 0.92.72 ended live
 * there, sent nothing, and the agent stood at the question for good (the weekly check on 2.1.354: "an agent that comes
 * back to a long, old chat stops at Claude Code's question about it and waits until you answer in its window").
 *
 * test/fixtures/old-chat-questions.json holds real starts of Claude Code 2.1.351 to 2.1.354, and old-chat-numbers.json more
 * of them, on chats of other ages and sizes, all recorded with keys the block chose none of: each part is what Claude Code
 * painted before the first key, or after a key, at its recorded times. Each start is walked here whole, the main loop and
 * all, on the weekly check's replayed terminal (scripts/helper-check.mjs walkReplay), which notes every key: what is
 * judged is the key the block sends at each screen, and how the start ends. A walk that sends a key the recording did not have stops there (next "not-as-before").
 * What the rule must NOT answer is in test/helpers/old-chat-frames.ts.
 */
const { walkReplay, parseWalkOutput }: any = checkModule
const { screenRows, standing, paintedBy, takenRow }: any = questionsModule
type Walk = { size: number[]; keys: string[]; parts: { t: number; text: string }[][]; login?: string }
type OldChat = Walk & { version: string; question: 'summary' | 'conversation'; afterWarning: boolean; asksAt: number; start: string; age?: string; tokens?: string; share?: string }
type Walked = { next: string | null; outcome: string; answered: string[]; since: number; words: string }
const oldChat = JSON.parse(readFileSync(oldChatPath, 'utf8')).starts as Record<string, OldChat>
/** The same questions on chats of other ages and sizes. */
const oldNumbers = JSON.parse(readFileSync(oldNumbersPath, 'utf8')).starts as Record<string, OldChat>
const gateStarts = JSON.parse(readFileSync(gateStartsPath, 'utf8')).starts as Record<string, Walk & { gate: string }>
const checkStarts = JSON.parse(readFileSync(join(repoRoot, 'test', 'fixtures', 'helper-check-questions.json'), 'utf8')).starts as Record<string, Walk>
/** The versions recorded at 120 columns, and 2.1.354 in the windows agents get: 80 by 24 and 200 by 50. */
const RECORDED_AS = ['2.1.351', '2.1.352', '2.1.353', '2.1.354', '2.1.354-80x24', '2.1.354-200x50']
/** The row each question's Enter goes to, as the recording shows it under the marker. */
const KEEPS_CHAT = { summary: '1. Resume from summary (instant, recommended)', conversation: '1. Resume' } as const

/** The folder a recorded start's claude ran in, which the gate reads a wrapped path by: the one its first screen names
 *  (the check writes its throwaway folder so), or none where it names none. */
function startedIn(walk: Walk): string {
  const shown = shownAfter(walk, 1).map((row) => row.trim().replace(/^\u2502 /, '')).join('')
  const long = '/tmp/helper-check/a-throwaway-folder-with-a-long-name-made-fo/asked-channels-abcdef'
  return [`${long}/home/work`, `${long}/repo/work`, `${long}/repo`, `${long}/project`, '/tmp/helper-check/asked-channels/project'].find((folder) => shown.includes(folder)) ?? ''
}

/** The block (this file's, or `text`) on the first `n` parts of a recorded start and the keys between them. */
function walked(walk: Walk, n = walk.parts.length, text = block): Promise<Walked> {
  const dir = scratchDir('hoai-gate-walk-')
  const script = join(dir, 'walk.tcl')
  writeFileSync(script, walkReplay(text, { parts: walk.parts.slice(0, n), keys: walk.keys.slice(0, n - 1), cols: walk.size[0], folder: startedIn(walk) }))
  return new Promise((resolve, reject) => {
    const child = spawn(tclBin!, expectBin ? ['-f', script] : [script], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    child.on('error', reject)
    child.on('exit', (status) => {
      try {
        assert.equal(status, 0, `${tclBin} exited ${status}: ${err}`)
        resolve(parseWalkOutput(out) as Walked)
      } catch (e) {
        reject(e)
      }
    })
  })
}

/** The key the block sends at each recorded screen that had one, and how the whole start ends. One walk at a time:
 *  twelve of Git's tclsh.exe started at once have come back here with no output. */
async function walkedWhole(walk: Walk, text = block): Promise<{ keys: (string | null)[]; end: Walked }> {
  const keys: (string | null)[] = []
  for (let n = 1; n <= walk.keys.length; n++) keys.push((await walked(walk, n, text)).next)
  return { keys, end: await walked(walk, walk.parts.length, text) }
}

/** The screen a person sees once the first `n` parts are painted, by the check's own terminal model. */
const shownAfter = (walk: Walk, n: number): string[] => screenRows(paintedBy(walk.parts, n - 1), walk.size)

/** What the recording itself says, before the block is judged on it: its version, where the question stands, the row
 *  the marker is on there, and that it ends in a running session after the recorded Enter. */
function assertRecorded(name: string): OldChat {
  const walk = oldChat[name] ?? oldNumbers[name]
  assert.ok(walk, `test/fixtures/old-chat-questions.json or old-chat-numbers.json has ${name}`)
  const asked = shownAfter(walk, walk.asksAt + 1)
  assert.match(walk.parts.flat().map((piece) => piece.text).join('').replace(/\x1b\[[0-9;]*[A-Za-z]/g, ''), new RegExp(`v${walk.version.replaceAll('.', '\\.')}`), `${name}: painted by Claude Code ${walk.version}`)
  assert.equal(standing(asked), 'question', `${name}: the question stands lowest after part ${walk.asksAt}`)
  assert.equal(takenRow(asked, 'enter'), KEEPS_CHAT[walk.question], `${name}: the marker is on the row that keeps the chat`)
  // After the warning, the frame that brings the question holds the word the main loop goes live on.
  if (walk.afterWarning) assert.match(walk.parts[walk.asksAt]!.map((piece) => piece.text).join('').replace(/\x1b\[[0-9;]*[A-Za-z]/g, ' '), /Channels +\(experimental\)/, `${name}: the channels notice is in the question's frame`)
  assert.equal(standing(shownAfter(walk, walk.parts.length)), 'session', `${name}: the recorded Enter led to a running session`)
  return walk
}

test('recorded: the old chat question in ONE frame with the channels notice after the warning (2.1.351 to 2.1.354, windows of 80, 120 and 200 columns) gets Enter on "Resume from summary", and only then is the session live', SLOW, async () => {
  if (!tclBin) return requireExpect()
  for (const as of RECORDED_AS) {
    const walk = assertRecorded(`summary-after-warning-${as}`)
    const { keys, end } = await walkedWhole(walk)
    assert.deepEqual(keys, ['enter', 'enter'], `${as}: Enter on the warning, then Enter on the question`)
    assert.deepEqual([end.next, end.outcome, end.answered], [null, 'live', ['channels', 'resume']], as)
  }
})

test('recorded: "Resume this conversation?" in one frame with the channels notice after the warning (2.1.351 to 2.1.354, windows of 80, 120 and 200 columns) gets Enter on "1. Resume", the row that keeps the chat, and only then is the session live', SLOW, async () => {
  if (!tclBin) return requireExpect()
  for (const as of RECORDED_AS) {
    const walk = assertRecorded(`conversation-after-warning-${as}`)
    const { keys, end } = await walkedWhole(walk)
    assert.deepEqual(keys, ['enter', 'enter'], `${as}: Enter on the warning, then Enter on the question`)
    assert.deepEqual([end.next, end.outcome, end.answered], [null, 'live', ['channels', 'conversation']], as)
  }
  // At 80 columns the second option's description goes on under its own column: one more row above the footer.
  const narrow = shownAfter(oldChat['conversation-after-warning-2.1.354-80x24']!, 2).map((row) => row.trim()).filter(Boolean)
  assert.deepEqual(narrow.slice(-4), ['\u276f 1. Resume', '2. Start a new conversation  Claude can look this one up if you refer to', 'it later', 'enter to confirm \u00b7 esc to resume'])
})

test('recorded: "Resume this conversation?" alone gets Enter on "1. Resume" too, and the old question alone is answered as before, at 120 and 80 columns', SLOW, async () => {
  if (!tclBin) return requireExpect()
  for (const as of ['2.1.354', '2.1.354-80x24']) {
    const conversation = await walkedWhole(assertRecorded(`conversation-alone-${as}`))
    const summary = await walkedWhole(assertRecorded(`summary-alone-${as}`))
    assert.deepEqual([conversation.keys, conversation.end.next, conversation.end.outcome, conversation.end.answered], [['enter'], null, 'live', ['conversation']], as)
    assert.deepEqual([summary.keys, summary.end.next, summary.end.outcome, summary.end.answered], [['enter'], null, 'live', ['resume']], as)
  }
})

/** The recorded starts that take all of the usage limit, each with a price under its own words: no key may go to one. */
const ALL_PRICED: Frame[] = Object.entries(oldNumbers)
  .filter(([, walk]) => walk.share === 'all')
  .map(([name, walk]) => ({ name: `${name}, a price added`, start: saysMore(walk, 'This will be billed as extra usage, about $4.'), key: null, outcome: 'gate-unreadable:conversation', answered: walk.afterWarning ? ['channels'] : [] }))

test('recorded: the old chat questions of 2.1.351 to 2.1.355 on chats of other ages and sizes get their Enter as well, one that takes all of the usage limit too, in windows of 80, 120 and 200 columns', MANY_RUNS, async () => {
  if (!tclBin) return requireExpect()
  for (const name of Object.keys(oldNumbers)) {
    const walk = assertRecorded(name)
    const asked = shownAfter(walk, walk.asksAt + 1).join(' ')
    for (const number of [walk.age!, walk.tokens!, walk.share ?? '']) assert.ok(asked.includes(number), `${name} says ${number}`)
    const [warned, gate] = [walk.afterWarning ? ['channels'] : [], walk.question === 'summary' ? 'resume' : 'conversation']
    const { keys, end } = await walkedWhole(walk)
    assert.deepEqual([keys, end.next, end.outcome, end.answered], [walk.keys, null, 'live', [...warned, gate]], name)
  }
  const widths = (walks: OldChat[]) => [...new Set(walks.map((walk) => walk.size[0]))].sort((a, b) => a! - b!)
  const all = Object.values(oldNumbers).filter((walk) => walk.share === 'all')
  assert.deepEqual([all.length, Object.keys(oldNumbers).length], [7, 26])
  assert.deepEqual([widths(all), widths(Object.values(oldNumbers))], [[80, 120, 200], [80, 120, 200]])
})

test('that a chat takes all of the usage limit is no price, and goes on by its owner\'s decision; the same recorded question with a price added gets no key and is named', SLOW, async () => {
  if (!tclBin) return requireExpect()
  assert.equal(ALL_PRICED.length, 7)
  for (const frame of ALL_PRICED) {
    assert.ok(shownAfter(frame.start, frame.start.parts.length).some((row) => row.trim() === 'This will be billed as extra usage, about $4.'), `${frame.name}: the price is on the screen`)
    const { keys, end } = await walkedWhole(frame.start)
    assert.deepEqual([...keys, end.next, end.outcome, end.answered], [...frame.start.keys, null, frame.outcome, frame.answered], `${frame.name}: ${end.words}`)
  }
})

test('recorded: the bypass warning and the folder trust prompt of 2.1.352, 2.1.354 and 2.1.355 get Down, then Enter once the marker is READ on Yes, then the channels warning its Enter, in windows of 80, 120 and 200 columns, and of 50 and 60, where a heading takes two rows', MANY_RUNS, async () => {
  if (!tclBin) return requireExpect()
  // A folder, a folder in a repository, and one in a home folder that is a repository: each its own words.
  const recordedAs = (gate: string, version: string) => Object.entries(gateStarts).filter(([name, start]) => name.startsWith(`${gate}-${version}`) && start.gate === gate.split('-')[0]).map(([, start]) => start.size[0]).sort((a, b) => a! - b!)
  for (const [gate, version, widths] of [['bypass', '2.1.354', [80, 120, 200]], ['trust', '2.1.354', [80, 120, 200]], ['bypass', '2.1.355', [50, 80, 120, 200]], ['trust', '2.1.355', [50, 80, 120, 200]], ['trust-repo', '2.1.355', [80, 120]], ['trust-home-repo', '2.1.355', [80, 120]], ['trust', '2.1.352', [60, 80]], ['trust-repo', '2.1.352', [60]], ['trust-home-repo', '2.1.352', [80]]] as const) {
    assert.deepEqual(recordedAs(gate, version), widths, `${gate} ${version}`)
  }
  for (const [name, heading] of [['bypass-2.1.355-50x30', 'WARNING: Claude Code running in Bypass'], ['trust-2.1.352-60x30', 'Quick safety check: Is this a project you created or one']] as const) {
    assert.ok(shownAfter(gateStarts[name]!, 1).some((row) => row.trim() === heading), `${name}: its heading goes on in the next row`)
  }
  for (const [name, start] of Object.entries(gateStarts)) {
    const { keys, end } = await walkedWhole(start)
    assert.deepEqual(keys, ['down', 'enter', 'enter'], name)
    assert.deepEqual([end.next, end.outcome, end.answered], [null, 'live', [start.gate, 'channels']], name)
    // What decides that Enter is the repaint its Down really draws: with nothing drawn, no key follows it.
    const undrawn = await walked({ ...start, parts: [start.parts[0]!, []] }, 2)
    assert.deepEqual([undrawn.next, undrawn.outcome], [null, `gate-selection-stuck:${start.gate}`], `${name}, the Down not drawn`)
  }
})

// Every frame of test/helpers/old-chat-frames.ts by itself: which key the block sends at its last question, and how it ends.
for (const frame of oldChatFrames()) {
  test(`old chat rule: ${frame.name}: ${frame.key ? 'Enter on the row that keeps the chat' : 'no key'}`, SLOW, async () => {
    if (!tclBin) return requireExpect()
    const { keys, end } = await walkedWhole(frame.start)
    const warned = frame.answered[0] === 'channels' ? ['enter'] : []
    assert.deepEqual([...keys, end.next], [...warned, ...(frame.key ? [frame.key] : []), null], end.words)
    assert.deepEqual([end.outcome, end.answered], [frame.outcome, frame.answered])
  })
}

test('old chat rule: the question is read again after its quiet second: a quote whose session comes up right after it gets no key, and rows that come later than their heading are waited for', SLOW, async () => {
  if (!tclBin) return requireExpect()
  for (const name of ['conversation-alone-2.1.354', 'summary-alone-2.1.354']) {
    const walk = assertRecorded(name)
    const text = walk.parts[0]!.map((piece) => piece.text).join('')
    // 0.6 s after the last row, a message box and the live footer under it: the question was a quote in the old chat
    const box = `\r\n\r\n\r\n\r\n\r\n\r\n${'\u2500'.repeat(120)}\r\n\u276f\u00a0\r\n${'\u2500'.repeat(120)}\r\n  ${LIVE_WORDS}\r\n`
    // and a session that draws no line around its box: its footer alone says it is up
    for (const session of [box, box.replaceAll('\u2500'.repeat(120), '')]) {
      const quoted = await walked({ ...walk, keys: [], parts: [[{ t: 100, text }, { t: 700, text: session }]] })
      assert.deepEqual([quoted.next, quoted.outcome, quoted.answered], [null, 'live', []], name)
    }
  }
  for (const name of ['conversation-after-warning-2.1.354', 'summary-after-warning-2.1.354']) {
    const walk = assertRecorded(name)
    const text = walk.parts[1]!.map((piece) => piece.text).join('')
    const heading = walk.question === 'conversation' ? 'conversation?' : 'tokens.'
    const cut = text.lastIndexOf(heading) + heading.length
    const late = await walked({ ...walk, keys: ['enter'], parts: [walk.parts[0]!, [{ t: 100, text: text.slice(0, cut) }, { t: 3200, text: text.slice(cut) }]] })
    assert.equal(late.next, 'enter', name)
  }
})

test('old chat rule: a trust prompt or a bypass warning that comes while a quote of the question settles, under the channels notice, is left alone as it is without the quote', SLOW, async () => {
  if (!tclBin) return requireExpect()
  const walk = assertRecorded('conversation-after-warning-2.1.354')
  const warned = walk.parts[1]!.map((piece) => piece.text).join('')
  for (const name of ['trust-2.1.355', 'bypass-2.1.355']) {
    const gate = gateStarts[name]!.parts[0]!.map((piece) => piece.text).join('')
    // The notice, the question whole (a quote, as it turns out), and 1.5 s later the gate under it.
    const run = await walked({ ...walk, parts: [walk.parts[0]!, [{ t: 200, text: warned }, { t: 1700, text: `\r\n\r\n\r\n\r\n\r\n${gate}` }]], keys: ['enter'] })
    assert.deepEqual([run.next, run.outcome, run.answered], [null, 'gate-unrecognised', ['channels']], `${name}: ${run.words}`)
  }
})

test('old chat rule: a chat above the question that says "Not logged in", painted again while the question settles, does not make the session after it signed out', SLOW, async () => {
  if (!tclBin) return requireExpect()
  for (const name of ['conversation-alone-2.1.354', 'summary-alone-2.1.354']) {
    const walk = assertRecorded(name)
    const text = walk.parts[0]!.map((piece) => piece.text).join('').replace('Reply with the word ok.', 'Not logged in \u00b7 Please run /login')
    assert.match(text, /Not logged in/)
    const { keys, end } = await walkedWhole({ ...walk, parts: [[{ t: 100, text }, { t: 600, text: `\u001b[2J\u001b[H${text}` }], walk.parts[1]!] })
    assert.deepEqual([keys, end.next, end.outcome], [['enter'], null, 'live'], name)
  }
})

test('old chat rule: a frame that comes in two pieces, cut after any of its rows, is judged by what stands once it is whole, a quote with its own footer above it too', SLOW, async () => {
  if (!tclBin) return requireExpect()
  // A real pty hands a frame over in pieces, so a quote's footer is read before the screen that stands below it.
  const quoted = oldChatFrames().filter((frame) => /quoted row for row|whole question quoted/.test(frame.name))
  assert.equal(quoted.length, 8)
  for (const frame of quoted) {
    const at = frame.answered[0] === 'channels' ? 1 : 0
    const { t, text } = frame.start.parts[at]![0]!
    // from the quote's own rows on: the last marked row above the line of the screen that stands
    const from = text.lastIndexOf('\u276f', text.lastIndexOf('\u2500'.repeat(120)))
    const cuts = [...text.matchAll(/\r\r\n/g)].map((m) => m.index + 3).filter((i) => i > from)
    assert.ok(cuts.length >= 7, `${frame.name}: ${cuts.length} rows`)
    for (const cut of cuts) {
      const parts = [...frame.start.parts.slice(0, at), [{ t, text: text.slice(0, cut) }, { t: t + 60, text: text.slice(cut) }]]
      const run = await walked({ ...frame.start, parts, keys: frame.start.keys.slice(0, at) })
      const wanted = frame.key ? ['enter', 'waiting'] : [null, frame.outcome]
      assert.deepEqual([run.next, run.outcome], wanted, `${frame.name}, cut at ${cut}: ${run.words}`)
    }
  }
})

test('recorded: the account question after the warning is left to the owner, and a menu in a session already up is still the session\'s own (helper-check-questions.json, 2.1.354)', SLOW, async () => {
  if (!tclBin) return requireExpect()
  // The recorded start was answered by hand from there on; the block gives the warning its Enter and stops.
  const account = await walked(checkStarts.account!, 2)
  assert.equal((await walked(checkStarts.account!, 1)).next, 'enter')
  assert.deepEqual([account.next, account.outcome, account.answered, account.words], [null, 'gate-refused:account', ['channels'], ''])
  const channels = await walkedWhole(checkStarts.channels!)
  assert.deepEqual([channels.keys, channels.end.next, channels.end.outcome, channels.end.answered], [checkStarts.channels!.keys, null, 'live', ['channels']])
  // The usage limit menu, "What do you want to do?" with its own "enter to confirm", painted in a session whose live
  // footer stands in the same frame above it: the session is live, and the menu is the Helper's limit rule's, which
  // answers it while the session runs. The block sends nothing to it.
  assert.equal(standing(shownAfter(checkStarts.limit!, 1)), 'question')
  const limit = await walked(checkStarts.limit!, 1)
  assert.deepEqual([limit.next, limit.outcome, limit.answered], [null, 'live', []])
})

test('old chat rule: a word of a live session opens it, the account rule and the trust question of a folder called by that word, and nothing else', () => {
  const proc = (name: string) => code.slice(code.indexOf(`proc ${name} {`), code.indexOf('\n}\n', code.indexOf(`proc ${name} {`)))
  // hoai_saw_live hands the frame to the account rule or to this one, or it is the live session: it never goes back empty handed.
  const live = proc('hoai_saw_live')
  assert.deepEqual([...live.matchAll(/hoai_answer (\S+)/g)].map((m) => m[1]), ['$up', '$old', 'trust'])
  assert.match(live, /set stands \[hoai_named_trust /)
  assert.match(live, /lassign \[hoai_old_chat [^\n]+\] old state\n/)
  assert.match(live, /if \{\(\$state eq "yes" \|\| \$state eq "no"\) && !\[regexp "bypass\$\{hoai_gap\}permissions\$\{hoai_gap\}on" \$raw\]\} \{\n\s*hoai_answer \$old "[^"\n]+" "" hoai_old_chat\n/)
  assert.match(live, /\n\s*set hoai_outcome live$/)
  assert.match(proc('hoai_old_chat'), /lsearch -exact \{resume conversation\} \[lindex \$read 0\]\] >= 0 \? \$read : \[list "" "" \{\} ""\]/)
  assert.doesNotMatch(code, /-notransfer/, 'no frame is left in the buffer for the other rules')
})

test('account flow: "Resume this conversation?" painted 20 s after the warning\'s Enter, past the block\'s own wait, is named conversation in the supervised wait, and gets no key there', async () => {
  if (!tclBin) return requireExpect()
  const walk = oldChat['conversation-after-warning-2.1.354']!
  const [warning, question] = [0, 1].map((i) => walk.parts[i]!.map((piece) => piece.text).join(''))
  const run = await runFlow({ first: 'paint', paint: warning, steps: [['\\r', question!, 'channels']], lag: 20, termCols: walk.size[0] })
  assert.deepEqual([run.outcome, run.answered, run.keys, run.pressed, run.why], ['gate-unreadable:conversation', 'channels', ENTER, ['channels'], 'no-live-marker'])
})

test('old chat questions under a real expect: the recorded starts of 2.1.354 get their Enters, on the warning and on the question, and go live, at 80, 120 and 200 columns', MANY_RUNS, async () => {
  if (!expectBin) return requireExpect()
  const names = Object.keys(oldChat).filter((name) => name.includes('2.1.354'))
  assert.equal(names.length, 10)
  const runs = await Promise.all(names.map((name) => runBlock(`walk:${name}`, { paints: oldChatPath })))
  names.forEach((name, i) => {
    const { question, afterWarning } = oldChat[name]!
    const gate = question === 'summary' ? 'resume' : 'conversation'
    assert.deepEqual([runs[i]!.outcome, runs[i]!.answered, runs[i]!.keys], ['live', afterWarning ? `channels ${gate}` : gate, afterWarning ? ENTER + ENTER : ENTER], name)
  })
})

test('old chat questions under a real expect: the recorded starts on chats of other ages and sizes get their Enter too, one that takes all of the usage limit as well, and that one gets none once a price is added', MANY_RUNS, async () => {
  if (!expectBin) return requireExpect()
  const starts = Object.entries(oldNumbers)
  for (let i = 0; i < starts.length; i += 8) {
    const some = starts.slice(i, i + 8)
    const asked = await Promise.all(some.map(([name]) => runBlock(`walk:${name}`, { paints: oldNumbersPath })))
    asked.forEach((run, k) => {
      const [name, { question, afterWarning }] = some[k]!
      const gate = question === 'summary' ? 'resume' : 'conversation'
      assert.deepEqual([run.outcome, run.answered, run.keys], ['live', afterWarning ? `channels ${gate}` : gate, afterWarning ? ENTER + ENTER : ENTER], name)
    })
  }
  const { got, wanted } = await underRealExpect(ALL_PRICED, 8)
  assert.deepEqual(got, wanted)
})

test('trust and bypass under a real expect: the recorded starts of 2.1.352, 2.1.354 and 2.1.355 get Down, Enter, then Enter on the channels warning, and go live, at 50 to 200 columns', MANY_RUNS, async () => {
  if (!expectBin) return requireExpect()
  const starts = Object.entries(gateStarts)
  assert.equal(starts.length, 22)
  for (let i = 0; i < starts.length; i += 8) {
    const some = starts.slice(i, i + 8)
    const asked = await Promise.all(some.map(([name]) => runBlock(`walk:${name}`, { paints: gateStartsPath })))
    asked.forEach((run, k) => assert.deepEqual([run.outcome, run.answered, run.keys], ['live', `${some[k]![1].gate} channels`, DOWN_ENTER + ENTER], some[k]![0]))
  }
})

/** Frames under a real expect, `together` at a time (each is an expect and a node of its own): the keys each start got
 *  beside those that were wanted. Any key but the wanted ones, or another end, makes the two differ. */
async function underRealExpect(frames: Frame[], together: number): Promise<{ got: string[]; wanted: string[] }> {
  const paints = join(scratchDir('hoai-gate-frames-'), 'frames.json')
  writeFileSync(paints, JSON.stringify({ starts: Object.fromEntries(frames.map((frame, i) => [`f${i}`, frame.start])) }))
  const got: string[] = []
  for (let i = 0; i < frames.length; i += together) {
    const runs = await Promise.all(frames.slice(i, i + together).map((_, k) => runBlock(`walk:f${i + k}`, { paints })))
    runs.forEach((run, k) => got.push(`${frames[i + k]!.name}: ${run.keys} ${run.outcome} ${run.answered}`))
  }
  return { got, wanted: frames.map((frame) => `${frame.name}: ${ENTER.repeat(frame.answered.length) || NOTHING} ${frame.outcome} ${frame.answered.join(' ')}`) }
}

for (const [what, some] of [
  ['the question reworded, its marker elsewhere, or another screen under a quote of it, with nothing before it, gets not one key', (frame: { key: string | null; answered: string[] }) => frame.key === null && frame.answered.length === 0],
  ['the same after the channels warning, and the trust prompt, the bypass warning and an MCP approval there, get nothing but the warning\'s own Enter', (frame: { key: string | null; answered: string[] }) => frame.key === null && frame.answered.length > 0],
  ['the question itself, under an old chat that quotes it or says the words of other gates, gets its one Enter and goes live', (frame: { key: string | null }) => frame.key !== null],
] as const) {
  test(`old chat rule under a real expect: ${what}`, MANY_RUNS, async () => {
    if (!expectBin) return requireExpect()
    const frames = oldChatFrames().filter(some)
    assert.ok(frames.length >= 15, `${frames.length} frames`)
    const { got, wanted } = await underRealExpect(frames, 8)
    assert.deepEqual(got, wanted)
  })
}

// -- no key to any other screen --------------------------------------------------------------------------------------

/**
 * Until 0.92.75 the folder trust, bypass and channels gates were found by a word anywhere on the screen ("safety",
 * "Bypass", "development channels") and answered by a word of each option, by its number or by the order they are painted
 * in. So a path that says "safety", or an old chat that says "Bypass", got a Yes for whatever question stood there:
 * files imported from outside the folder, an API key, "don't ask again" on a command, usage credits. Now they are read
 * as the old chat questions are, row by row. test/fixtures/hostile-screens.json holds the screens that must get nothing.
 */
const HOSTILE = hostileFrames()

for (const frame of HOSTILE) {
  test(`no key: ${frame.name}`, SLOW, async () => {
    if (!tclBin) return requireExpect()
    const { keys, end } = await walkedWhole(frame.start)
    assert.deepEqual([...keys, end.next, end.outcome, end.answered], [...frame.start.keys, null, frame.outcome, frame.answered], end.words)
  })
}

for (const [i, part] of ['first', 'second', 'last'].entries()) {
  test(`no key under a real expect: the ${part} third of the screens that must get none`, MANY_RUNS, async () => {
    if (!expectBin) return requireExpect()
    const third = Math.ceil(HOSTILE.length / 3)
    const frames = HOSTILE.slice(i * third, (i + 1) * third)
    assert.ok(frames.length >= 40, `${frames.length} frames`)
    const { got, wanted } = await underRealExpect(frames, 12)
    assert.deepEqual(got, wanted)
  })
}

test('a start up gate under an old chat that says another gate\'s words, or quotes one row for row, is a screen that was never recorded: no key, and it is named by its own rows', SLOW, async () => {
  if (!tclBin) return requireExpect()
  // These gates come before any chat is on the screen, so only the screen as recorded, whole, gets a key (ACCTSCREEN8).
  const starts: [string, Walk, string][] = [
    ...['bypass-2.1.355', 'trust-2.1.355'].map((name): [string, Walk, string] => [name, gateStarts[name]!, gateStarts[name]!.gate]),
    ['channels', checkStarts.channels!, 'channels'],
  ]
  // The chat that ends in a running session's own footer is that session's: no gate is looked for under it.
  const chats = chatsAbove().filter((chat) => !/permissions\x1b\[\d+Gon/.test(chat.text))
  assert.ok(chats.length >= 20, `${chats.length} chats`)
  for (const [i, chat] of chats.entries()) {
    const [name, start, gate] = starts[i % starts.length]!
    const run = await walked({ ...start, parts: [[{ t: 0, text: chat.text }, ...start.parts[0]!]] }, 1)
    assert.deepEqual([run.next, run.outcome, run.answered], [null, `gate-unreadable:${gate}`, []], `${name} under a chat that ${chat.name}`)
  }
})

test('trust and bypass: the Enter goes out only once the whole question reads the same after the Down, its marker on Yes: another screen there, or a Yes in other words, gets none', SLOW, async () => {
  if (!tclBin) return requireExpect()
  const clear = '\u001b[2J\u001b[H'
  for (const name of ['bypass-2.1.355', 'trust-2.1.355', 'trust-home-repo-2.1.355']) {
    const start = gateStarts[name]!
    const moved = start.parts[1]!.map((piece) => piece.text).join('')
    const yes = start.gate === 'bypass' ? 'accept' : 'folder'
    assert.ok(moved.includes(yes), `${name}: the Down paints the Yes row again`)
    const after = {
      'an MCP approval in its place, the marker on its second row': clear + drawn({ heading: 'New MCP server found in .mcp.json: made-up', options: ['1. Use this and all future MCP servers in this project', '2. Use this MCP server'], at: 1 }),
      'usage credits in its place, its rows No and Yes': clear + drawn({ heading: 'Use extra usage?', options: ['No, exit', 'Yes, I accept'], at: 1 }),
      '"Resume this conversation?" in its place': clear + drawn({ heading: 'Resume this conversation?', options: ['1. Resume', '2. Start a new conversation'], foot: 'enter to confirm \u00b7 esc to resume' }),
      'the Yes row in other words': moved.replace(yes, `${yes} and buy credits`),
      'a third row under Yes': moved + '\u001b[1B\r\u001b[5GYes, always',
      'nothing but a title': '\u001b]0;Claude Code\u0007',
    }
    for (const [what, text] of Object.entries(after)) {
      const run = await walked({ ...start, keys: ['down'], parts: [start.parts[0]!, [{ t: 30, text }]] }, 2)
      assert.deepEqual([run.next, run.outcome, run.answered], [null, `gate-selection-stuck:${start.gate}`, [start.gate]], `${name}: ${what}: ${run.words}`)
    }
    // The question was a quote in an old chat, whose session comes up only after the Down: that session is live.
    const session = `\r\n\r\n\r\n\r\n\r\n\r\n${'\u2500'.repeat(120)}\r\n\u276f\u00a0\r\n${'\u2500'.repeat(120)}\r\n  ${LIVE_WORDS}\r\n`
    const quoted = await walked({ ...start, keys: ['down'], parts: [start.parts[0]!, [{ t: 2500, text: session }]] }, 2)
    assert.deepEqual([quoted.next, quoted.outcome], [null, 'live'], `${name}: ${quoted.words}`)
  }
})

test('trust and bypass: a marker painted on "No, exit" again after every Down gets four Downs and no Enter', SLOW, async () => {
  if (!tclBin) return requireExpect()
  for (const name of ['bypass-2.1.355', 'trust-2.1.355']) {
    const start = gateStarts[name]!
    const again = [{ t: 30, text: `\u001b[2J\u001b[H${start.parts[0]!.map((piece) => piece.text).join('')}` }]
    const walk = { ...start, keys: ['down', 'down', 'down', 'down'], parts: [start.parts[0]!, again, again, again, again] }
    for (let n = 1; n <= 4; n++) assert.equal((await walked(walk, n)).next, 'down', `${name}: Down ${n}`)
    const end = await walked(walk, 5)
    assert.deepEqual([end.next, end.outcome, end.answered], [null, `gate-selection-stuck:${start.gate}`, [start.gate]], `${name}: ${end.words}`)
  }
})
