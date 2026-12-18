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
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { expectBin, tclshBin } from './helpers/gate-expect'
import { scratchDir } from './helpers/scratch-dirs'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const blockPath = join(repoRoot, 'lib', 'gate-block.tcl')
const paintsPath = join(repoRoot, 'test', 'fixtures', 'gate-paints.json')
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
  assert.equal(
    (inside.match(/\bsend\b/g) ?? []).length,
    5,
    'exactly the Down, the Enter and the wanted option\'s number, and on the account screens the arrow toward the wanted row and its Enter',
  )
})

test('account rule: on the account screens a key goes only to a planned screen, and Enter only once the row under the marker READ as the wanted one', () => {
  const answer = code.slice(code.indexOf('proc hoai_answer'), code.indexOf('\n}\n', code.indexOf('proc hoai_answer')))
  const branch = answer.slice(answer.indexOf('if {$gate eq "account" || $gate eq "copy"} {'))
  assert.ok(branch.length < answer.length, 'the account branch is in hoai_answer')
  const body = branch.slice(0, branch.indexOf('\n  }\n') + 1)
  // the screen is read into the grid of what it shows (from its own lead on, a fresh grid for the
  // account screen), through a quiet second, then planned; no key before the plan
  assert.match(body, /if \{\$gate eq "account"\} \{ hoai_grid_reset hoai_account_grid \}\n\s*hoai_grid_feed hoai_account_grid "\$lead\$body"/)
  assert.ok(body.indexOf('hoai_grid_feed hoai_account_grid "$lead$body"') < body.indexOf('hoai_wait_quiet'))
  assert.ok(body.indexOf('hoai_wait_quiet') < body.indexOf('hoai_account_plan'))
  assert.ok(body.indexOf('hoai_account_plan') < body.indexOf('send --'))
  assert.match(body, /set plan \[hoai_account_plan \$gate \[hoai_grid_rows hoai_account_grid\] \$hoai_login_email \[expr \{\$hoai_keyed_gate eq "account"\}\]\]/)
  // a screen the plan refuses is named, with no key; a confirm screen it did not lead to is unrecognised
  assert.match(body, /if \{\[lindex \$plan 0\] eq "unknown"\} \{ hoai_unrecognised \$body; return \}/)
  assert.match(body, /if \{\[lindex \$plan 0\] ne "answer"\} \{ hoai_refuse \$gate \$body; return \}/)
  // arrows only while the row read under the marker is not the wanted one, the screen read again
  // after each; at most four, then a named stop; the Enter only after the loop
  assert.match(body, /while \{\$at != \$want\} \{/)
  assert.match(body, /if \{\$moves >= 4\} \{\s*\n\s*set hoai_outcome "gate-selection-stuck:\$gate"/)
  const read = 'set at [hoai_menu_at [hoai_rows_from [hoai_grid_rows hoai_account_grid] $head] $options]'
  assert.ok(body.indexOf('hoai_grid_feed hoai_account_grid $painted') >= 0 && body.indexOf('hoai_grid_feed hoai_account_grid $painted') < body.indexOf(read))
  assert.match(body, /send -- \$key/)
  assert.ok(body.indexOf('send -- $key') < body.indexOf(read) && body.indexOf(read) < body.lastIndexOf('send -- "\\r"'), 'the Enter comes after the read')
  assert.equal((body.match(/\bsend\b/g) ?? []).length, 2, 'one arrow and one Enter, nothing else')
  assert.doesNotMatch(body, /send -- \$number|send -- [0-9]/, 'never a digit: a digit confirms at once')
  // after Copy, the confirm screen is read here, into the same grid, and planned as gate copy
  const after = body.slice(body.lastIndexOf('send -- "\\r"'))
  assert.match(after, /if \{\$gate eq "copy"\} \{ return \}\n\s*set gate copy\n/)
  assert.match(after, /if \{\[hoai_is_live \$body\]\} \{ set hoai_outcome live; return \}\n\s*hoai_grid_feed hoai_account_grid \$body\n/)
  assert.match(after, /if \{\[hoai_has_words \$body\]\} \{ hoai_unrecognised \$body \}\n\s*return\n/)
})

test('gate block: the timeout and the unrecognised-screen branches never send', () => {
  const lines = code.split('\n')
  const timeoutLines = lines.filter((line) => /^\s*timeout\b/.test(line))
  assert.ok(timeoutLines.length >= 1)
  for (const line of timeoutLines) assert.doesNotMatch(line, /send/, line)
  const catchAll = lines.filter((line) => /-re "\(\.\*\)\$\{hoai_footer\}"/.test(line))
  assert.equal(catchAll.length, 1, 'one catch-all for a gate no rule recognises')
  assert.doesNotMatch(catchAll[0]!, /send|hoai_answer/, catchAll[0])
  assert.match(catchAll[0]!, /hoai_unrecognised/)
  const proc = code.slice(code.indexOf('proc hoai_unrecognised'), code.indexOf('while {$hoai_outcome eq ""}'))
  assert.doesNotMatch(proc, /\bsend\b/)
  assert.match(proc, /gate-unrecognised/)
})

test('gate block: a gate is its FOOTER phrase, not the bare word, and the match buffer is big enough to hold one', () => {
  // Found by review: hoai resumes sessions, so a transcript that says "can you
  // confirm the booking" is painted above the prompt. Keyed on the bare word,
  // the supervisor called that an unanswerable gate and killed a healthy agent.
  assert.match(code, /set hoai_footer "\\\[Ee\\\]nter\$\{hoai_gap\}to\$\{hoai_gap\}confirm"/)
  assert.doesNotMatch(code, /\)confirm\}/, 'no rule may key on the bare word any more')
  for (const gate of ['safety', 'Bypass', 'development\\$\\{hoai_gap\\}channels', 'Resuming']) {
    assert.match(code, new RegExp(`-re "${gate}\\(\\.\\*\\?\\)\\$\\{hoai_footer\\}"`), gate)
  }
  // The default buffer is 2000 bytes; a long paint pushed the gate word out before its footer arrived.
  assert.match(code, /^match_max 100000$/m)
  // Signed out is the PHRASE with gaps. The supervisor exits on it, and "/login" alone shows up in tips.
  assert.match(code, /-re "Not\$\{hoai_gap\}logged\$\{hoai_gap\}in"/)
  assert.doesNotMatch(code, /-re \{\/login\}/)
})

