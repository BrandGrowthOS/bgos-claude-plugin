/**
 * The always-on supervisor's startup gates, as the service RUNS them since
 * supervisor generation 2 (design section 4).
 *
 * WHAT WAS MEASURED ON 2026-09-21 (Claude Code 2.1.278). The shipped run.expect,
 * run on a folder whose trust seed had missed, saw "confirm", pressed Enter on
 * "No, exit", and ended: exit code 0 after 2 seconds, no trust written, not one
 * line saying why. launchd restarted it forever, run.sh's WEDGED line guessed
 * "Likely auth", and the app told the owner to go and sign in.
 *
 * Generation 1 fixed that inside a run.expect that bin/bgos-agent generated.
 * Generation 2 removes run.expect: run.sh starts hoai with HOAI_SUPERVISED=1,
 * and hoai builds the script from the SAME shared lib/gate-block.tcl with the
 * supervised tail (bin/hoai-core.mjs buildGateAutoAcceptExpect). So the
 * invariants these tests pinned against run.expect are pinned here against
 * that script, run for real under expect against a simulator: the trust gate
 * is ACCEPTED and the session HELD, a launch that lost the startup race is
 * named and the next one (with run.sh's fail count) wins, and a screen nobody
 * can answer, an exit during startup and a signed-out claude are each a named
 * exit with the reason in launch-status. Where bash or expect is missing they
 * SKIP with the reason (expect never exists on Windows); CI turns a missing
 * tool into a failure.
 *
 * Run: npm test, or npx tsx --test test/bgos-agent.gate.test.ts
 */
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'

import {
  EXIT_SUPERVISED_GATE,
  EXIT_SUPERVISED_SIGNED_OUT,
  EXIT_SUPERVISED_STARTUP_EXIT,
  buildGateAutoAcceptExpect,
  readGateBlock,
} from '../bin/hoai-core.mjs'
import { expectBin } from './helpers/gate-expect'
import { scratchDir } from './helpers/scratch-dirs'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const agentSource = readFileSync(join(repoRoot, 'bin', 'bgos-agent'), 'utf8')
const SLOW = { timeout: 90_000 }

function expectOrSkip(t: TestContext): boolean {
  if (expectBin) return true
  assert.notEqual(process.env.HOAI_REQUIRE_EXPECT, '1', 'HOAI_REQUIRE_EXPECT=1 but expect is missing')
  t.skip(
    process.platform === 'win32'
      ? 'expect does not exist on Windows, where the supervisor is the logon task running hoai --keep-alive'
      : 'expect is not installed on this machine',
  )
  return false
}

