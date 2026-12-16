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
import { expectBin } from './helpers/gate-expect'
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
  assert.equal((inside.match(/\bsend\b/g) ?? []).length, 3, 'exactly the Down, the Enter and the wanted option\'s number')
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
let PAINT = String(mode).startsWith('paint:') ? JSON.parse(fs.readFileSync(paintFile, 'utf8')).paints[mode.slice(6)] : null
const M = '\\u276f'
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
}
if (mode === 'dies') process.exit(0)
// a claude too old for the launch flag: it prints this and exits 1 at once (board row 84296679)
if (mode === 'rejects-flag') { process.stdout.write("error: unknown option '--dangerously-load-development-channels'\\r\\n"); process.exit(1) }
const LIVE = '\\r\\n\\x1b[3G\\x1b[6Gbypass\\x1b[13Gpermissions\\x1b[25Gon\\r\\n'
const gate = GATES[mode]
let sel = 0, downs = 0, got = Buffer.alloc(0)
const lines = () => gate.opts.map((o, i) => ' ' + (i === sel ? M : ' ') + ' ' + o).join('\\r\\n')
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
    if (mode !== 'trust-no-repaint') process.stdout.write('\\x1b[2A' + lines() + '\\r\\n')
    // a VISIBLE reset: the marker goes back to the declining option once, with no key pressed
    if (mode === 'trust-reset' && downs === 1) setTimeout(() => { sel = 0; process.stdout.write('\\x1b[2A' + lines() + '\\r\\n') }, 300)
  }
  if (text.includes('\\r')) {
    enters += 1
    // the SAME gate painted again after it was answered: the block must not answer it twice
    if (mode === 'trust-twice' && enters === 1) { sel = 0; setTimeout(() => process.stdout.write(gate.head + '\\r\\n' + lines() + '\\r\\n Enter to confirm\\r\\n'), 200); return }
    if (gate && sel === gate.want) setTimeout(() => process.stdout.write(LIVE), gate.liveMs ?? 200)
    else setTimeout(() => process.exit(0), 100)
  }
})
if (gate) process.stdout.write(gate.head + '\\r\\n' + lines() + '\\r\\n' + (gate.foot ?? ' Enter to confirm') + '\\r\\n')
// a resumed transcript that SAYS confirm, then a perfectly healthy live footer a moment later
if (mode === 'resumed-transcript') { process.stdout.write('> Can you confirm the booking for Friday? Press Enter to confirm it.\\r\\n'); setTimeout(() => process.stdout.write(LIVE), 400) }
// signed IN, with a tip line that merely mentions /login
if (mode === 'login-tip') setTimeout(() => process.stdout.write(LIVE + ' Tip: run /login to switch accounts\\r\\n'), 200)
// ACCTLOOP1: the account refusals of Claude Code 2.1.347 as a start up screen (no footer, no choices): it stays, or claude goes
const REFUSED = {
  switched: 'This session belongs to another account, so nothing was sent. Send a message to choose which account to use.',
  options: 'This session belongs to another account. Send a message to see your options.',
  finish: 'Restart Claude Code to finish signing in.',
  signin: "Nothing was sent: this session can't continue on your current sign-in. To continue it here, sign in again with the account or API key it began with.",
}
const refusedAs = /^refused-(exits-)?(.+)$/.exec(mode)
if (refusedAs) {
  // painted as the TUI paints words: a cursor move where a space would be
  process.stdout.write('\\x1b[2J\\x1b[H' + REFUSED[refusedAs[2]].split(' ').join('\\x1b[1C') + '\\r\\n')
  if (refusedAs[1]) setTimeout(() => process.exit(1), 300)
}
// a healthy session whose old conversation shows the refusal, its live footer torn across two writes
if (mode === 'quotes-refusal') { process.stdout.write('  ' + REFUSED.switched + '\\r\\n'); setTimeout(() => process.stdout.write('\\x1b[6Gbypass\\x1b[13Gpermi'), 300); setTimeout(() => process.stdout.write('ssions\\x1b[25Gon\\r\\n'), 900) }
if (mode === 'signed-out') setTimeout(() => process.stdout.write(LIVE + '\\x1b[53GNot\\x1b[57Glogged\\x1b[64Gin\\x1b[69GRun\\x1b[73G/login\\r\\n'), 200)
// a screen the block will not answer: say what was SENT (nothing, if the rule holds) once it has had its chance
let paintDone = false
function paintKeys(text) {
  for (const ch of text) {
    const what = /[0-9]/.test(ch) ? PAINT.digits[ch] : ch === '\\r' ? PAINT.enter : null
    if (!what || paintDone) continue
    // 'typed' is a key that reached a live REPL as text: recorded, nothing happens on screen
    // this screen is answered and the CLI paints the next one: keys from here on are sent to THAT screen
    if (what === 'next') { PAINT = JSON.parse(fs.readFileSync(paintFile, 'utf8')).paints[PAINT.next]; setTimeout(() => process.stdout.write(PAINT.screen), 200); return }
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
  { recordsKeys = true, quoted = false }: { recordsKeys?: boolean; quoted?: boolean } = {},
): Promise<{ outcome: string; answered: string; screen: string; keys: string; why: string }> {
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
      ...(quoted ? ['set hoai_account_quoted 1'] : []),
      `spawn {${process.execPath}} {${sim}} {${mode}} {${keyFile}} {${paintsPath}}`,
      `source {${blockCopy}}`,
      `set f [open {${statusFile}} w]`,
      'puts $f "$hoai_outcome|$hoai_answered|$hoai_screen"',
      'close $f',
      `set f [open {${statusFile}.why} w]`,
      'catch { puts $f $hoai_why }',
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
        const why = readFileSync(`${statusFile}.why`, 'utf8').trim()
        resolve({ outcome, answered, screen, why, keys: recordsKeys ? readFileSync(keyFile, 'utf8') : '' })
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

test('recorded words: the "Started as another account" screen is NEVER answered, with or without a footer, and is named with its words', SLOW, async () => {
  if (!expectBin) return requireExpect()
  // Choosing "Copy to <email> and continue" shares this session's history with another login,
  // and no paint of this screen was ever recorded, so no key can be derived from a read screen.
  // The rule (gatefix1): never answered by the block, not even for the same owner; it is named.
  const [withFooter, noFooter] = await Promise.all([runBlock('paint:account-gate'), runBlock('paint:account-gate-no-footer')])
  for (const run of [withFooter, noFooter]) {
    assert.equal(run.outcome, 'gate-refused:account')
    assert.equal(run.answered, '')
    assert.equal(run.keys, NOTHING)
    assert.match(run.screen, /Started as another account Logged in as owner-b@example\.com .*Copy to owner-b@example\.com and continue/)
  }
})

// -- ACCTLOOP1: the account refusals of Claude Code 2.1.347 ---------------------------------------

test('the 2.1.347 words: "This session belongs to another account" and its neighbours are the account case, and NOT ONE byte is sent', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const screens = { switched: /^This session belongs to another account, so nothing was sent\./, options: /^This session belongs to another account\. Send/, finish: /^Restart Claude Code to finish signing in\./, signin: /^Nothing was sent: this session can't continue on your current sign-in\./ }
  const runs = await Promise.all(Object.entries(screens).map(async ([name, words]) => ({ name, words, run: await runBlock(`refused-${name}`) })))
  for (const { name, words, run } of runs) {
    // ACCTLOOP2: "Restart Claude Code to finish signing in." does not say whose session it is, so it has its own name.
    assert.deepEqual([run.outcome, run.answered, run.keys], [`gate-refused:${name === 'finish' ? 'unfinished' : 'account'}`, '', NOTHING], name)
    assert.match(run.screen, words, name)
  }
})

test('the real 2.1.348 screen, right after the development channels gate: the gate gets its one Enter, the account screen gets nothing, and it is named with its words', SLOW, async () => {
  if (!expectBin) return requireExpect()
  // A live agent's agent.log said gate-unrecognised (answered=[channels]) here, so nothing knew it was the account.
  const run = await runBlock('paint:channels-then-account-2.1.348')
  assert.equal(run.outcome, 'gate-refused:account')
  assert.equal(run.answered, 'channels')
  assert.equal(run.keys, '0d', 'the Enter of the channels gate and not one byte more')
  assert.match(
    run.screen,
    /This session belongs to another account Started as owner-a@example\.com Logged in as owner-b@example\.com .*Exit Claude Code Change login Copy to owner-b@example\.com and continue Continue, and don't ask again for owner-a@example\.com/,
  )
})

test('the 2.1.347 words, and then claude exits: the launch says it exited, with the words, and why', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const run = await runBlock('refused-exits-switched', { recordsKeys: false })
  assert.equal(run.outcome, 'exited-during-startup')
  assert.match(run.screen, /^This session belongs to another account, so nothing was sent\./)
  assert.equal(run.why, 'gate-refused:account')
})

test('a healthy session whose old conversation shows the refusal is live, even when its footer comes in two pieces', SLOW, async () => {
  if (!expectBin) return requireExpect()
  const run = await runBlock('quotes-refusal')
  assert.deepEqual([run.outcome, run.answered, run.keys], ['live', '', NOTHING])
})

test('ACCTLOOP2: when the resumed conversation quotes the refusals, the words alone are no screen, and the real 2.1.348 screen still is', SLOW, async () => {
  if (!expectBin) return requireExpect()
  // No live footer follows here, as under a Claude Code whose footer the block does not know: that claude was ended.
  const [switched, finish, real, older] = await Promise.all([
    runBlock('refused-switched', { quoted: true }),
    runBlock('refused-finish', { quoted: true }),
    runBlock('paint:channels-then-account-2.1.348', { quoted: true }),
    runBlock('paint:account-gate', { quoted: true }),
  ])
  assert.deepEqual([switched.outcome, switched.keys], ['no-live-marker', NOTHING])
  assert.deepEqual([finish.outcome, finish.keys], ['no-live-marker', NOTHING])
  assert.deepEqual([real.outcome, real.keys], ['gate-refused:account', ENTER], 'the Enter of the channels gate only')
  assert.deepEqual([older.outcome, older.keys], ['gate-refused:account', NOTHING])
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
  for (const [gate, words] of [['account', 'hoai_account_words'], ['unfinished', 'hoai_unfinished_words'], ['login', 'hoai_login_words'], ['theme', 'hoai_theme_words']]) {
    assert.match(code, new RegExp(`-re "\\$\\{${words}\\}\\.\\*"\\s+\\{ hoai_refuse ${gate}\\s+\\$expect_out\\(0,string\\) \\}`), gate)
  }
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