test('gate block: the Down arrow is sent only while the selection marker is NOT on the wanted option', () => {
  // The state is read off the screen (the option that follows the LAST marker),
  // never assumed, so a future Claude Code that lists "Yes" first gets Enter
  // alone instead of Down then Enter, which would select "No, exit".
  assert.match(code, /if \{\$state eq "avoid"\} \{[\s\S]{0,260}?send -- "\\x1b\\\[B"/)
  assert.match(code, /proc hoai_selected \{text want avoid\}/)
  assert.match(code, /foreach hit \[regexp -all -inline -indices -- \$hoai_mark \$text\] \{ set last/, 'the LAST marker wins: a repaint supersedes the first paint')
  // BOTH option words must be on the screen before any key goes out.
  // (gatefix1: or, with the selection unreadable, the wanted option's NUMBER must be readable.)
  assert.match(code, /set readable \[expr \{\[string first \$want \$body\] >= 0 && \[string first \$avoid \$body\] >= 0\}\]/)
  assert.match(code, /if \{!\$readable\} \{\s*\n(?:\s*#.*\n)*\s*set hoai_outcome "gate-unreadable:\$gate"/)
  assert.match(code, /if \{\$state eq "unknown" && \$number ne ""\} \{/)
  // A selection that will not move is a named outcome, not an endless loop of Downs.
  assert.match(code, /if \{\$downs >= 4\} \{\s*\n\s*set hoai_outcome "gate-selection-stuck:\$gate"/)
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
  assert.match(code, /gate-repeated:\$gate/)
})

test('gate block: the option words are unique to the options, never words the prose above them uses', () => {
  // dev-channels prose says "for local channel development", session-age prose
  // says "resuming from a summary": keying on those would read the prose.
  assert.match(code, /hoai_answer channels \$expect_out\(1,string\) "using"\s+"Exit"/)
  assert.match(code, /hoai_answer resume\s+\$expect_out\(1,string\) "recommended"\s+"as-is"/)
  assert.match(code, /hoai_answer trust\s+\$expect_out\(1,string\) "Yes"\s+"exit"/)
  assert.match(code, /hoai_answer bypass\s+\$expect_out\(1,string\) "Yes"\s+"exit"/)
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
// A RECORDED paint (test/fixtures/gate-paints.json): written as it was, and each key acted on as
// the fixture says the real CLI does (a digit picks and confirms its numbered option at once).
const PAINT = String(mode).startsWith('paint:') ? JSON.parse(fs.readFileSync(paintFile, 'utf8')).paints[mode.slice(6)] : null
const M = '\\u276f'
const ACCOUNT_HEAD = 'This session belongs to another account\\r\\n\\r\\n Started as    owner-a@example.com\\r\\n Logged in as  owner-b@example.com\\r\\n'
const ACCOUNT_OPTS = ['Exit Claude Code', 'Change login', 'Copy to owner-b@example.com and continue', "Continue, and don't ask again for owner-a@example.com"]
const COPY_HEAD = (login) => 'Copy this session to ' + login + "\\r\\n\\r\\n Continuing this conversation in a new account shares its history, including the files that Claude read, with that account. Its organization's admins may be able to read it.\\r\\n"
const GATES = {
  'trust-no-first':   { head: 'Accessing workspace:\\r\\n Quick safety check: Is this a project you trust?', opts: ['No, exit', 'Yes, I trust this folder'], want: 1 },
  'trust-yes-first':  { head: 'Accessing workspace:\\r\\n Quick safety check: Is this a project you trust?', opts: ['Yes, I trust this folder', 'No, exit'], want: 0 },
  'trust-reset':      { head: 'Accessing workspace:\\r\\n Quick safety check: Is this a project you trust?', opts: ['No, exit', 'Yes, I trust this folder'], want: 1 },
  'trust-no-repaint': { head: 'Accessing workspace:\\r\\n Quick safety check: Is this a project you trust?', opts: ['No, exit', 'Yes, I trust this folder'], want: 1 },
  'bypass-no-first':  { head: 'WARNING: Claude Code running in Bypass Permissions mode', opts: ['No, exit', 'Yes, I accept'], want: 1 },
  'channels':         { head: 'WARNING: Loading development channels\\r\\n is for local channel development only.', opts: ['1. I am using this for local development', '2. Exit'], want: 0 },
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
  // 2.1.348 (test/fixtures/gate-paints.json account-2.1.348), the layout the other gates use. Enter
  // on Copy to <login> and continue paints the confirm screen (next), whose marker starts below
  // Continue (sel). Up moves the marker too.
  'account-copy':       { head: ACCOUNT_HEAD, opts: ACCOUNT_OPTS, want: 2, next: 'copy', grid: true, foot: ' enter to confirm \\u00b7 esc to cancel' },
  'account-on-dontask': { head: ACCOUNT_HEAD, opts: ACCOUNT_OPTS, want: 2, sel: 3, next: 'copy', grid: true, foot: ' enter to confirm \\u00b7 esc to cancel' },
  'account-copy-other': { head: ACCOUNT_HEAD, opts: ACCOUNT_OPTS, want: 2, next: 'copy-other', grid: true, foot: ' enter to confirm \\u00b7 esc to cancel' },
  'copy':               { head: COPY_HEAD('owner-b@example.com'), opts: ['Continue', 'Go back'], want: 0, sel: 1, grid: true, foot: ' enter to confirm \\u00b7 esc to cancel' },
  'copy-other':         { head: COPY_HEAD('owner-c@example.com'), opts: ['Continue', 'Go back'], want: 0, sel: 1, grid: true, foot: ' enter to confirm \\u00b7 esc to cancel' },
}
if (mode === 'dies') process.exit(0)
// a claude too old for the launch flag: it prints this and exits 1 at once (board row 84296679)
if (mode === 'rejects-flag') { process.stdout.write("error: unknown option '--dangerously-load-development-channels'\\r\\n"); process.exit(1) }
const LIVE = '\\r\\n\\x1b[3G\\x1b[6Gbypass\\x1b[13Gpermissions\\x1b[25Gon\\r\\n'
let gate = GATES[mode]
let sel = gate?.sel ?? 0, downs = 0, got = Buffer.alloc(0)
const lines = () => gate.opts.map((o, i) => ' ' + (i === sel ? M : ' ') + ' ' + o).join('\\r\\n')
const up = () => '\\x1b[' + gate.opts.length + 'A'
const paintGate = () => process.stdout.write(gate.head + '\\r\\n' + lines() + '\\r\\n' + (gate.foot ?? ' Enter to confirm') + '\\r\\n')
// The account screens are read as a terminal shows them (the grid): their repaint goes back over the
// options AND the footer under them, and ends where the first paint did, as a terminal would show it.
const repaint = () => gate.grid ? '\\x1b[' + (gate.opts.length + 1) + 'A' + lines() + '\\r\\n' + gate.foot + '\\r\\n' : up() + lines() + '\\r\\n'
const save = () => fs.writeFileSync(keyFile, got.toString('hex') || 'none')
if (process.stdin.isTTY) process.stdin.setRawMode(true)
let enters = 0
process.stdin.on('data', (d) => {
  got = Buffer.concat([got, d])
  save()
  if (PAINT) return paintKeys(d.toString('latin1'))
  const text = d.toString('latin1')
  if (gate && text.includes('\\x1b[B')) {
    sel = (sel + 1) % gate.opts.length
    downs += 1
    if (mode !== 'trust-no-repaint') process.stdout.write(repaint())
    // a VISIBLE reset: the marker goes back to the declining option once, with no key pressed
    if (mode === 'trust-reset' && downs === 1) setTimeout(() => { sel = 0; process.stdout.write(up() + lines() + '\\r\\n') }, 300)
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
if (mode === 'signed-out') setTimeout(() => process.stdout.write(LIVE + '\\x1b[53GNot\\x1b[57Glogged\\x1b[64Gin\\x1b[69GRun\\x1b[73G/login\\r\\n'), 200)
// a screen the block will not answer: say what was SENT (nothing, if the rule holds) once it has had its chance
let paintDone = false
function paintKeys(text) {
  for (const ch of text) {
    const what = /[0-9]/.test(ch) ? PAINT.digits[ch] : ch === '\\r' ? PAINT.enter : null
    if (!what || paintDone) continue
    // 'typed' is a key that reached a live REPL as text: recorded, nothing happens on screen
    if (what === 'live') { paintDone = true; setTimeout(() => process.stdout.write(LIVE), 200) }
    if (what === 'exit') { paintDone = true; setTimeout(() => process.exit(0), 100) }
  }
}
if (PAINT) {
  process.stdout.write(PAINT.screen)
  if (PAINT.liveAfterMs) setTimeout(() => process.stdout.write(LIVE), PAINT.liveAfterMs)
}
if (!gate || gate.want < 0) setTimeout(save, 2500)
setTimeout(save, 1500)
setTimeout(() => process.exit(0), gate?.lifeMs ?? 20000)
`

function runBlock(
  mode: string,
  { recordsKeys = true, login }: { recordsKeys?: boolean; login?: string } = {},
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
      `spawn {${process.execPath}} {${sim}} {${mode}} {${keyFile}} {${paintsPath}}`,
      // what the supervised launch sets from the agent's own .claude.json (bin/hoai-core.mjs)
      ...(login === undefined ? [] : [`set hoai_login_email {${login}}`]),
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

const DOWN_ENTER = '1b5b420d'
const ENTER = '0d'
const NOTHING = 'none'

test('behaviour: a gate whose DECLINING option is first gets Down then Enter', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const [trust, bypass] = await Promise.all([runBlock('trust-no-first'), runBlock('bypass-no-first')])
  assert.deepEqual([trust.outcome, trust.answered, trust.keys], ['live', 'trust', DOWN_ENTER])
  assert.deepEqual([bypass.outcome, bypass.answered, bypass.keys], ['live', 'bypass', DOWN_ENTER])
})

test('behaviour: the same gate with the WANTED option first gets Enter alone', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const flipped = await runBlock('trust-yes-first')
  assert.deepEqual([flipped.outcome, flipped.answered, flipped.keys], ['live', 'trust', ENTER])
})

test('behaviour: the dev-channels gate gets Enter as painted today, and Down then Enter if the order ever flips', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const [today, flipped] = await Promise.all([runBlock('channels'), runBlock('channels-flipped')])
  assert.deepEqual([today.outcome, today.answered, today.keys], ['live', 'channels', ENTER])
  // The prose above the options says "local", so a rule keyed on that word would
  // read the prose, call the wanted option first, and press Enter on "Exit".
  assert.deepEqual([flipped.outcome, flipped.answered, flipped.keys], ['live', 'channels', DOWN_ENTER])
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

test('behaviour: a Down that draws no readable repaint is taken at its word, once, as a timed answer always was', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const blind = await runBlock('trust-no-repaint')
  assert.deepEqual([blind.outcome, blind.answered, blind.keys], ['live', 'trust', DOWN_ENTER])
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

test('behaviour: the session-age gate gets "Resume from summary" in either option order', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const [today, flipped] = await Promise.all([runBlock('resume'), runBlock('resume-flipped')])
  assert.deepEqual([today.outcome, today.answered, today.keys], ['live', 'resume', ENTER])
  assert.deepEqual([flipped.outcome, flipped.answered, flipped.keys], ['live', 'resume', DOWN_ENTER])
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

test('behaviour: a recognised gate whose options cannot be read is not answered either', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const reworded = await runBlock('trust-reworded')
  assert.equal(reworded.outcome, 'gate-unreadable:trust')
  assert.equal(reworded.keys, NOTHING)
  assert.match(reworded.screen, /vouch/)
})

test('behaviour: a claude that exits during startup is named, and a signed-out TUI is told apart from a working one', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const [died, signedOut] = await Promise.all([runBlock('dies', { recordsKeys: false }), runBlock('signed-out')])
  assert.equal(died.outcome, 'exited-during-startup')
  assert.equal(signedOut.outcome, 'live-but-not-signed-in')
  assert.equal(signedOut.keys, NOTHING)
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

test('gate block: the wanted option\'s number is only ever the number on the line its words were read on', () => {
  // gatefix2: the missing number inference is gone. No list arithmetic, no "the one number left".
  const proc = code.slice(code.indexOf('proc hoai_option_number'), code.indexOf('\n}\n', code.indexOf('proc hoai_option_number')))
  assert.match(proc, /if \{\[string first \$want \$words\] >= 0\} \{ set wantN \$n \}/)
  assert.doesNotMatch(proc, /missing|mathfunc::max|llength/, 'no number may be inferred from the other options')
})

test('recorded: with Exit numbered 1 and the other option lost, the wanted number cannot be read, so nothing is sent', SLOW, async () => {
  if (!expectBin) return requireExpect()
  // "1. Exit" is readable and option 2 is junk. Nothing on the screen says how many options
  // there are, so "it must be 2" would be a guess, and a wrong digit is an Exit at once.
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

test('words never recorded: the old "Started as another account" screen is NOT answered, even for the login this computer uses now, and is named with its words', SLOW, async () => {
  if (!expectBin) return requireExpect()
  // The account rule answers only the recorded screen's words (account-2.1.348). This screen was
  // built from an incident report's words, never painted by a real Claude Code, so it stays refused
  // and named, as it always was, with the login it names known or not.
  const [withFooter, noFooter] = await Promise.all([
    runBlock('paint:account-gate', { login: 'owner-b@example.com' }),
    runBlock('paint:account-gate-no-footer', { login: 'owner-b@example.com' }),
  ])
  for (const run of [withFooter, noFooter]) {
    assert.equal(run.outcome, 'gate-refused:account')
    assert.equal(run.answered, '')
    assert.equal(run.keys, NOTHING)
    assert.match(run.screen, /Started as another account Logged in as owner-b@example\.com .*Copy to owner-b@example\.com and continue/)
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
  // The account screen and its confirm screen go to the account rule, which answers or refuses them
  // by their words (hoai_account_plan), footer or not.
  for (const [gate, words] of [['account', 'hoai_account_words'], ['copy', 'hoai_copy_words']]) {
    assert.match(code, new RegExp(`-re "\\$\\{${words}\\}\\.\\*"\\s+\\{ hoai_answer ${gate}\\s+\\$expect_out\\(0,string\\) "" "" \\[hoai_lead\\] \\}`), gate)
  }
  assert.match(code, /set hoai_copy_words "Copy\$\{hoai_gap\}this\$\{hoai_gap\}session\$\{hoai_gap\}to"/)
  assert.match(code, /set hoai_login_words "Select\$\{hoai_gap\}login\$\{hoai_gap\}method"/)
  assert.match(code, /set hoai_theme_words "Choose\$\{hoai_gap\}the\$\{hoai_gap\}text\$\{hoai_gap\}style"/)
  const refuse = code.slice(code.indexOf('proc hoai_refuse'), code.indexOf('\n}\n', code.indexOf('proc hoai_refuse')))
  assert.doesNotMatch(refuse, /\bsend\b/)
  // A "Press Enter" screen goes where an unknown footer screen goes: named, never answered.
  // (Its words run through the prompt line itself: "Press Enter to continue" is part of the screen.)
  assert.match(code, /-re "\(\.\*\$\{hoai_press\}\.\*\)"\s+\{ hoai_unrecognised \$expect_out\(1,string\) \}/)
})

/**
 * The block's own word helpers (hoai_plain, hoai_has_words, hoai_prompt_name, hoai_options,
 * hoai_option_number), run under expect on raw paints: the definitions from `set hoai_gap` to the
 * end of hoai_prompt_name, and hoai_options with hoai_option_number, cut from the file this test
 * read, without the main loop. Each input is a file, so the bytes reach Tcl as written; `args` go
 * after it as Tcl words.
 */
function runHelpers(calls: { proc: string; raw: string; args?: string }[]): Promise<string[]> {
  const dir = scratchDir('hoai-gate-helpers-')
  const from = block.indexOf('set hoai_gap ')
  const procAt = block.indexOf('proc hoai_prompt_name')
  const to = block.indexOf('\n}\n', procAt) + 3
  const optsFrom = block.indexOf('proc hoai_options')
  const numberAt = block.indexOf('proc hoai_option_number')
  const optsTo = block.indexOf('\n}\n', numberAt) + 3
  assert.ok(from >= 0 && procAt > from && to > procAt, 'the helpers are where this test cuts them')
  assert.ok(optsFrom >= to && numberAt > optsFrom && optsTo > numberAt, 'the option helpers are where this test cuts them')
  const lines = ['log_user 0', block.slice(from, to), block.slice(optsFrom, optsTo), `set out [open {${join(dir, 'out.txt')}} w]`, 'fconfigure $out -encoding utf-8']
  calls.forEach(({ proc, raw, args }, i) => {
    const input = join(dir, `in${i}.txt`)
    writeFileSync(input, raw)
    lines.push(`set f [open {${input}}]`, 'fconfigure $f -encoding utf-8', 'set raw [read $f]', 'close $f', `puts $out [${proc} $raw${args ? ` ${args}` : ''}]`)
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
  // gone. In the option lines the removed span joined two lines, and the wanted option's number
  // came from a line whose own words were "Keep". A title, an OSC 8 link and a tmux passthrough
  // never hold a line break, so a line break ends the body: an unended string then matches nothing.
  const WORDS = 'WARNING: Loading development channels'
  const MENU_PLAIN = 'Claude Code needs one more answer before it starts\r\n\r\n❯ 1. Continue\r\n  2. Exit\r\n'
  const out = await runHelpers([
    { proc: 'hoai_plain', raw: '\x1b]0;title\r\n' + WORDS + '\r\n\x07 end' },
    { proc: 'hoai_plain', raw: '\x1b]0;title\r\n' + WORDS + '\r\n\x1b\\ end' },
    // the joined lines: no digit for a line whose own words were not read
    { proc: 'hoai_option_number', raw: '  2. Keep \x1b]0;t\r\n  1. Exit\x07 I am using this\r\n', args: 'using Exit' },
    // a footerless menu painted after an unended title and a line break, then a bare BEL, is a menu
    { proc: 'hoai_prompt_name', raw: '\x1b]0;Claude Code\r\n' + MENU_PLAIN + '\x07' },
    // strings that end on their own line are still removed, the real passthrough included
    { proc: 'hoai_has_words', raw: '\x1b]0;claude\x07\x1b]8;;https://example.com\x1b\\\x1bPtmux;\x1b\x1b]11;?\x07\x1b\\' },
  ])
  assert.deepEqual(out, [`0;title ${WORDS} end`, `0;title ${WORDS} end`, '', 'unknown', '0'])
})

test('gate block: menus are read through the same escape pass as words, so any escape between the marker and the number is not words', async () => {
  if (!expectBin) return requireExpect()
  // Review rvgatefix5 finding 3: the menu rule read the screen through round 4's narrow CSI pass,
  // so a colour written with colons, a cursor style, a charset choice, a cursor save or an OSC 8
  // link between the marker and "1." hid the menu ("" and it sat). Words and menus now share one
  // pass (hoai_unescape), and so do the option lines a digit is read from.
  const HEAD = '\x1b[2J\x1b[H Claude Code needs one choice before it starts\r\n\r\n\x1b[2G❯ '
  const TAIL = '1. Keep the old settings\x1b[39m\r\n  2. Start from new settings\r\n'
  const CHANNELS = '\x1b[2J\x1b[H WARNING: Loading development channels\r\n\r\n\x1b[2G❯ \x1b[38:2:177:185:249m1. I am using this for local development\x1b[39m\r\n  2. Exit\r\n'
  const out = await runHelpers([
    { proc: 'hoai_prompt_name', raw: HEAD + '\x1b[38:2:177:185:249m' + TAIL },
    { proc: 'hoai_prompt_name', raw: HEAD + '\x1b[2 q' + TAIL },
    { proc: 'hoai_prompt_name', raw: HEAD + '\x1b(B' + TAIL },
    { proc: 'hoai_prompt_name', raw: HEAD + '\x1b7' + TAIL },
    { proc: 'hoai_prompt_name', raw: HEAD + '\x1b]8;;https://example.com\x1b\\' + TAIL },
    // the option lines too: the wanted line's words are read through the colour, so its number is
    { proc: 'hoai_option_number', raw: CHANNELS, args: 'using Exit' },
    // and a number on no read line is still never pressed
    { proc: 'hoai_option_number', raw: CHANNELS.replace('using', 'loading'), args: 'using Exit' },
  ])
  assert.deepEqual(out, ['unknown', 'unknown', 'unknown', 'unknown', 'unknown', '1', ''])
})

test('gate block: a launch that has painted no words yet is still starting, up to the first paint wait, and a silent key is the only ignored key', () => {
  // Review rvgatefix2 findings 2, 3 and 5, pinned where they are decided.
  assert.match(code, /if \{!\[info exists hoai_first_paint_wait\]\} \{ set hoai_first_paint_wait 60 \}/)
  assert.match(code, /set starting \[expr \{\[llength \$hoai_answered\] == 0 && !\[hoai_has_words \$hoai_pending\] && \[clock seconds\] < \$hoai_paint_until\}\]/)
  assert.match(code, /set keyed \[expr \{\$blank && \$hoai_keyed_gate ne ""\}\]/)
  assert.match(code, /if \{\$keyed && !\[hoai_has_words \$seen\]\} \{/)
  assert.match(code, /set hoai_why "key-ignored:\$hoai_keyed_gate"/)
})

test('gate block: the dev channels gate is "development channels" + the footer + a numbered Exit, and a digit goes out only by number', () => {
  assert.match(code, /-re "development\$\{hoai_gap\}channels\(\.\*\?\)\$\{hoai_footer\}"/)
  assert.doesNotMatch(code, /-re "channels\(\.\*\?\)/, 'the bare word "channels" is in the live banner and in transcripts')
  assert.match(code, /proc hoai_option_number \{text want avoid\}/)
  // The digit is the one hoai_option_number read; never a literal.
  assert.match(code, /send -- \$number/)
  assert.doesNotMatch(code, /send -- "?[0-9]"?\s*$/m)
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
  { afterLive = false, supervisedWait = 0 }: { afterLive?: boolean; supervisedWait?: number } = {},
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
      `spawn {${process.execPath}} {${sim}} {${mode}} {${keyFile}} {${paintsPath}} {${pidFile}}`,
      `source {${blockCopy}}`,
      // (a block from before gatefix1 has no drop count; it is 0 there)
      'if {![info exists hoai_dropped]} { set hoai_dropped 0 }',
      ...(supervisedWait > 0
        ? [`if {$hoai_outcome eq "no-live-marker" || [string match "gate-*" $hoai_outcome]} { hoai_wait_unanswered ${supervisedWait} }`]
        : []),
      `set f [open {${statusFile}} w]`,
      'puts $f "$hoai_outcome|$hoai_answered|$hoai_dropped"',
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

// -- the account screen: answered for the login this computer uses now (pure rules, any Tcl) ------

/**
 * The account rule's own procs (hoai_grid_reset to hoai_menu_key, with the word helpers they use),
 * cut from the file this test read and run under expect, or under a plain tclsh where there is no
 * expect (they send nothing and spawn nothing), so the rule is proven on every computer that has
 * either. Each call is a Tcl command; `raw` is a file read as UTF-8 into $raw first, and $rows is
 * what it shows on an empty screen (hoai_menu_rows).
 */
const tclBin = expectBin ?? tclshBin
function runAccountProcs(calls: { raw?: string; tcl: string }[]): Promise<string[]> {
  const dir = scratchDir('hoai-gate-account-')
  const from = block.indexOf('set hoai_gap ')
  const procAt = block.indexOf('proc hoai_prompt_name')
  const to = block.indexOf('\n}\n', procAt) + 3
  const rulesFrom = block.indexOf('proc hoai_grid_reset')
  const keyAt = block.indexOf('proc hoai_menu_key')
  const rulesTo = block.indexOf('\n}\n', keyAt) + 3
  assert.ok(from >= 0 && procAt > from && to > procAt, 'the word helpers are where this test cuts them')
  assert.ok(rulesFrom >= 0 && keyAt > rulesFrom && rulesTo > keyAt, 'the account rule procs are where this test cuts them')
  // -translation lf: a Windows tclsh ends each line with CR LF otherwise
  const lines = [...(expectBin ? ['log_user 0'] : []), block.slice(from, to), block.slice(rulesFrom, rulesTo), `set out [open {${join(dir, 'out.txt')}} w]`, 'fconfigure $out -encoding utf-8 -translation lf']
  calls.forEach(({ raw = '', tcl }, i) => {
    const input = join(dir, `in${i}.txt`)
    writeFileSync(input, raw)
    lines.push(`set f [open {${input}}]`, 'fconfigure $f -encoding utf-8 -translation lf', 'set raw [read $f]', 'close $f', 'set rows [hoai_menu_rows $raw]', `puts $out [${tcl}]`)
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

const paintsFile = () => JSON.parse(readFileSync(paintsPath, 'utf8')).paints as Record<string, { screen: string }>
const LOGIN = 'owner-b@example.com'
const ACCOUNT_OPTIONS = "{Exit Claude Code} {Change login} {Copy to owner-b@example.com and continue} {Continue, and don't ask again for owner-a@example.com}"

test('account rule: the recorded screen is answered only when its "Logged in as" is the login this computer uses now for the agent', async () => {
  if (!tclBin) return requireExpect()
  const recorded = paintsFile()['account-2.1.348']!.screen
  const out = await runAccountProcs([
    { raw: recorded, tcl: `hoai_account_plan account $rows ${LOGIN} 0` },
    // another login on this computer now, or none known: refused, whatever the screen says
    { raw: recorded, tcl: 'hoai_account_plan account $rows owner-c@example.com 0' },
    { raw: recorded, tcl: 'hoai_account_plan account $rows {} 0' },
    // the same login, written in other letters, is not the same words
    { raw: recorded, tcl: 'hoai_account_plan account $rows OWNER-B@example.com 0' },
  ])
  // answer: the wanted option is the third row (Copy to <login> and continue), the marker sits on the first
  assert.deepEqual(out, [`answer 2 0 ${ACCOUNT_OPTIONS}`, 'refuse', 'refuse', 'refuse'])
})

test('account rule: "Copy to" must name that same login, and every other word must be the recorded ones, or the screen is refused', async () => {
  if (!tclBin) return requireExpect()
  const paints = paintsFile()
  const recorded = paints['account-2.1.348']!.screen
  const swap = (from: string, to: string) => {
    assert.ok(recorded.includes(from), from)
    return recorded.replace(from, to)
  }
  const out = await runAccountProcs([
    // Copy to another login than the one logged in
    { raw: swap('\u001b[13Gowner-b@example.com\u001b[33Gand', '\u001b[13Gowner-c@example.com\u001b[33Gand'), tcl: `hoai_account_plan account $rows ${LOGIN} 0` },
    // "Copy to" names this computer's login, but "Logged in as" names another
    { raw: swap('\u001b[16Gowner-b@example.com', '\u001b[16Gowner-c@example.com'), tcl: `hoai_account_plan account $rows ${LOGIN} 0` },
    // the recorded layout under the old heading, which was never recorded
    { raw: swap('\u001b[1mThis\u001b[8Gsession\u001b[16Gbelongs\u001b[24Gto\u001b[27Ganother\u001b[35Gaccount', '\u001b[1mStarted\u001b[11Gas\u001b[14Ganother\u001b[22Gaccount'), tcl: `hoai_account_plan account $rows ${LOGIN} 0` },
    // an option reworded
    { raw: swap('\u001b[5GChange\u001b[12Glogin', '\u001b[5GChange\u001b[12Gaccount'), tcl: `hoai_account_plan account $rows ${LOGIN} 0` },
    // an option more
    { raw: swap('\u001b[5GChange\u001b[12Glogin\r\r\n', '\u001b[5GChange\u001b[12Glogin\r\r\n\u001b[5GStart\u001b[11Ganew\r\r\n'), tcl: `hoai_account_plan account $rows ${LOGIN} 0` },
    // the options in another order
    { raw: swap('\u001b[5GExit\u001b[10GClaude\u001b[17GCode\u001b[39m\r\r\n\u001b[5GChange\u001b[12Glogin', '\u001b[5GChange\u001b[12Glogin\u001b[39m\r\r\n\u001b[5GExit\u001b[10GClaude\u001b[17GCode'), tcl: `hoai_account_plan account $rows ${LOGIN} 0` },
    // "don't ask again" names another login than "Started as"
    { raw: swap("\u001b[39Gowner-a@example.com", '\u001b[39Gowner-d@example.com'), tcl: `hoai_account_plan account $rows ${LOGIN} 0` },
    // two selection markers on one screen
    { raw: swap('\u001b[5GChange\u001b[12Glogin', '\u001b[3G\u276f\u001b[5GChange\u001b[12Glogin'), tcl: `hoai_account_plan account $rows ${LOGIN} 0` },
    // the old screen this block refused, whose words were never recorded, with the same login
    { raw: paints['account-gate']!.screen, tcl: `hoai_account_plan account $rows ${LOGIN} 0` },
    { raw: paints['account-gate-no-footer']!.screen, tcl: `hoai_account_plan account $rows ${LOGIN} 0` },
    // and the recorded screen with no footer at all is still the recorded screen
    { raw: recorded.slice(0, recorded.indexOf('\u001b[3G\u001b[38;5;246menter')), tcl: `hoai_account_plan account $rows ${LOGIN} 0` },
  ])
  assert.deepEqual(out, ['refuse', 'refuse', 'refuse', 'refuse', 'refuse', 'refuse', 'refuse', 'refuse', 'refuse', 'refuse', `answer 2 0 ${ACCOUNT_OPTIONS}`])
})

test('account rule: the option under the marker is the row the marker sits on as the screen shows it, read whole; none for two markers, other words or no marker', async () => {
  if (!tclBin) return requireExpect()
  const opts = `[list ${ACCOUNT_OPTIONS}]`
  const recorded = paintsFile()['account-2.1.348']!.screen
  const out = await runAccountProcs([
    // a Down repaints both rows: the old one without the marker, the new one with it
    { raw: '\u001b[5A\u001b[3G \u001b[5GExit\u001b[10GClaude\u001b[17GCode\r\r\n\u001b[3G\u001b[38;5;153m\u276f\u001b[5GChange\u001b[12Glogin\u001b[39m\r\r\n', tcl: `hoai_menu_at $rows ${opts}` },
    { raw: '\u001b[3G\u276f\u001b[5GCopy\u001b[10Gto\u001b[13Gowner-b@example.com\u001b[33Gand\u001b[37Gcontinue', tcl: `hoai_menu_at $rows ${opts}` },
    { raw: "\u001b[3G\u276f\u001b[5GContinue,\u001b[15Gand\u001b[19Gdon't\u001b[25Gask\u001b[29Gagain\u001b[35Gfor\u001b[39Gowner-a@example.com", tcl: `hoai_menu_at $rows ${opts}` },
    // the marker as the three raw bytes a launchd job with no LANG reads
    { raw: '\u001b[3G\u00e2\u009d\u00af\u001b[5GChange\u001b[12Glogin', tcl: `hoai_menu_at $rows ${opts}` },
    // a Down that repaints the marker cells alone: the row under it is read off the screen
    { raw: recorded + '\u001b[6;3H \u001b[7;3H\u276f', tcl: `hoai_menu_at $rows ${opts}` },
    { raw: recorded + '\u001b[6;3H \u001b[7;3H\u276f\u001b[7;3H \u001b[8;3H\u276f', tcl: `hoai_menu_at $rows ${opts}` },
    // two markers on the screen at once (an old one never wiped): none
    { raw: '\u001b[3G\u276f\u001b[5GCopy\u001b[10Gto\u001b[13Gowner-b@example.com\u001b[33Gand\u001b[37Gcontinue\r\r\n\u001b[2A\u001b[3G\u276f\u001b[5GChange\u001b[12Glogin', tcl: `hoai_menu_at $rows ${opts}` },
    // a marker on an empty row, a marker on words that are no option, and no marker: none
    { raw: '\u001b[2A\u001b[3G\u276f', tcl: `hoai_menu_at $rows ${opts}` },
    { raw: '\u001b[3G\u276f\u001b[5GCopy\u001b[10Gto\u001b[13Gowner-b@example.com\u001b[33Gand\u001b[37Gcontinue\u001b[46Gnow', tcl: `hoai_menu_at $rows ${opts}` },
    { raw: '\u001b[5GChange\u001b[12Glogin', tcl: `hoai_menu_at $rows ${opts}` },
  ])
  assert.deepEqual(out, ['1', '2', '3', '1', '1', '2', '-1', '-1', '-1', '-1'])
})

/** Claude Code's way of repainting: only the cells that differ from the screen before, each run
 *  placed by an absolute cursor move (rows of text, one cell per character). */
function cellDiff(before: string[], after: string[]): string {
  let out = ''
  for (let i = 0; i < Math.max(before.length, after.length); i++) {
    const old = before[i] ?? ''
    const now = after[i] ?? ''
    let run = ''
    let at = -1
    for (let j = 0; j <= Math.max(old.length, now.length); j++) {
      const o = old[j] ?? ' '
      const w = now[j] ?? ' '
      if (j < Math.max(old.length, now.length) && o !== w) {
        if (at < 0) at = j
        run += w
      } else if (at >= 0) {
        out += `\u001b[${i + 1};${at + 1}H${run}`
        run = ''
        at = -1
      }
    }
  }
  return out
}
const ACCOUNT_ROWS = (sel: number, started = 'owner-a@example.com', logged = LOGIN, copyTo = LOGIN) => [
  '  This session belongs to another account',
  '',
  `  Started as    ${started}`,
  `  Logged in as  ${logged}`,
  '',
  ...['Exit Claude Code', 'Change login', `Copy to ${copyTo} and continue`, `Continue, and don't ask again for ${started}`].map((o, i) => (i === sel ? '  \u276f ' : '    ') + o),
  '',
  '  enter to confirm \u00b7 esc to cancel',
]
const COPY_ROWS = (sel: number, to = LOGIN) => [
  `  Copy this session to ${to}`,
  '',
  '  Continuing this conversation in a new account shares its history, including the files that Claude read, with',
  "  that account. Its organization's admins may be able to read it.",
  '',
  ...['Continue', 'Go back'].map((o, i) => (i === sel ? '  \u276f ' : '    ') + o),
  '',
  '  enter to confirm \u00b7 esc to cancel',
]
const fullPaint = (rows: string[]) => '\u001b[2J\u001b[H' + rows.join('\r\n') + '\r\n'

test('account rule: the confirm screen painted OVER the account screen, only its changed cells written, is read as it shows', async () => {
  if (!tclBin) return requireExpect()
  const over = fullPaint(ACCOUNT_ROWS(2)) + cellDiff(ACCOUNT_ROWS(2), COPY_ROWS(1))
  // the bytes alone never carry the heading as words: a cell the account screen already showed is skipped
  const words = cellDiff(ACCOUNT_ROWS(2), COPY_ROWS(1)).replace(/\u001b\[[0-9;]*H/g, ' ').replace(/ +/g, ' ')
  assert.doesNotMatch(words, /Copy this session to/)
  const other = fullPaint(ACCOUNT_ROWS(2)) + cellDiff(ACCOUNT_ROWS(2), COPY_ROWS(1, 'owner-c@example.com'))
  const out = await runAccountProcs([
    { raw: over, tcl: `lrange [hoai_account_plan copy $rows ${LOGIN} 1] 0 2` },
    { raw: over, tcl: `hoai_rows_from $rows {Copy this session to }` },
    { raw: other, tcl: `hoai_account_plan copy $rows ${LOGIN} 1` },
    // an arrow repainted as Claude Code does it, over the screen as shown
    { raw: over + cellDiff(COPY_ROWS(1), COPY_ROWS(0)), tcl: `lrange [hoai_account_plan copy $rows ${LOGIN} 1] 0 2` },
    // a screen painted again below an older paint of itself: its own rows are the last heading's
    { tcl: 'hoai_rows_from {{Copy this session to a} {\u276f Go back} {Copy this session to b} Continue} {Copy this session to }' },
  ])
  assert.deepEqual(out, [
    'answer 3 4',
    "{Copy this session to owner-b@example.com} {Continuing this conversation in a new account shares its history, including the files that Claude read, with} {that account. Its organization's admins may be able to read it.} Continue {\u276f Go back} {enter to confirm esc to cancel}",
    'refuse',
    'answer 3 3',
    '{Copy this session to b} Continue',
  ])
})

test('account rule: the confirm screen is answered only right after the account answer, for the same login, on its one row reading exactly Continue', async () => {
  if (!tclBin) return requireExpect()
  const confirm = paintsFile()['copy-confirm']!.screen
  const swap = (from: string, to: string) => {
    assert.ok(confirm.includes(from), from)
    return confirm.replace(from, to)
  }
  const out = await runAccountProcs([
    { raw: confirm, tcl: `lrange [hoai_account_plan copy $rows ${LOGIN} 1] 0 2` },
    // not right after this block answered the account screen: not a screen this rule knows
    { raw: confirm, tcl: `hoai_account_plan copy $rows ${LOGIN} 0` },
    // another login on this computer, or none known
    { raw: confirm, tcl: 'hoai_account_plan copy $rows owner-c@example.com 1' },
    { raw: confirm, tcl: 'hoai_account_plan copy $rows {} 1' },
    // the heading names another login
    { raw: swap('\u001b[24Gowner-b@example.com', '\u001b[24Gowner-c@example.com'), tcl: `hoai_account_plan copy $rows ${LOGIN} 1` },
    // no row that reads exactly Continue, or two of them
    { raw: swap('\u001b[5GContinue\r\r\n', '\u001b[5GContinue\u001b[14Gas\u001b[17Gowner-a@example.com\r\r\n'), tcl: `hoai_account_plan copy $rows ${LOGIN} 1` },
    { raw: swap('\u001b[5GContinue\r\r\n', '\u001b[5GContinue\r\r\n\u001b[5GContinue\r\r\n'), tcl: `hoai_account_plan copy $rows ${LOGIN} 1` },
    // the heading as a question is the same heading
    { raw: swap('\u001b[24Gowner-b@example.com', '\u001b[24Gowner-b@example.com?'), tcl: `lrange [hoai_account_plan copy $rows ${LOGIN} 1] 0 2` },
  ])
  // rows: 0 heading, 1 and 2 the warning, 3 Continue, 4 Go back (the marker), 5 the footer
  assert.deepEqual(out, ['answer 3 4', 'unknown', 'refuse', 'refuse', 'refuse', 'refuse', 'refuse', 'answer 3 4'])
})

test('account rule: the arrow moves toward the wanted row as read, and an unread marker moves the way each screen opens', async () => {
  if (!tclBin) return requireExpect()
  const out = await runAccountProcs([
    { tcl: 'hoai_menu_key account 0 2' },
    { tcl: 'hoai_menu_key account 3 2' },
    { tcl: 'hoai_menu_key account -1 2' },
    { tcl: 'hoai_menu_key copy 4 3' },
    { tcl: 'hoai_menu_key copy 2 3' },
    { tcl: 'hoai_menu_key copy -1 3' },
  ])
  // the account screen opens on Exit Claude Code, above Copy; the confirm screen opens below Continue
  assert.deepEqual(out, ['down', 'up', 'down', 'up', 'down', 'up'])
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
 * (`diff`), or whole (`full`). The first screen is always painted whole, on a cleared screen.
 */
type Flow = {
  login?: string
  mode?: 'diff' | 'full'
  arrows?: boolean
  started?: string
  logged?: string
  copyTo?: string
  confirmTo?: string
  first?: 'account' | 'copy' | 'channels' | 'paint'
  paint?: string
  late?: number
  startSel?: number
}
type FlowRun = { outcome: string; answered: string; keys: string; pressed: string[]; screen: string; why: string }

const SIM_TCL = String.raw`
foreach c {expect send exp_continue sleep} { if {[llength [info commands $c]]} { rename $c {} } }
catch {log_user 0}
rename clock sim_clock
set sim_now 0
proc clock {sub args} {
  if {$sub eq "seconds"} { return $::sim_now }
  return [sim_clock $sub {*}$args]
}
proc sleep {n} { set ::sim_now [expr {$::sim_now + int(ceil($n))}] }
set sim_out {}
set sim_buf ""
set sim_keys ""
set sim_pressed {}
set sim_shown {}
proc sim_emit {text {after 0}} {
  set t [expr {$::sim_now + $after}]
  if {[llength $::sim_out] && [lindex $::sim_out end 0] > $t} { set t [lindex $::sim_out end 0] }
  lappend ::sim_out [list $t $text]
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
proc sim_options {} {
  switch -- $::sim_state {
    account { return [list "Exit Claude Code" "Change login" "Copy to $::sim_copyto and continue" "Continue, and don't ask again for $::sim_started"] }
    copy { return {Continue {Go back}} }
  }
  return {}
}
proc sim_rows {} {
  if {$::sim_state eq "live"} { return [list "  > " "" "  \u23f5\u23f5 bypass permissions on (shift+tab to cycle)"] }
  if {$::sim_state eq "account"} {
    set rows [list "  This session belongs to another account" "" "  Started as    $::sim_started" "  Logged in as  $::sim_logged" ""]
  } else {
    set rows [list "  Copy this session to $::sim_confirm_to" "" "  Continuing this conversation in a new account shares its history, including the files that Claude read, with" "  that account. Its organization's admins may be able to read it." ""]
  }
  set i 0
  foreach o [sim_options] {
    lappend rows [expr {$i == $::sim_sel ? "  \u276f $o" : "    $o"}]
    incr i
  }
  lappend rows "" "  enter to confirm \u00b7 esc to cancel"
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
  set n [llength [sim_options]]
  if {$k eq "\x1b\[B" || $k eq "\x1b\[A"} {
    if {!$::sim_arrows || !$n} { return }
    if {$k eq "\x1b\[B" && $::sim_sel < $n - 1} { incr ::sim_sel }
    if {$k eq "\x1b\[A" && $::sim_sel > 0} { incr ::sim_sel -1 }
    sim_paint [sim_rows]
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
    sim_paint [sim_rows]
    return
  }
  if {$::sim_state eq "copy" && $o eq "Continue"} {
    set ::sim_state live
    sim_paint [sim_rows] 0 full
    return
  }
  set ::sim_state ""
}
proc exp_continue {args} { return -code continue }
proc send {args} {
  set k [lindex $args end]
  binary scan [encoding convertto utf-8 $k] H* hex
  append ::sim_keys $hex
  sim_key $k
}
proc expect {args} {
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
      if {[llength $::sim_out] && [lindex $::sim_out 0 0] <= $::sim_now + $to} {
        if {[lindex $::sim_out 0 0] > $::sim_now} { set ::sim_now [lindex $::sim_out 0 0] }
        append ::sim_buf [lindex $::sim_out 0 1]
        set ::sim_out [lrange $::sim_out 1 end]
        continue
      }
      set ::sim_now [expr {$::sim_now + $to}]
      set act $tact
    }
    set code [catch {uplevel 1 $act} res]
    if {$code == 4} { continue }
    if {$code == 2} { return -code return $res }
    if {$code == 1} { return -code error $res }
    return $res
  }
}
`

function runFlow(flow: Flow): Promise<FlowRun> {
  const dir = scratchDir('hoai-gate-flow-')
  const from = block.indexOf('set timeout 12\n')
  assert.ok(from > 0, 'the block body is where this test cuts it')
  const first = flow.first ?? 'account'
  const paint = join(dir, 'first.txt')
  writeFileSync(paint, first === 'channels' ? paintsFile()['channels-2.1.341']!.screen : flow.paint ?? '')
  const word = (v: string) => `{${v}}`
  const out = join(dir, 'out.txt')
  const lines = [
    SIM_TCL,
    `set sim_mode ${flow.mode ?? 'diff'}`,
    `set sim_arrows ${flow.arrows === false ? 0 : 1}`,
    `set sim_started ${word(flow.started ?? 'owner-a@example.com')}`,
    `set sim_logged ${word(flow.logged ?? LOGIN)}`,
    `set sim_copyto ${word(flow.copyTo ?? flow.logged ?? LOGIN)}`,
    `set sim_confirm_to ${word(flow.confirmTo ?? flow.copyTo ?? flow.logged ?? LOGIN)}`,
    `set sim_start_sel ${flow.startSel ?? 0}`,
    `set sim_late ${flow.late ?? 0}`,
    `set sim_state ${first}`,
    `set f [open {${paint}}]`,
    'fconfigure $f -encoding utf-8 -translation lf',
    'set sim_first_paint [read $f]',
    'close $f',
    'if {$sim_state eq "channels" || $sim_state eq "paint"} { sim_emit $sim_first_paint } else { set sim_sel [expr {$sim_state eq "copy" ? 1 : $sim_start_sel}]; sim_paint [sim_rows] $sim_late full }',
    ...(flow.login !== undefined ? [`set hoai_login_email ${word(flow.login)}`] : []),
    block.slice(from),
    'if {$hoai_outcome eq "no-live-marker" || [string match "gate-*" $hoai_outcome]} { hoai_wait_unanswered 60 }',
    `set out [open {${out}} w]`,
    'fconfigure $out -encoding utf-8 -translation lf',
    'puts $out $hoai_outcome',
    'puts $out $hoai_answered',
    'puts $out $sim_keys',
    'puts $out [join $sim_pressed |]',
    'puts $out $hoai_screen',
    'puts $out [expr {[info exists hoai_why] ? $hoai_why : ""}]',
    'close $out',
  ]
  const script = join(dir, 'flow.tcl')
  writeFileSync(script, lines.join('\n'))
  return new Promise((resolve, reject) => {
    const child = spawn(tclBin!, expectBin ? ['-f', script] : [script], { stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    child.stderr.on('data', (d) => (err += d))
    child.on('error', reject)
    child.on('exit', (status) => {
      try {
        assert.equal(status, 0, `${tclBin} exited ${status}: ${err}`)
        const [outcome, answered, keys, pressed, screen, why] = readFileSync(out, 'utf8').split('\n')
        resolve({ outcome: outcome!, answered: answered!, keys: keys!, pressed: pressed ? pressed.split('|') : [], screen: screen!, why: why! })
      } catch (e) {
        reject(e)
      }
    })
  })
}

const D = '1b5b42'
const U = '1b5b41'
const E = '0d'
const COPY_B = 'Copy to owner-b@example.com and continue'

test('account flow: the screen naming the login this computer uses now gets Copy to it, then Continue, read off the screen as shown, and goes live', async () => {
  if (!tclBin) return requireExpect()
  const [diff, full, onDontAsk] = await Promise.all([
    runFlow({ login: LOGIN, mode: 'diff' }),
    runFlow({ login: LOGIN, mode: 'full' }),
    runFlow({ login: LOGIN, mode: 'diff', startSel: 3 }),
  ])
  for (const run of [diff, full]) {
    assert.deepEqual([run.outcome, run.answered, run.keys, run.pressed], ['live', 'account copy', D + D + E + U + E, [COPY_B, 'Continue']])
  }
  assert.deepEqual([onDontAsk.outcome, onDontAsk.answered, onDontAsk.keys, onDontAsk.pressed], ['live', 'account copy', U + E + U + E, [COPY_B, 'Continue']])
})

test('account flow: another login on this computer now, or none known, or the old words: not one key, and the screen is named and held', async () => {
  if (!tclBin) return requireExpect()
  const runs = await Promise.all([
    runFlow({ login: 'owner-c@example.com' }),
    runFlow({}),
    runFlow({ login: LOGIN, logged: 'owner-c@example.com', copyTo: LOGIN }),
    runFlow({ login: LOGIN, first: 'paint', paint: paintsFile()['account-gate']!.screen }),
  ])
  for (const run of runs) {
    assert.deepEqual([run.outcome, run.why, run.answered, run.keys, run.pressed], ['gate-unreadable:account', 'gate-refused:account', '', '', []])
  }
  assert.match(runs[0]!.screen, /^This session belongs to another account Started as owner-a@example\.com Logged in as owner-b@example\.com /)
  assert.match(runs[3]!.screen, /^Started as another account /)
})

test('account flow: a confirm screen naming another login is refused after Copy, named as it shows; one the block did not lead to gets nothing', async () => {
  if (!tclBin) return requireExpect()
  const [other, alone] = await Promise.all([runFlow({ login: LOGIN, confirmTo: 'owner-c@example.com' }), runFlow({ login: LOGIN, first: 'copy' })])
  assert.deepEqual([other.outcome, other.why, other.answered, other.keys, other.pressed], ['gate-unreadable:copy', 'gate-refused:copy', 'account', D + D + E, [COPY_B]])
  assert.match(other.screen, /^Copy this session to owner-c@example\.com Continuing this conversation /)
  assert.deepEqual([alone.outcome, alone.why, alone.answered, alone.keys, alone.pressed], ['gate-unreadable:unknown', 'gate-unrecognised', '', '', []])
})

test('account flow: arrows the screen does not follow get no Enter: four, then a named stop', async () => {
  if (!tclBin) return requireExpect()
  const run = await runFlow({ login: LOGIN, arrows: false })
  assert.deepEqual([run.outcome, run.why, run.answered, run.keys, run.pressed], ['gate-unreadable:account', 'gate-selection-stuck:account', 'account', D + D + D + D, []])
})

test('account flow: Copy that goes straight to the live session is live, with no confirm screen to answer', async () => {
  if (!tclBin) return requireExpect()
  const run = await runFlow({ login: LOGIN, confirmTo: '' })
  assert.deepEqual([run.outcome, run.answered, run.keys, run.pressed], ['live', 'account', D + D + E, [COPY_B]])
})

test('account flow: an account screen painted after the block stopped waiting (a slow resume after a reboot) gets the same rule in the supervised wait', async () => {
  if (!tclBin) return requireExpect()
  const [mine, other] = await Promise.all([
    runFlow({ login: LOGIN, first: 'channels', late: 30 }),
    runFlow({ login: 'owner-c@example.com', first: 'channels', late: 30 }),
  ])
  assert.equal(mine.pressed[0], 'channels')
  assert.equal(mine.outcome, 'live')
  assert.equal(mine.answered, 'channels account copy')
  assert.ok(mine.keys.endsWith(D + D + E + U + E), mine.keys)
  assert.deepEqual(mine.pressed.slice(1), [COPY_B, 'Continue'])
  assert.deepEqual([other.outcome, other.why, other.answered, other.pressed], ['gate-unreadable:account', 'gate-refused:account', 'channels', ['channels']])
})

// -- the account screen under a real expect: the keys that go out ------------------------------

const DOWN = '1b5b42'
const UP = '1b5b41'

test('account rule: the account screen naming the login this computer uses now gets Copy to that login, then Continue on the confirm screen, and the session goes live', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const [fromExit, fromDontAsk] = await Promise.all([runBlock('account-copy', { login: LOGIN }), runBlock('account-on-dontask', { login: LOGIN })])
  // the marker starts on Exit Claude Code: Down, Down, Enter; then Up to Continue, Enter
  assert.deepEqual([fromExit.outcome, fromExit.answered, fromExit.keys], ['live', 'account copy', DOWN + DOWN + ENTER + UP + ENTER])
  // the marker starts on "don't ask again", below Copy: Up, never Enter there
  assert.deepEqual([fromDontAsk.outcome, fromDontAsk.answered, fromDontAsk.keys], ['live', 'account copy', UP + ENTER + UP + ENTER])
})

test('account rule: another login on this computer now, or none known, gets NOT ONE key, and the screen is refused with its words', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const [other, none] = await Promise.all([runBlock('account-copy', { login: 'owner-c@example.com' }), runBlock('account-copy')])
  for (const run of [other, none]) {
    assert.equal(run.outcome, 'gate-refused:account')
    assert.equal(run.answered, '')
    assert.equal(run.keys, NOTHING)
    assert.match(run.screen, /This session belongs to another account Started as owner-a@example\.com Logged in as owner-b@example\.com /)
  }
})

test('account rule: a confirm screen the block did not lead to gets nothing, and one naming another login is refused after the account keys', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const [alone, other] = await Promise.all([runBlock('copy', { login: LOGIN }), runBlock('account-copy-other', { login: LOGIN })])
  assert.deepEqual([alone.outcome, alone.answered, alone.keys], ['gate-unrecognised', '', NOTHING])
  assert.deepEqual([other.outcome, other.answered, other.keys], ['gate-refused:copy', 'account', DOWN + DOWN + ENTER])
  assert.match(other.screen, /Copy this session to owner-c@example\.com /)
})

test('account rule: on the recorded paint, an arrow whose repaint cannot be read gets no Enter: at most four arrows, then it stops named', SLOW, async () => {
  if (!expectBin) return requireExpect()
  // The recorded paint's simulator writes nothing after an arrow, so the row under the marker is
  // never read again: four arrows (which choose nothing), then gate-selection-stuck, and no Enter.
  const run = await runBlock('paint:account-2.1.348', { login: LOGIN })
  assert.deepEqual([run.outcome, run.answered, run.keys], ['gate-selection-stuck:account', 'account', DOWN + DOWN + DOWN + DOWN])
})