const SIMULATOR = `
// SIMULATION, not Claude Code. Mode comes from HOAI_SIM_MODE because the script owns the argv.
// It repaints the selection marker on every Down the way the real TUI does, and goes live only
// if Enter lands on the wanted option; otherwise it leaves, as the real CLI does.
const M = '\\u276f'
const mode = process.env.HOAI_SIM_MODE
const born = Date.now()
// Its own pid, so a test can tell that THIS claude was ended (gatefix1: by its recorded pid).
if (process.env.HOAI_SIM_PIDFILE) require('node:fs').writeFileSync(process.env.HOAI_SIM_PIDFILE, String(process.pid))
const GATES = {
  trust: { head: 'Quick safety check: Is this a project you trust?', opts: ['No, exit', 'Yes, I trust this folder'], want: 1 },
  // MEASURED on the real CLI: a key that arrives before claude has finished initialising is
  // PAINTED and not honoured. Here "finished" is 2.5 s after the paint, to stand in for a loaded Mac.
  'slow-init': { head: 'Quick safety check: Is this a project you trust?', opts: ['No, exit', 'Yes, I trust this folder'], want: 1, deafMs: 2500 },
  unknown: { head: 'Claude Code would like to enable shiny new telemetry.', opts: ['Decline', 'Allow'], want: -1 },
  account: { head: 'Started as another account\\r\\n Logged in as owner-b@example.com', opts: ['1. Exit Claude Code', '2. Change login', '3. Copy to owner-b@example.com and continue'], want: -1 },
  // gatefix2: the dev channels warning, numbered, the wanted option first (as 2.1.341 paints it).
  channels: { head: 'WARNING: Loading development channels\\r\\n is for local channel development only.', opts: ['1. I am using this for local development', '2. Exit'], want: 0 },
}
if (mode === 'dies') process.exit(0)
const LIVE = '\\r\\n\\x1b[6Gbypass\\x1b[13Gpermissions\\x1b[25Gon\\r\\n'
// ignore-key: the channels gate, and every key is IGNORED, with no repaint and never a live footer
// (the early key race: a key landing on a UI instance that is then replaced; review rvgatefix1
// finding 1). slow-live: the key is honoured, but the live footer only follows 17 s later, past
// the block's own 12 s. no-marker: the channels gate painted with no selection marker, which was never
// recorded: the block sends nothing.
// gatefix3 (review rvgatefix2): slow-paint paints the channels gate 15 s after start (a cold start
// after a reboot); live-reworded honours the key and goes live with a footer that carries none of
// today's live words; screen-after-key honours the key and paints an update notice instead.
// paint:<name> and late:<name> paint a RECORDED screen (test/fixtures/gate-paints.json) at once,
// or 14 s after start.
// gatefix4 (review rvgatefix3): made:<name> paints a MADE start up screen with no footer at once
// (login-reworded: the recorded 2.1.346 login screen with its heading reworded; menu: a plain
// numbered menu; old-chat-priced: the question about an old chat with a price in its words), and
// menu-after-key paints that menu after the dev channels key. slow-paint-init
// and slow-paint-title are slow-paint whose first bytes are escapes that are not CSI: the init
// real 2.1.346 writes before its first screen (save cursor, scroll region, restore cursor, show
// cursor), or a window title ended by ST and a tmux passthrough.
// gatefix5 (review rvgatefix4 finding 1): menu-after-key-wrapped paints that menu after the key
// with a tmux passthrough before it and a window title ended by ST after it.
const ignores = mode === 'ignore-key' || mode === 'no-marker'
const CHANNELS_MODES = ['slow-live', 'slow-paint', 'live-reworded', 'screen-after-key', 'menu-after-key', 'menu-after-key-wrapped', 'slow-paint-init', 'slow-paint-title']
const gate = GATES[mode] ?? (ignores || CHANNELS_MODES.includes(mode) ? GATES.channels : undefined)
const LIVE_REWORDED = '\\x1b[2J\\x1b[H Claude Code\\r\\n \\u276f \\r\\n  \\u23f5\\u23f5 skip permissions mode (shift+tab to cycle)\\r\\n'
const UPDATED = "\\x1b[2J\\x1b[H Claude Code has been updated to 2.2.0\\r\\n What's new: faster start up\\r\\n Press Enter to continue\\r\\n"
const MENU = '\\x1b[2J\\x1b[H Claude Code needs one choice before it starts\\r\\n\\r\\n\\x1b[2G' + M + '\\x1b[4G1. Keep the old settings\\r\\n\\x1b[4G2. Start from new settings\\r\\n'
const PRICED = '\\x1b[2J\\x1b[H Resume this conversation?\\r\\n\\r\\n This conversation has been inactive for 3d and is 21k tokens long.\\r\\n Resuming it will be billed as extra usage, about $4.\\r\\n\\r\\n ' + M + ' 1. Resume\\r\\n   2. Start a new conversation\\r\\n\\r\\n enter to confirm \\u00b7 esc to resume\\r\\n'
const WRAPPED_MENU = '\\x1bPtmux;\\x1b\\x1b]0;claude\\x07\\x1b\\\\' + MENU + '\\x1b]0;claude\\x1b\\\\'
// update: the update notice is the first screen of the launch
if (mode === 'update') process.stdout.write(UPDATED)
if (mode === 'slow-paint-init') process.stdout.write('\\x1b7\\x1b[r\\x1b8\\x1b[?25h')
if (mode === 'slow-paint-title') process.stdout.write('\\x1b]0;claude\\x1b\\\\\\x1bPtmux;\\x1b\\x1b]0;claude\\x07\\x1b\\\\\\x1b(B\\x1b=')
const recorded = /^(paint|late|made):(.+)$/.exec(String(mode))
// A recorded screen with its keys (enterAt, gate-paints.json trust-*): each Down writes the next recorded
// repaint, Enter does what it did with the marker on that row, and Enter on the wanted row writes what
// followed it, then the notice that it is signed out, at their recorded times. A recorded start with a
// notice (signed-out-*) writes it as long after the screen as it came after the live footer.
let fixture = null, row = 0, entered = false
if (recorded) {
  const paints = JSON.parse(require('node:fs').readFileSync(process.env.HOAI_SIM_PAINTS, 'utf8')).paints
  const made = { 'login-reworded': () => paints['login-2.1.346'].screen.replace('Select login method:', 'Choose how to sign in:'), menu: () => MENU, 'old-chat-priced': () => PRICED }
  if (recorded[1] !== 'made') fixture = paints[recorded[2]]
  const screen = recorded[1] === 'made' ? made[recorded[2]]() : fixture.screen
  setTimeout(() => process.stdout.write(screen), recorded[1] === 'late' ? 14000 : 0)
  if (fixture?.notice && !fixture.enterAt) setTimeout(() => process.stdout.write(fixture.notice), fixture.noticeAfterLiveMs)
}
const mark = mode === 'no-marker' ? ' ' : M
let shown = 0, real = 0
const lines = () => gate.opts.map((o, i) => ' ' + (i === shown ? mark : ' ') + ' ' + o).join('\\r\\n')
if (process.stdin.isTTY) process.stdin.setRawMode(true)
process.stdin.on('data', (d) => {
  // Every byte it was sent, so a test can say exactly which keys went out.
  if (process.env.HOAI_SIM_KEYS) require('node:fs').appendFileSync(process.env.HOAI_SIM_KEYS, d.toString('hex'))
  if (ignores) return
  const text = d.toString('latin1')
  if (fixture?.enterAt) {
    if (entered) return
    if (text.includes('\\x1b[B') && row < fixture.down.length) process.stdout.write(fixture.down[row++])
    if (!text.includes('\\r')) return
    entered = true
    if (fixture.enterAt[row] !== 'live') return void setTimeout(() => process.exit(0), 100)
    setTimeout(() => process.stdout.write(fixture.live), fixture.liveAfterEnterMs)
    setTimeout(() => process.stdout.write(fixture.notice), fixture.liveAfterEnterMs + fixture.noticeAfterLiveMs)
    return
  }
  if (gate && text.includes('\\x1b[B')) {
    shown = (shown + 1) % gate.opts.length
    if (!gate.deafMs || Date.now() - born > gate.deafMs) real = shown
    // back over the options and the footer under them, as a terminal shows it
    process.stdout.write('\\x1b[' + (gate.opts.length + 1) + 'A' + lines() + '\\r\\n Enter to confirm\\r\\n')
  }
  if (text.includes('\\r')) {
    const next = mode === 'live-reworded' ? LIVE_REWORDED : mode === 'screen-after-key' ? UPDATED : mode === 'menu-after-key' ? MENU : mode === 'menu-after-key-wrapped' ? WRAPPED_MENU : LIVE
    if (gate && real === gate.want) setTimeout(() => process.stdout.write(next), mode === 'slow-live' ? 17000 : 200)
    else setTimeout(() => process.exit(0), 100)
  }
})
if (gate) setTimeout(() => process.stdout.write(gate.head + '\\r\\n' + lines() + '\\r\\n Enter to confirm\\r\\n'), String(mode).startsWith('slow-paint') ? 15000 : 0)
// a session that never paints a live footer NOR any startup footer (a lane in dontAsk mode has no bypass footer)
if (mode === 'silent') process.stdout.write('Welcome back\\r\\n')
if (mode === 'signed-out') setTimeout(() => process.stdout.write(LIVE + '\\x1b[53GNot\\x1b[57Glogged\\x1b[64Gin\\x1b[69GRun\\x1b[73G/login\\r\\n'), 200)
// a live session ends when the test is done with it, well past the block's 3 s sign-in check
// (and, for the two gatefix2 modes, well past the block's 12 s and the wait after it)
const LIFE = { 'slow-live': 34000, 'slow-paint': 30000, 'slow-paint-init': 30000, 'slow-paint-title': 30000, 'live-reworded': 25000, 'screen-after-key': 45000, 'menu-after-key': 45000, 'menu-after-key-wrapped': 45000, update: 45000, account: 45000 }
setTimeout(() => process.exit(0), ignores || recorded ? 45000 : LIFE[mode] ?? 14000)
// a claude that ends sooner, at a test's own time
if (process.env.HOAI_SIM_END_MS) setTimeout(() => process.exit(0), Number(process.env.HOAI_SIM_END_MS))
`

/** The supervised script hoai would spawn, with the simulator standing in for claude. */
function generate(
  failcount?: number,
  {
    gateTries,
    gateWaitSeconds = 2,
    firstPaintWait,
    signedOutWaitSeconds = 3,
    termCols,
    workdir,
    terminal = false,
  }: { gateTries?: number; gateWaitSeconds?: number; firstPaintWait?: number; signedOutWaitSeconds?: number; termCols?: number; workdir?: string; terminal?: boolean } = {},
): { dir: string; script: string } {
  const root = scratchDir('hoai-agent-gate-')
  const dir = join(root, 'state')
  mkdirSync(dir)
  if (failcount !== undefined) writeFileSync(join(dir, 'failcount'), `${failcount}\n`)
  if (gateTries !== undefined) writeFileSync(join(dir, 'gate-unanswered'), `${gateTries}\n`)
  const simJs = join(root, 'sim.cjs')
  writeFileSync(simJs, SIMULATOR)
  // A two line sh wrapper, not a shebang: a shebang cannot carry a runtime path with a space in it.
  const sim = join(root, 'fake-claude')
  writeFileSync(sim, `#!/bin/sh\nexec "${process.execPath}" "${simJs}" "$@"\n`)
  chmodSync(sim, 0o755)
  const script = buildGateAutoAcceptExpect({
    claudePath: sim,
    args: ['--dangerously-skip-permissions', '--dangerously-load-development-channels', 'plugin:hoai@hoai'],
    // The shipped block. A test may shorten the first paint wait (60 s) the block gives a launch
    // that has painted nothing yet, so that a screen painted after it is reached in seconds.
    // A recording replayed into this launch's terminal, which has no size (no tmux, no terminal): the width
    // it was drawn at, as test/gate-block.test.ts declares it (round 5, B4: the gate reads its terminal's
    // width, and with none it reads 80, the width Claude Code then draws at). And the folder it was drawn in:
    // a trust question is answered only when it names the folder this launch was started in (THE PATH RULE).
    ...(firstPaintWait === undefined && termCols === undefined && workdir === undefined ? {} : {
      gateBlock: `${firstPaintWait === undefined ? '' : `set hoai_first_paint_wait ${firstPaintWait}\n`}${termCols === undefined ? '' : `set hoai_cols ${termCols}\n`}${workdir === undefined ? '' : `set hoai_workdir {${workdir}}\n`}${readGateBlock()}`,
    }),
    // A launchd job with no tmux: no terminal, so the live session is held with expect eof.
    // The 60 s an unanswered gate is given (gatefix1), shortened so a test does not wait a minute, and the
    // 20 s a live start is given to say it is signed out, the 3 s it had before unless a test asks for more.
    supervised: { stateDir: dir, interactive: terminal, compact: terminal ? 'compact=on' : 'compact=off reason=no-tmux', gateWaitSeconds, signedOutWaitSeconds },
  })
  writeFileSync(join(dir, 'supervised.exp'), script)
  return { dir, script }
}

/** `terminal`: the launch runs in a terminal of its own, as in tmux, which types one Enter once launch-status holds these
 *  words (and notes in before.keys what the session had been sent by then), and ends with the launch's own code. */
function runExpect(state: string, mode: string, simEnv: Record<string, string> = {}, terminal?: string): Promise<{ status: number | null; launchStatus: string; out: string }> {
  const inTerminal = [
    'set stty_init {rows 50 cols 200}',
    `spawn -noecho {${expectBin}} -f {${join(state, 'supervised.exp')}}`,
    'set typed 0',
    'proc text {path} { if {[catch {open $path} f]} { return "" }; set t [read $f]; close $f; return $t }',
    'expect {',
    '  -timeout 1',
    '  eof {}',
    '  -re {.+} { exp_continue -continue_timer }',
    '  timeout {',
    `    if {!$typed && [string first {${terminal}} [text {${join(state, 'launch-status')}}]] >= 0} {`,
    `      set typed 1; set f [open {${join(state, 'before.keys')}} w]; puts -nonewline $f [text {${join(state, 'sim.keys')}}]; close $f`,
    '      send "\\r"',
    '    }',
    '    exp_continue',
    '  }',
    '}',
    'exit [lindex [wait] 3]',
  ].join('\n')
  return new Promise((resolve, reject) => {
    const child = spawn(expectBin!, terminal === undefined ? ['-f', join(state, 'supervised.exp')] : ['-c', inTerminal], {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: {
        ...process.env,
        HOAI_SIM_MODE: mode,
        HOAI_SIM_PIDFILE: join(state, 'sim.pid'),
        HOAI_SIM_KEYS: join(state, 'sim.keys'),
        HOAI_SIM_PAINTS: join(repoRoot, 'test', 'fixtures', 'gate-paints.json'),
        ...simEnv,
      },
    })
    let out = ''
    child.stdout.setEncoding('utf8').on('data', (text: string) => (out += text))
    child.on('error', reject)
    child.on('close', (status) => {
      const file = join(state, 'launch-status')
      const launchStatus = existsSync(file) ? readFileSync(file, 'utf8').trim() : ''
      if (/screen=|shiny new telemetry|Choose the text style|Select login method|Press Enter to continue/.test(launchStatus)) {
        return reject(new Error('child text in the launch status for ' + mode))
      }
      resolve({ status, launchStatus, out })
    })
  })
}

test('bin/bgos-agent carries no gate rules and no key press of its own: the supervisor runs hoai, which owns the shared block', () => {
  const code = agentSource
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n')
  // A send, a spawn or a copy of the block in the bash source would be a second hand-kept
  // copy of the gate rules, which is how the 2026-09-21 fix once reached one launcher and
  // not the other.
  assert.doesNotMatch(code, /\bsend (--|")/)
  assert.doesNotMatch(code, /gate-block\.tcl/)
  assert.doesNotMatch(code, /^\s*spawn /m)
  assert.doesNotMatch(code, /run\.expect"\s*\|\|/, 'run.expect is not the launch path any more')
  assert.match(code, /"\$root\/bin\/hoai-core\.mjs"/, 'run.sh starts hoai from the resolved plugin root')
  // And hoai's supervised script embeds that block verbatim.
  assert.ok(generateText().includes(readGateBlock()))
})

function generateText(): string {
  return buildGateAutoAcceptExpect({ claudePath: 'claude', args: [], supervised: { stateDir: '/s', interactive: false, compact: 'compact=on' } })
}

test('behaviour: the trust gate with "No, exit" first is ACCEPTED and the agent stays up (the generation 1 wrapper once exited 0 in 2 s here)', SLOW, async (t) => {
  if (!expectOrSkip(t)) return
  const { dir } = generate()
  const started = Date.now()
  const run = await runExpect(dir, 'trust')
  // The simulator only goes live when Enter lands on "Yes", and otherwise leaves
  // like the real CLI does. So status 0 after the simulator's own 14 s life
  // means the gate was answered correctly and the session was HELD.
  assert.equal(run.status, 0)
  assert.ok(Date.now() - started > 10_000, 'the supervisor must hold a live session, not return in seconds')
  assert.match(run.launchStatus, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} outcome=live answered=\[trust\] compact=off reason=no-tmux$/)
})

test('behaviour: a launch that LOSES the startup race is named, and the next one waits longer and wins (run.sh\'s fail count drives it)', SLOW, async (t) => {
  if (!expectOrSkip(t)) return
  // MEASURED on a signed-in config, 2026-09-22: a Down sent before claude has
  // finished initialising is painted ("Yes" lights up) and not honoured, so the
  // Enter that follows declines and claude exits. The simulator's slow-init mode
  // is deaf for 2.5 s. With no counted failure the block's quiet second is not
  // enough, and the launch ends as a NAMED exit, which run.sh counts. With one
  // counted failure the same script waits 2 s longer and gets through.
  const first = generate(0)
  const second = generate(1)
  const [lost, won] = await Promise.all([runExpect(first.dir, 'slow-init'), runExpect(second.dir, 'slow-init')])
  assert.equal(lost.status, EXIT_SUPERVISED_STARTUP_EXIT)
  assert.match(lost.launchStatus, /outcome=exited-during-startup answered=\[trust\]/, 'the reason names the gate it answered before claude left')
  assert.equal(won.status, 0)
  assert.match(won.launchStatus, /outcome=live answered=\[trust\]/)
})

test('behaviour: a screen nobody can answer is a failed launch with a reason, never a process that looks healthy', SLOW, async (t) => {
  if (!expectOrSkip(t)) return
  const { dir } = generate()
  const run = await runExpect(dir, 'unknown')
  assert.equal(run.status, EXIT_SUPERVISED_GATE)
  assert.match(run.launchStatus, /outcome=gate-unreadable:unknown why=gate-unrecognised answered=\[\] .*compact=off reason=no-tmux/)
})

// -- gatefix1: never hang silently on a startup screen ------------------------------------------
//
// An owner's Mac, 10 Dec 2026: an agent sat on the dev channels warning after a reboot until another
// agent typed 1 by hand. A gate that stays unanswered is now bounded: after the wait (60 s in
// production, 2 s here) the launch is gate-unreadable with a fixed reason, THAT claude is
// ended by the pid recorded at spawn, and the next launch settles longer. The third such launch
// in a row is gate-held: run.sh stops relaunching and says why in one plain line.

const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('behaviour: a gate left unanswered for the wait is gate-unreadable with a fixed reason, and only ITS claude (the recorded pid) is ended', SLOW, async (t) => {
  if (!expectOrSkip(t)) return
  const { dir } = generate()
  const started = Date.now()
  const run = await runExpect(dir, 'unknown')
  assert.equal(run.status, EXIT_SUPERVISED_GATE)
  const pid = Number(readFileSync(join(dir, 'sim.pid'), 'utf8'))
  const killed = /killed=(\d+)/.exec(run.launchStatus)
  assert.ok(killed, run.launchStatus)
  assert.equal(Number(killed[1]), pid, 'the pid ended is the one spawned for this launch')
  assert.equal(pidAlive(pid), false, 'that claude is gone')
  // The simulator would live 14 s on its own: the supervisor ended it, it did not just wait.
  assert.ok(Date.now() - started < 12_000, `ended by the supervisor (${Date.now() - started} ms)`)
  assert.equal(readFileSync(join(dir, 'gate-unanswered'), 'utf8').trim(), '1', 'the unanswered launch is counted')
})

test('behaviour: after an unanswered gate the next launch settles longer and gets through, and a live launch clears the count', SLOW, async (t) => {
  if (!expectOrSkip(t)) return
  // The slow-init simulator ignores keys for 2.5 s after its paint (the measured startup race).
  // No counted failure: the quiet second is not enough. One unanswered gate counted: it waits
  // 5 s more before its first key and wins.
  const { dir } = generate(0, { gateTries: 1 })
  const run = await runExpect(dir, 'slow-init')
  assert.equal(run.status, 0)
  assert.match(run.launchStatus, /outcome=live answered=\[trust\]/)
  assert.equal(readFileSync(join(dir, 'gate-unanswered'), 'utf8').trim(), '0')
})

test('behaviour: the THIRD unanswered launch in a row is gate-held, so run.sh stops relaunching', SLOW, async (t) => {
  if (!expectOrSkip(t)) return
  const { dir } = generate(undefined, { gateTries: 2 })
  const run = await runExpect(dir, 'unknown')
  assert.equal(run.status, EXIT_SUPERVISED_GATE)
  assert.match(run.launchStatus, /outcome=gate-held:unknown why=gate-unrecognised answered=\[\] tries=3 killed=\d+/)
  assert.equal(readFileSync(join(dir, 'gate-unanswered'), 'utf8').trim(), '3')
})

test('behaviour: the question about an old chat with a price in its words gets no key, and every launch says so in the log in plain words', SLOW, async (t) => {
  if (!expectOrSkip(t)) return
  const [first, third, other] = [generate(), generate(undefined, { gateTries: 2 }), generate()]
  const [run, held, unknown] = await Promise.all([runExpect(first.dir, 'made:old-chat-priced'), runExpect(third.dir, 'made:old-chat-priced'), runExpect(other.dir, 'unknown')])
  const says = 'Claude Code asks whether to go on with this agent\'s old chat, in words HOAI does not answer by itself. It may cost money, so HOAI pressed nothing.'
  assert.match(run.launchStatus, /outcome=gate-unreadable:conversation answered=\[\] tries=1 killed=\d+/)
  assert.match(held.launchStatus, /outcome=gate-held:conversation why=gate-unreadable:conversation answered=\[\] tries=3 killed=\d+/)
  // No word of the screen is kept in the status: it stands in the agent's window.
  assert.doesNotMatch(run.launchStatus + held.launchStatus, /screen=|about \$4|Resume this conversation/)
  for (const [ran, { dir }] of [[run, first], [held, third]] as const) {
    assert.equal(ran.status, EXIT_SUPERVISED_GATE)
    assert.equal(existsSync(join(dir, 'sim.keys')), false, 'no key')
    // hoai.err is what run.sh reads back into the agent's log; the pane is that log where there is no tmux.
    assert.equal(readFileSync(join(dir, 'hoai.err'), 'utf8').replace(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} /, ''), `${says}\n`)
    assert.equal(ran.out.split(`[hoai] ${says}`).length, 2, 'said once')
  }
  // Any other screen it cannot answer is no question about an old chat, and nothing says it may cost money.
  assert.match(unknown.launchStatus, /outcome=gate-unreadable:unknown/)
  assert.equal(existsSync(join(other.dir, 'hoai.err')), false)
  assert.doesNotMatch(unknown.out, /old chat|cost money/)
})

test('behaviour: the "Started as another account" screen stops the agent on the FIRST launch and names the screen: a relaunch would show it again, and only the owner may choose', SLOW, async (t) => {
  if (!expectOrSkip(t)) return
  const { dir } = generate()
  const run = await runExpect(dir, 'account')
  assert.equal(run.status, EXIT_SUPERVISED_GATE)
  assert.match(run.launchStatus, /outcome=gate-held:account why=gate-refused:account answered=\[\] tries=3 killed=\d+/)
})

test('behaviour: with a terminal (tmux) the account question stays up on the first launch, no key goes to it, and the owner\'s own key reaches it', SLOW, async (t) => {
  if (!expectOrSkip(t)) return
  const { dir } = generate(undefined, { terminal: true })
  // The terminal around it types one Enter, once the launch says what it stands on: tmux and the owner's tap do that.
  const run = await runExpect(dir, 'account', {}, 'gate-refused:account')
  assert.match(run.launchStatus, /^\S+ \S+ outcome=gate-refused:account answered=\[\] compact=on$/)
  assert.equal(readFileSync(join(dir, 'before.keys'), 'utf8'), '', 'nothing was pressed before')
  assert.equal(keysOf(dir), '0d', 'the key typed in the terminal, and no other')
  assert.equal(run.status, 0, 'the launch ended with the session, not with a refusal')
  assert.equal(readFileSync(join(dir, 'gate-unanswered'), 'utf8').trim(), '0', 'a question for the owner is no failed launch')
  assert.doesNotMatch(run.out, /\[hoai\] launch:/, 'no line of the launcher over the screen the card is read from')
  // Found with real Claude Code 2.1.355: expect's echo of the command stood above a short chat, and no button was offered.
  assert.doesNotMatch(run.out, /spawn|fake-claude/, 'and none above it')
  assert.ok(run.out.startsWith('\x1b[2J\x1b[H'), 'the session starts on an empty screen')
})

test('behaviour: with a terminal every other screen nobody can answer is still ended and counted', SLOW, async (t) => {
  if (!expectOrSkip(t)) return
  const { dir } = generate(undefined, { terminal: true })
  const run = await runExpect(dir, 'unknown', {}, 'never')
  assert.equal(run.status, EXIT_SUPERVISED_GATE, run.launchStatus)
  assert.match(run.launchStatus, /outcome=gate-unreadable:unknown why=gate-unrecognised answered=\[\] tries=1 killed=\d+/)
})

// -- gatefix2: a gate whose key claude ignores -------------------------------------------------
//
// Review rvgatefix1 finding 1: the block read the gate, pressed the option it read, and claude
// ignored the key with no repaint (the early key race this block's own header describes; a cold
// start after a reboot is where it happens). The loop then timed out with no live marker, the
// footer had been consumed by the match, and the supervisor sat in interact on the gate forever:
// not counted, not ended, nobody told. Now a key sent to a gate with no live footer after it means
// that gate is still the screen: it gets the wait, then it is gate-unreadable with ITS words.

test('behaviour: a gate whose key claude IGNORES (no repaint, never live) ends gate-unreadable with the gate\'s name, counted, and its claude ended; so does one with no marker, which gets no key', SLOW, async (t) => {
  if (!expectOrSkip(t)) return
  const pressed = generate()
  const unread = generate()
  const started = Date.now()
  const [ignored, unmarked] = await Promise.all([runExpect(pressed.dir, 'ignore-key'), runExpect(unread.dir, 'no-marker')])
  for (const [run, dir, said, key] of [[ignored, pressed.dir, 'why=key-ignored:channels answered=[channels]', '0d'], [unmarked, unread.dir, 'answered=[]', '']] as const) {
    assert.equal(run.status, EXIT_SUPERVISED_GATE, run.launchStatus)
    // gatefix3 (review rvgatefix2 finding 5): the ignored key has a verdict of its own, so run.sh's
    // "HOAI pressed" line can never be chosen for a screen no key went to.
    // (runExpect itself refuses a status line that holds a screen's words)
    assert.ok(run.launchStatus.includes(` outcome=gate-unreadable:channels ${said} tries=1 killed=`), run.launchStatus)
    const pid = Number(readFileSync(join(dir, 'sim.pid'), 'utf8'))
    assert.equal(Number(/killed=(\d+)/.exec(run.launchStatus)![1]), pid, 'the pid ended is the one spawned for this launch')
    assert.equal(pidAlive(pid), false, 'that claude is gone')
    assert.equal(readFileSync(join(dir, 'gate-unanswered'), 'utf8').trim(), '1', 'the launch is counted, so the next one settles longer')
    const keys = join(dir, 'sim.keys')
    assert.equal(existsSync(keys) ? readFileSync(keys, 'utf8') : '', key, 'one key on the option it read, and not one byte after it; none where no marker was read')
  }
  // The simulator would sit on its gate for 45 s: the supervisor ended it.
  assert.ok(Date.now() - started < 30_000, `ended by the supervisor (${Date.now() - started} ms)`)
})

test('behaviour: the THIRD launch in a row whose key was ignored is gate-held, so run.sh stops and the owner is told', SLOW, async (t) => {
  if (!expectOrSkip(t)) return
  const { dir } = generate(undefined, { gateTries: 2 })
  const run = await runExpect(dir, 'ignore-key')
  assert.equal(run.status, EXIT_SUPERVISED_GATE, run.launchStatus)
  assert.match(run.launchStatus, /outcome=gate-held:channels why=key-ignored:channels answered=\[channels\] tries=3 killed=\d+/)
  assert.equal(readFileSync(join(dir, 'gate-unanswered'), 'utf8').trim(), '3')
})

test('behaviour: a key claude honours LATE (live 17 s after it, past the block\'s 12 s) goes live in the wait: nothing ended, the count cleared', SLOW, async (t) => {
  if (!expectOrSkip(t)) return
  // A slow start after a reboot must not be killed for being slow: the wait is its chance. The live
  // footer comes about 4 s after the block's 12 s end and 6 s before the wait's.
  const { dir } = generate(undefined, { gateTries: 1, gateWaitSeconds: 10 })
  const run = await runExpect(dir, 'slow-live')
  assert.equal(run.status, 0, run.launchStatus)
  assert.match(run.launchStatus, /outcome=live why=no-live-marker answered=\[channels\]/)
  assert.doesNotMatch(run.launchStatus, /killed=/)
  assert.equal(readFileSync(join(dir, 'gate-unanswered'), 'utf8').trim(), '0', 'a live launch clears the count')
  assert.equal(readFileSync(join(dir, 'sim.keys'), 'utf8'), '0d')
})

// -- gatefix3: review rvgatefix2 findings 2 and 3, and the start up screens with no footer --------

const keysOf = (dir: string) => (existsSync(join(dir, 'sim.keys')) ? readFileSync(join(dir, 'sim.keys'), 'utf8') : '')

test('behaviour: a gate painted 15 s after start (a cold start after a reboot) is read and answered, not left up with nobody to answer it', SLOW, async (t) => {
  if (!expectOrSkip(t)) return
  // Review rvgatefix2 finding 2: 12 s with nothing painted was "no-live-marker", the supervised
  // wait returned at once (no footer seen), and the gate then appeared with only interact behind
  // it: up for good, not counted, nobody told. A launch that painted no words is still starting.
  const { dir } = generate()
  const run = await runExpect(dir, 'slow-paint')
  assert.equal(run.status, 0, run.launchStatus)
  assert.match(run.launchStatus, /outcome=live answered=\[channels\]/)
  assert.doesNotMatch(run.launchStatus, /killed=|no-live-marker/)
  assert.equal(keysOf(dir), '0d', 'Enter on the option it read, once')
})

test('behaviour: after the key, a live session whose footer words changed is KEPT, and a new screen is reported separately, not the gate the key went to', SLOW, async (t) => {
  if (!expectOrSkip(t)) return
  // Review rvgatefix2 finding 3: anything painted after the key with no known live word was taken
  // for the gate still being up. A Claude Code that rewords its live footer got every healthy agent
  // ended, counted and held; an update notice after the key was reported with the dev channels
  // screen's words. Only a key followed by SILENCE is a key claude ignored.
  const kept = generate(undefined, { gateWaitSeconds: 30 })
  const notice = generate()
  const [live, other] = await Promise.all([runExpect(kept.dir, 'live-reworded'), runExpect(notice.dir, 'screen-after-key')])
  assert.equal(live.status, 0, `held until claude ends by itself: ${live.launchStatus}`)
  assert.match(live.launchStatus, /outcome=no-live-marker answered=\[channels\]/)
  assert.doesNotMatch(live.launchStatus, /killed=|gate-/)
  assert.equal(keysOf(kept.dir), '0d')
  assert.equal(other.status, EXIT_SUPERVISED_GATE, other.launchStatus)
  assert.match(other.launchStatus, /outcome=gate-unreadable:unknown why=gate-unrecognised answered=\[channels\] tries=1 killed=\d+/)
  assert.doesNotMatch(other.launchStatus, /I am using this for local development|key-ignored/, 'never the words of the gate the key went to')
  assert.equal(keysOf(notice.dir), '0d', 'and nothing was pressed on the new screen')
})

test('recorded: the theme picker and the login screen of a Claude Code that never finished setup (2.1.346, no footer) are held on the FIRST launch, nothing pressed', SLOW, async (t) => {
  if (!expectOrSkip(t)) return
  // Recorded on real 2.1.346 with an empty config folder. Neither screen has "enter to confirm", so
  // the block timed out on them as no-live-marker and the supervisor sat on them for good. Signing
  // in and setting up Claude Code are the owner's, so they are refused like the account screen.
  const theme = generate()
  const login = generate()
  const [byTheme, byLogin] = await Promise.all([runExpect(theme.dir, 'paint:theme-2.1.346'), runExpect(login.dir, 'paint:login-2.1.346')])
  assert.equal(byTheme.status, EXIT_SUPERVISED_GATE, byTheme.launchStatus)
  assert.match(byTheme.launchStatus, /outcome=gate-held:theme why=gate-refused:theme answered=\[\] tries=3 killed=\d+/)
  assert.equal(byLogin.status, EXIT_SUPERVISED_GATE, byLogin.launchStatus)
  assert.match(byLogin.launchStatus, /outcome=gate-held:login why=gate-refused:login answered=\[\] tries=3 killed=\d+/)
  assert.equal(keysOf(theme.dir) + keysOf(login.dir), '', 'not one byte to either screen')
})

test('behaviour: a start up screen painted after the first paint wait is named in the supervised wait, never sat on', SLOW, async (t) => {
  if (!expectOrSkip(t)) return
  // The recorded theme picker 14 s after start, with the block's first paint wait cut to 3 s: the
  // block ends no-live-marker with nothing painted, and the wait that follows names the screen.
  const { dir } = generate(undefined, { gateWaitSeconds: 8, firstPaintWait: 3 })
  const run = await runExpect(dir, 'late:theme-2.1.346')
  assert.equal(run.status, EXIT_SUPERVISED_GATE, run.launchStatus)
  assert.match(run.launchStatus, /outcome=gate-held:theme why=gate-refused:theme answered=\[\] tries=3 killed=\d+/)
  assert.equal(keysOf(dir), '')
})

// -- gatefix4: review rvgatefix3 findings 1 and 2 -------------------------------------------------

test('behaviour: a start up screen with no footer and words no rule knows (numbered options under the selection marker) is named and ended, never sat on, and nothing is pressed on it', SLOW, async (t) => {
  if (!expectOrSkip(t)) return
  // Review rvgatefix3 finding 1: only "Select login method" and "Choose the text style" were known
  // without a footer. The same login screen with its heading reworded, a plain numbered menu, and
  // that menu painted after the dev channels key each ended no-live-marker, and the supervised wait
  // returned at once: the screen sat there for good, uncounted, with no words in launch-status.
  const login = generate()
  const menu = generate()
  const after = generate()
  const [byLogin, byMenu, byAfter] = await Promise.all([
    runExpect(login.dir, 'made:login-reworded'),
    runExpect(menu.dir, 'made:menu'),
    runExpect(after.dir, 'menu-after-key'),
  ])
  for (const run of [byLogin, byMenu]) {
    assert.equal(run.status, EXIT_SUPERVISED_GATE, run.launchStatus)
    assert.match(run.launchStatus, /outcome=gate-unreadable:unknown why=no-live-marker answered=\[\] tries=1 killed=\d+/)
    assert.doesNotMatch(run.launchStatus, /Choose how to sign in|Keep the old settings/)
  }
  assert.equal(keysOf(login.dir) + keysOf(menu.dir), '', 'not one byte to either screen')
  assert.equal(byAfter.status, EXIT_SUPERVISED_GATE, byAfter.launchStatus)
  assert.match(byAfter.launchStatus, /outcome=gate-unreadable:unknown why=no-live-marker answered=\[channels\] tries=1 killed=\d+/)
  assert.doesNotMatch(byAfter.launchStatus, /I am using this for local development|key-ignored/, 'classified separately, not the gate the key went to')
  assert.equal(keysOf(after.dir), '0d', 'the dev channels key only, and nothing on the menu')
})

test('behaviour: a menu painted after the dev channels key inside a tmux passthrough and an ST title is classified separately (unknown), never as a key the dev channels screen ignored', SLOW, async (t) => {
  if (!expectOrSkip(t)) return
  // Review rvgatefix4 finding 1: the DCS branch of hoai_plain ate from the passthrough's ESC P to the
  // title's ST, menu words and all, so what followed the key read as "no words": the launch was
  // `gate-unreadable:channels why=key-ignored:channels` with the dev channels words, and run.sh said
  // HOAI pressed the option it read there, about the wrong screen.
  const { dir } = generate()
  const run = await runExpect(dir, 'menu-after-key-wrapped')
  assert.equal(run.status, EXIT_SUPERVISED_GATE, run.launchStatus)
  assert.match(run.launchStatus, /outcome=gate-unreadable:unknown why=no-live-marker answered=\[channels\] tries=1 killed=\d+/)
  assert.doesNotMatch(run.launchStatus, /I am using this for local development|key-ignored|gate-unreadable:channels/, 'classified separately, not the gate the key went to')
  assert.equal(keysOf(dir), '0d', 'the dev channels key only, and nothing on the menu')
})

test('behaviour: a gate painted 15 s late after escapes that are not words (the init real 2.1.346 writes first, a title ended by ST, a tmux passthrough) is read and answered, not left up', SLOW, async (t) => {
  if (!expectOrSkip(t)) return
  // Review rvgatefix3 finding 2: the block read `\e7` and `\e8` as the words "7 8", and an OSC
  // ended by ST or a DCS as words too, so a cold start that wrote them before a late screen was
  // no-live-marker at 12 s, the supervised wait returned at once, and the gate sat there.
  const init = generate()
  const title = generate()
  const [byInit, byTitle] = await Promise.all([runExpect(init.dir, 'slow-paint-init'), runExpect(title.dir, 'slow-paint-title')])
  for (const [run, dir] of [[byInit, init.dir], [byTitle, title.dir]] as const) {
    assert.equal(run.status, 0, run.launchStatus)
    assert.match(run.launchStatus, /outcome=live answered=\[channels\]/)
    assert.doesNotMatch(run.launchStatus, /killed=|no-live-marker/)
    assert.equal(keysOf(dir), '0d', 'Enter on the option it read, once')
  }
})

test('after a reboot NO agent waits on a start up screen: trust and dev channels are answered, login, theme, update and account are reported and never answered', SLOW, async (t) => {
  if (!expectOrSkip(t)) return
  // The brief of gatefix3, on one fixture: every start up screen a rebooted agent can meet, each
  // under the supervised script in a launch of its own. Each launch either reaches the live prompt
  // after the key read off its screen, or ends by itself with the screen named in launch-status and
  // its claude ended, the refused ones held on the first sighting. None sits there, and no byte
  // goes to a screen that needs a person.
  const cases = [
    { mode: 'trust', live: true, keys: '1b5b420d' },
    { mode: 'slow-paint', live: true, keys: '0d' },
    { mode: 'paint:login-2.1.346', outcome: /outcome=gate-held:login why=gate-refused:login answered=/, keys: '' },
    { mode: 'paint:theme-2.1.346', outcome: /outcome=gate-held:theme why=gate-refused:theme answered=/, keys: '' },
    { mode: 'update', outcome: /outcome=gate-unreadable:unknown why=gate-unrecognised answered=/, keys: '' },
    { mode: 'account', outcome: /outcome=gate-held:account why=gate-refused:account answered=\[\] tries=3 /, keys: '' },
    // gatefix4 (review rvgatefix3): a late gate after escapes that are not words, and a footerless
    // screen whose words no rule knows
    { mode: 'slow-paint-init', live: true, keys: '0d' },
    { mode: 'made:login-reworded', outcome: /outcome=gate-unreadable:unknown why=no-live-marker answered=/, keys: '' },
  ]
  const started = Date.now()
  const runs = await Promise.all(cases.map(async (c) => {
    const { dir } = generate()
    const run = await runExpect(dir, c.mode)
    return { ...c, run, keys: keysOf(dir), endedAfterMs: Date.now() - started }
  }))
  for (const { mode, live, outcome, run, endedAfterMs } of runs) {
    if (live) {
      assert.equal(run.status, 0, `${mode}: ${run.launchStatus}`)
      assert.match(run.launchStatus, /outcome=live answered=\[(trust|channels)\]/, mode)
    } else {
      assert.equal(run.status, EXIT_SUPERVISED_GATE, `${mode}: ${run.launchStatus}`)
      assert.match(run.launchStatus, outcome!, mode)
      assert.match(run.launchStatus, /killed=\d+/, `${mode}: its claude was ended, not left on the screen`)
      // The simulators would sit 45 s on their screens; each launch ended well before that.
      assert.ok(endedAfterMs < 40_000, `${mode} ended by itself (${endedAfterMs} ms)`)
    }
  }
  for (const { mode, keys } of runs) assert.equal(keys, cases.find((c) => c.mode === mode)!.keys, `${mode}: the keys sent`)
})

test('behaviour: no live footer and NO startup footer on screen is not a gate: the launch goes on at once, never waits or kills', SLOW, async (t) => {
  if (!expectOrSkip(t)) return
  // Found by the real-CLI lane test (test/lane-subprocess-env.test.ts): a lane in dontAsk mode
  // never paints "bypass permissions on", so its block ends no-live-marker, and a wait in front
  // of its permission watcher held a dialog it must end at once.
  const { dir } = generate(undefined, { gateWaitSeconds: 30 })
  const started = Date.now()
  const run = await runExpect(dir, 'silent')
  const statusAt = statSync(join(dir, 'launch-status')).mtimeMs
  assert.equal(run.status, 0, 'held until claude ends by itself, as before')
  assert.match(run.launchStatus, /outcome=no-live-marker answered=\[\]/)
  assert.doesNotMatch(run.launchStatus, /killed=/)
  assert.ok(statusAt - started < 16_000, `the status was written after the block's own 12 s, not after the 30 s wait (${statusAt - started} ms)`)
})

test('behaviour: with the wait off (gateWaitSeconds 0, what a lane passes) a gate exits at once as before, uncounted', SLOW, async (t) => {
  if (!expectOrSkip(t)) return
  const { dir } = generate(undefined, { gateWaitSeconds: 0 })
  const run = await runExpect(dir, 'unknown')
  assert.equal(run.status, EXIT_SUPERVISED_GATE)
  assert.match(run.launchStatus, /outcome=gate-unrecognised answered=\[\] compact=off reason=no-tmux/)
  assert.equal(existsSync(join(dir, 'gate-unanswered')), false)
})

test('a lane passes gateWaitSeconds 0: the agent supervisor\'s wait, count and hold stay out of a lane, which watches itself', () => {
  const lane = readFileSync(join(repoRoot, 'lib', 'lane-supervisor.mjs'), 'utf8')
  assert.match(lane, /supervised: \{ stateDir: paths\.laneDir, [^}]*gateWaitSeconds: 0 \}/)
})

test('the supervised script reads the unanswered count, settles 5 s more per unanswered launch, and waits 60 s by default', () => {
  const text = buildGateAutoAcceptExpect({ claudePath: 'claude', args: [], supervised: { stateDir: '/s', interactive: false, compact: 'compact=on' } })
  assert.match(text, /\$hoai_statedir\/gate-unanswered/)
  assert.match(text, /set hoai_gate_wait 60\b/)
  assert.match(text, /set hoai_claude_pid \[exp_pid\]/, 'the pid is recorded right after spawn')
  assert.ok(text.indexOf('set hoai_claude_pid [exp_pid]') > text.indexOf('spawn claude'))
  assert.match(text, /hoai_wait_unanswered \$hoai_gate_wait/)
  assert.match(text, /exec kill \$hoai_claude_pid/)
  assert.doesNotMatch(text, /pkill|killall/, 'never a kill by name')
})

test('behaviour: the trust screen RECORDED on Claude Code 2.1.353 gets Down then Enter and the agent comes up; its notice that it is signed out, 10 s later, ends it by name', SLOW, async (t) => {
  if (!expectOrSkip(t)) return
  // both recordings are 100 columns wide, one drawn in a folder and one in a subfolder of a repository
  const waited = generate(undefined, { signedOutWaitSeconds: 20, termCols: 100, workdir: '/home/you/project' })
  const held = generate(undefined, { termCols: 100, workdir: '/home/you/project/sub' })
  const keys = (dir: string) => readFileSync(join(dir, 'sim.keys'), 'utf8')
  const started = Date.now()
  const [out, up] = await Promise.all([runExpect(waited.dir, 'paint:trust-2.1.353'), runExpect(held.dir, 'paint:trust-repo-2.1.353')])
  assert.equal(out.status, EXIT_SUPERVISED_SIGNED_OUT)
  assert.match(out.launchStatus, /outcome=live-but-not-signed-in answered=\[trust\] compact=off reason=no-tmux$/)
  assert.equal(keys(waited.dir), '1b5b420d')
  // with 3 s (a test's own setting) the same start is held as live until claude ends
  assert.equal(up.status, 0)
  assert.match(up.launchStatus, /outcome=live answered=\[trust\] compact=off reason=no-tmux$/)
  assert.equal(keys(held.dir), '1b5b420d')
  assert.ok(Date.now() - started > 40_000, 'held, not returned in seconds')
})

test('behaviour: a start RECORDED signed out on Claude Code 2.1.353, its notice about 10 s after the live footer, is a named exit 11 with the supervisor\'s wait', SLOW, async (t) => {
  if (!expectOrSkip(t)) return
  const { dir } = generate(undefined, { signedOutWaitSeconds: 20 })
  const started = Date.now()
  const run = await runExpect(dir, 'paint:signed-out-2.1.353')
  assert.equal(run.status, EXIT_SUPERVISED_SIGNED_OUT)
  assert.match(run.launchStatus, /outcome=live-but-not-signed-in answered=\[\] compact=off reason=no-tmux$/)
  assert.ok(Date.now() - started < 16_000, 'at the notice (about 10 s), not at the end of the 20 s wait')
})

test('behaviour: a live session whose claude ends during the supervisor\'s signed out wait, after its first 3 s, ends as a live session always ended: code 0, never the start that failed', SLOW, async (t) => {
  if (!expectOrSkip(t)) return
  // Before the longer wait the session was handed over 3 s after the live footer and the tail saw such an
  // end itself (code 0). Exit 10 here would make a resumed session start over fresh (decideRelaunchRecovery).
  const { dir } = generate(undefined, { signedOutWaitSeconds: 20 })
  const started = Date.now()
  const run = await runExpect(dir, 'paint:signed-out-2.1.353', { HOAI_SIM_END_MS: '7000' })
  assert.equal(run.status, 0)
  assert.match(run.launchStatus, /outcome=live answered=\[\] compact=off reason=no-tmux$/)
  assert.ok(Date.now() - started < 15_000, 'at the end of claude, not later')
})

test('behaviour: claude exiting during startup, and a signed-out claude, are each a named exit with the reason on disk', SLOW, async (t) => {
  if (!expectOrSkip(t)) return
  const a = generate()
  const b = generate()
  const [died, signedOut] = await Promise.all([runExpect(a.dir, 'dies'), runExpect(b.dir, 'signed-out')])
  assert.equal(died.status, EXIT_SUPERVISED_STARTUP_EXIT)
  assert.match(died.launchStatus, /outcome=exited-during-startup/)
  assert.equal(signedOut.status, EXIT_SUPERVISED_SIGNED_OUT)
  assert.match(signedOut.launchStatus, /outcome=live-but-not-signed-in/)
})
