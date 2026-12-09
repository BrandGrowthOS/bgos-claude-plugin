/**
 * Root sandbox: on a throwaway Linux server running as root, hoai asks once,
 * and Yes lets the agents run (board 7336de6).
 *
 * Claude Code refuses --dangerously-skip-permissions as root, so a HOAI agent
 * on a root Linux server never started. IS_SANDBOX=1 in the agent's
 * environment lets it run. hoai never sets it on its own: on Linux as root,
 * with no answer stored, it asks once in a terminal; Yes is stored in
 * ~/.bgos-agent and every HOAI agent it starts gets IS_SANDBOX=1, No is stored
 * and changes nothing. --sandbox answers Yes with no question; a run with no
 * terminal and no stored answer never sets it and prints one line naming the
 * flag. macOS, Windows and non root Linux never ask and never set it.
 *
 * Every OS effect is a fake: uid, platform and the terminal are injected,
 * HOME and the agent folder are temp dirs, spawn is recorded.
 *
 * Run: npx tsx --test test/root-sandbox.test.ts
 */

import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'

import {
  ROOT_SANDBOX_FLAG,
  askYesNo,
  ROOT_SANDBOX_NO_TTY_LINE,
  ROOT_SANDBOX_QUESTION,
  ROOT_SANDBOX_UNDO,
  readRootSandbox,
  resolveRootSandbox,
  rootSandboxOn,
  rootSandboxPath,
} from '../lib/root-sandbox.mjs'
import { FOLDER_PIN_FILE, main, resolveHoaiAction } from '../bin/hoai-core.mjs'
import { buildDoctorRows, renderDoctorTable } from '../bin/bgos-doctor.mjs'
import { main as serviceMain } from '../bin/hoai-agent-service.mjs'

const CLONE_SCRIPT_DIR = '/home/kc/bgos-claude-plugin/bin'

function tempHome(t: TestContext): string {
  const home = mkdtempSync(join(tmpdir(), 'hoai-sandbox-home-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
}

/** An ask that records each question and answers from a script (true = Yes, false = No, null = no answer). */
function scriptedAsk(...answers: Array<boolean | null>) {
  const asked: string[] = []
  const ask = async (question: string) => {
    asked.push(question)
    return answers.length > 0 ? answers.shift()! : null
  }
  return { asked, ask }
}

function printer() {
  const lines: string[] = []
  return { lines, print: (line: string) => lines.push(line) }
}

// -- the decision itself ----------------------------------------------------------------

test('the question is the owner\'s exact wording', () => {
  assert.equal(
    ROOT_SANDBOX_QUESTION,
    'This computer runs as root. Is it a throwaway server just for agents? Yes lets the agents run here without asking for permission.',
  )
  assert.equal(ROOT_SANDBOX_FLAG, '--sandbox')
  assert.equal(ROOT_SANDBOX_UNDO, 'hoai sandbox off')
})

test('root on Linux, in a terminal, no answer stored: asks once; Yes is stored and remembered, and is not asked again', async (t) => {
  const home = tempHome(t)
  const first = scriptedAsk(true)
  const out = printer()
  const on = await resolveRootSandbox({ platform: 'linux', uid: 0, home, flag: false, interactive: true, ask: first.ask, print: out.print })
  assert.equal(on, true)
  assert.deepEqual(first.asked, [ROOT_SANDBOX_QUESTION], 'asked exactly once, in the owner\'s words')
  assert.equal(readRootSandbox(home), 'yes')
  assert.ok(existsSync(rootSandboxPath(home)), 'stored where hoai keeps its machine settings')
  assert.ok(rootSandboxPath(home).startsWith(join(home, '.bgos-agent')), rootSandboxPath(home))
  assert.ok(out.lines.some((l) => l.includes(ROOT_SANDBOX_UNDO)), `says how to undo it: ${out.lines.join(' | ')}`)

  const again = scriptedAsk(false)
  assert.equal(await resolveRootSandbox({ platform: 'linux', uid: 0, home, flag: false, interactive: true, ask: again.ask, print: () => {} }), true)
  assert.deepEqual(again.asked, [], 'never asked a second time')
})

test('No is stored, changes nothing, and is not asked again', async (t) => {
  const home = tempHome(t)
  const first = scriptedAsk(false)
  assert.equal(await resolveRootSandbox({ platform: 'linux', uid: 0, home, flag: false, interactive: true, ask: first.ask, print: () => {} }), false)
  assert.equal(first.asked.length, 1)
  assert.equal(readRootSandbox(home), 'no')
  const again = scriptedAsk(true)
  assert.equal(await resolveRootSandbox({ platform: 'linux', uid: 0, home, flag: false, interactive: true, ask: again.ask, print: () => {} }), false)
  assert.deepEqual(again.asked, [], 'No is remembered: not asked again')
})

test('no answer at the prompt (the terminal closed) stores nothing and sets nothing', async (t) => {
  const home = tempHome(t)
  const first = scriptedAsk(null)
  assert.equal(await resolveRootSandbox({ platform: 'linux', uid: 0, home, flag: false, interactive: true, ask: first.ask, print: () => {} }), false)
  assert.equal(readRootSandbox(home), null)
  assert.equal(existsSync(rootSandboxPath(home)), false)
})

/** The one line EOF (Ctrl-D) at the question prints: what happened, and what happens next. */
function assertNoAnswerLine(lines: string[]) {
  const said = lines.filter((l) => /nothing was saved/.test(l))
  assert.equal(said.length, 1, lines.join(' | '))
  const line = said[0]!
  assert.match(line, /^\[hoai\] No answer/)
  assert.match(line, /start without IS_SANDBOX=1/)
  assert.match(line, /the next run in a terminal asks again/)
  assert.match(line, /--sandbox/)
  assert.doesNotMatch(line, /\n/)
}

test('EOF at the question (Ctrl-D, the input ended): never silent, one line says nothing was saved, agents start without IS_SANDBOX=1, and the next run asks again (or --sandbox)', async (t) => {
  const home = tempHome(t)
  const out = printer()
  assert.equal(await resolveRootSandbox({ platform: 'linux', uid: 0, home, flag: false, interactive: true, ask: async () => null, print: out.print }), false)
  assert.equal(out.lines.length, 1, out.lines.join(' | '))
  assertNoAnswerLine(out.lines)
  assert.equal(existsSync(rootSandboxPath(home)), false)
  // A Yes, a No and Ctrl-C never print it.
  for (const answer of [true, false, 'stopped']) {
    const h = tempHome(t)
    const o = printer()
    await resolveRootSandbox({ platform: 'linux', uid: 0, home: h, flag: false, interactive: true, ask: async () => answer as never, print: o.print })
    assert.equal(o.lines.some((l) => /No answer/.test(l)), false, `${answer}: ${o.lines.join(' | ')}`)
  }
})

test('EOF at hoai\'s question: the line, then the agent starts without IS_SANDBOX=1, nothing stored; EOF at the installer helper\'s: the line on stderr and sandbox=0', async (t) => {
  const m = agentMachine(t)
  const r = await m.launch([], { tty: true, answers: [null] })
  assert.equal(r.code, 0, r.printed.join('\n'))
  assertNoAnswerLine(r.printed)
  assert.equal(r.spawns.length, 1)
  assert.equal('IS_SANDBOX' in r.childEnv, false)
  assert.equal(existsSync(rootSandboxPath(m.home)), false)
  const home = tempHome(t)
  const s = await service(['sandbox', '--os', 'Linux', '--uid', '0', '--flag', '0'], home, { interactive: true, answers: [null] })
  assert.deepEqual(s.out, ['sandbox=0'])
  assertNoAnswerLine(s.err)
  assert.equal(existsSync(rootSandboxPath(home)), false)
})

test('non root Linux, macOS (even as root) and Windows never ask and never set it', async (t) => {
  for (const c of [
    { platform: 'linux', uid: 1000 },
    { platform: 'darwin', uid: 0 },
    { platform: 'darwin', uid: 501 },
    { platform: 'win32', uid: null },
    { platform: 'linux', uid: null },
  ]) {
    const home = tempHome(t)
    const a = scriptedAsk(true)
    const out = printer()
    const on = await resolveRootSandbox({ ...c, home, flag: false, interactive: true, ask: a.ask, print: out.print })
    assert.equal(on, false, JSON.stringify(c))
    assert.deepEqual(a.asked, [], `never asked: ${JSON.stringify(c)}`)
    assert.deepEqual(out.lines, [], `nothing said: ${JSON.stringify(c)}`)
    assert.equal(existsSync(rootSandboxPath(home)), false, `nothing stored: ${JSON.stringify(c)}`)
    // A Yes stored by hand (or by another account) is not on here either.
    mkdirSync(join(home, '.bgos-agent'), { recursive: true })
    writeFileSync(rootSandboxPath(home), JSON.stringify({ answer: 'yes' }))
    assert.equal(rootSandboxOn({ ...c, home }), false, JSON.stringify(c))
    assert.equal(await resolveRootSandbox({ ...c, home, flag: false, interactive: true, ask: a.ask, print: () => {} }), false)
  }
})

test('--sandbox answers Yes with no question, and is stored for the next launch', async (t) => {
  const home = tempHome(t)
  const a = scriptedAsk(false)
  assert.equal(await resolveRootSandbox({ platform: 'linux', uid: 0, home, flag: true, interactive: true, ask: a.ask, print: () => {} }), true)
  assert.deepEqual(a.asked, [], '--sandbox skips the question')
  assert.equal(readRootSandbox(home), 'yes')
  // Also after an earlier No, and with no terminal (a scripted install).
  const other = tempHome(t)
  mkdirSync(join(other, '.bgos-agent'), { recursive: true })
  writeFileSync(rootSandboxPath(other), JSON.stringify({ answer: 'no' }))
  assert.equal(await resolveRootSandbox({ platform: 'linux', uid: 0, home: other, flag: true, interactive: false, ask: a.ask, print: () => {} }), true)
  assert.equal(readRootSandbox(other), 'yes')
})

test('--sandbox on macOS or non root Linux sets nothing and says it does not apply', async (t) => {
  for (const c of [{ platform: 'darwin', uid: 0 }, { platform: 'linux', uid: 1000 }]) {
    const home = tempHome(t)
    const out = printer()
    assert.equal(await resolveRootSandbox({ ...c, home, flag: true, interactive: false, ask: async () => true, print: out.print }), false)
    assert.equal(existsSync(rootSandboxPath(home)), false)
    assert.equal(out.lines.length, 1)
    assert.match(out.lines[0]!, /only for a Linux computer running as root/)
  }
})

test('no terminal, no stored answer, no flag: never set, nothing stored, and ONE line naming --sandbox', async (t) => {
  const home = tempHome(t)
  const a = scriptedAsk(true)
  const out = printer()
  assert.equal(await resolveRootSandbox({ platform: 'linux', uid: 0, home, flag: false, interactive: false, ask: a.ask, print: out.print }), false)
  assert.deepEqual(a.asked, [])
  assert.equal(existsSync(rootSandboxPath(home)), false)
  assert.deepEqual(out.lines, [ROOT_SANDBOX_NO_TTY_LINE])
  assert.match(ROOT_SANDBOX_NO_TTY_LINE, /--sandbox/)
  assert.doesNotMatch(ROOT_SANDBOX_NO_TTY_LINE, /\n/)
})

test('IS_SANDBOX=1 already set and nothing stored: the owner already decided, so no question, no no-TTY line, one line naming hoai sandbox on, nothing stored', async (t) => {
  for (const interactive of [true, false]) {
    const home = tempHome(t)
    const a = scriptedAsk(false)
    const out = printer()
    const on = await resolveRootSandbox({ platform: 'linux', uid: 0, home, env: { IS_SANDBOX: '1' }, flag: false, interactive, ask: a.ask, print: out.print } as never)
    assert.equal(on, false, 'hoai sets nothing: the value is the owner\'s and is left as it is')
    assert.deepEqual(a.asked, [], `not asked (interactive=${interactive})`)
    assert.equal(out.lines.includes(ROOT_SANDBOX_NO_TTY_LINE), false, out.lines.join(' | '))
    assert.equal(out.lines.length, 1, out.lines.join(' | '))
    assert.match(out.lines[0]!, /IS_SANDBOX=1 is already set/)
    assert.match(out.lines[0]!, /hoai sandbox on/)
    assert.equal(existsSync(rootSandboxPath(home)), false, 'nothing stored')
  }
  // Only the value 1 counts as the owner's answer; anything else is asked as before.
  const home = tempHome(t)
  const a = scriptedAsk(false)
  await resolveRootSandbox({ platform: 'linux', uid: 0, home, env: { IS_SANDBOX: 'maybe' }, flag: false, interactive: true, ask: a.ask, print: () => {} } as never)
  assert.deepEqual(a.asked, [ROOT_SANDBOX_QUESTION])
  // A stored answer still wins, and --sandbox still stores Yes.
  const flagged = tempHome(t)
  assert.equal(await resolveRootSandbox({ platform: 'linux', uid: 0, home: flagged, env: { IS_SANDBOX: '1' }, flag: true, interactive: false, ask: a.ask, print: () => {} } as never), true)
  assert.equal(readRootSandbox(flagged), 'yes')
})

// -- the wording: remembered for root on this machine, in this file ---------------------------

test('every saved answer says it is remembered for root on this machine and names the file', async (t) => {
  for (const answer of [true, false]) {
    const home = tempHome(t)
    const out = printer()
    await resolveRootSandbox({ platform: 'linux', uid: 0, home, flag: false, interactive: true, ask: async () => answer, print: out.print })
    const saved = out.lines.filter((l) => l.startsWith('[hoai] Saved'))
    assert.equal(saved.length, 1, out.lines.join(' | '))
    assert.match(saved[0]!, /remembered for root on this machine/, saved[0])
    assert.ok(saved[0]!.includes(rootSandboxPath(home)), `names the file: ${saved[0]}`)
  }
  for (const what of ['on', 'off']) {
    const m = agentMachine(t)
    const r = await m.launch(['sandbox', what])
    assert.equal(r.code, 0, r.printed.join('\n'))
    assert.ok(r.printed.some((l) => /remembered for root on this machine/.test(l) && l.includes(rootSandboxPath(m.home))), `${what}: ${r.printed.join(' | ')}`)
  }
})

test('README and CHANGELOG say "remembered for root on this machine" and name the file, never "for the machine"', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const readme = readFileSync(join(root, 'README.md'), 'utf8')
  const start = readme.indexOf('### Demo servers: a throwaway Linux server running as root')
  assert.ok(start >= 0, 'the README section is there')
  const section = readme.slice(start, readme.indexOf('\n### ', start + 1))
  const flat = section.replace(/\s+/g, ' ')
  assert.match(flat, /remembered for root on this machine/)
  assert.match(flat, /`~\/\.bgos-agent\/root-sandbox\.json` in root's home/)
  assert.doesNotMatch(flat, /remembered for the machine/)
  const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8')
  const entry = changelog.slice(changelog.indexOf('## 0.91.34'), changelog.indexOf('## 0.91.32'))
  assert.match(entry, /remembered for root on this machine/)
  assert.match(entry, /`~\/\.bgos-agent\/root-sandbox\.json` in root's home/)
  assert.doesNotMatch(entry, /started on that machine/)
})

test('0.91.34: the version moves everywhere, and the CHANGELOG and README say what changed', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const json = (p: string) => JSON.parse(readFileSync(join(root, p), 'utf8'))
  const version = json('package.json').version as string
  const atLeast = (v: string, min: number[]) => {
    const parts = v.split('.').map(Number)
    for (let i = 0; i < min.length; i += 1) if (parts[i] !== min[i]) return parts[i]! > min[i]!
    return true
  }
  assert.ok(atLeast(version, [0, 91, 34]), `the version moved to 0.91.34 or later: ${version}`)
  assert.equal(json('.claude-plugin/plugin.json').version, version)
  const lock = json('package-lock.json')
  assert.equal(lock.version, version)
  assert.equal(lock.packages[''].version, version)
  const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8')
  const at = changelog.indexOf('\n## 0.91.34\n')
  assert.ok(at >= 0, 'there is a 0.91.34 entry')
  // 0.91.33 never shipped (main is 0.91.32): ONE entry for what users actually get.
  assert.equal(changelog.includes('\n## 0.91.33\n'), false, 'no separate 0.91.33 entry')
  const entry = changelog.slice(at + 1, changelog.indexOf('\n## 0.91.32', at)).replace(/\s+/g, ' ')
  for (const said of [
    /throwaway/,
    /This computer runs as root\. Is it a throwaway server just for agents\? Yes lets the agents run here without asking for permission\./,
    /HOAI_ROOT_SANDBOX=1/,
    /never an `IS_SANDBOX` line/,
    /by hand/,
    /the service never sees/,
    /hoai sandbox on/,
    /hoai sandbox off/,
    /stays/,
    /Ctrl-C/,
    /130/,
    /stopped at the sandbox question; nothing of the agent was written/,
    /Ctrl-D/,
    /the next run in a terminal asks again/,
    /--sandbox/,
    /does not apply here/,
    /remembered for root on this machine/,
    /hoai doctor/,
  ]) {
    assert.match(entry, said)
  }
  // What holds after the marker fix, on every path run.sh starts hoai by: the marker reaches hoai
  // only beside hoai's own value, with tmux (a fresh server copies run.sh's environment) or without.
  for (const said of [
    /or of hoai's own launch when the host has no tmux/,
    /a fresh tmux server copies run\.sh's whole environment/,
    /the marker reaches hoai only beside hoai's own value/,
    /reaches hoai with no marker, with tmux or without, so a stored No never removes it, not even `--sandbox` at install followed by `hoai sandbox off`/,
    /on every launch path: a fresh tmux server, one that already exists, and no tmux/,
  ]) {
    assert.match(entry, said)
  }
  // The claims N1 and N2 broke are gone.
  assert.doesNotMatch(entry, /`hoai-agent install` ask nothing/)
  assert.doesNotMatch(entry, /nothing was changed"/)
  // Built from char codes, so this file itself carries no such character.
  const dashes = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`)
  assert.doesNotMatch(entry, dashes, 'no em or en dashes')
  const readme = readFileSync(join(root, 'README.md'), 'utf8')
  const start = readme.indexOf('### Demo servers: a throwaway Linux server running as root')
  const section = readme.slice(start, readme.indexOf('\n### ', start + 1)).replace(/\s+/g, ' ')
  for (const said of [
    /already set/,
    /hoai sandbox on/,
    /Ctrl-C/,
    /Ctrl-D/,
    /by hand/,
    /HOAI_ROOT_SANDBOX=1/,
    /never an `IS_SANDBOX` line/,
    /the service never sees/,
    /stays/,
    /nothing of the agent was written/,
  ]) {
    assert.match(section, said)
  }
  // After the marker fix: handed on with tmux or without, and only beside hoai's own value.
  assert.match(section, /hands it on to hoai, with tmux or without, and the marker reaches hoai only beside hoai's own value/)
  assert.match(section, /reaches hoai with no marker, with tmux or without, so it stays, even after `--sandbox` and then `hoai sandbox off`/)
  assert.doesNotMatch(section, /hands it on through its tmux session/, 'not tmux only')
  assert.doesNotMatch(section, /stops with nothing changed/)
  assert.doesNotMatch(section, dashes, 'no em or en dashes')
})

test('hoai-core says what the marker means now: the unit has no IS_SANDBOX line, the marker says the value run.sh made from it is hoai\'s own', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const core = readFileSync(join(root, 'bin', 'hoai-core.mjs'), 'utf8')
  const doc = core.slice(core.lastIndexOf('/**', core.indexOf('export function childEnvWithoutSupervision')), core.indexOf('export function childEnvWithoutSupervision')).replace(/\s*\*\s*/g, ' ')
  assert.doesNotMatch(doc, /the unit's IS_SANDBOX=1/)
  assert.match(doc, /the IS_SANDBOX=1 run\.sh made from it is hoai's own/)
})

// -- Ctrl-C at the question stops ------------------------------------------------------------

/** A terminal stand in: readline runs in terminal mode (raw keys), as it does on a real TTY. */
function fakeTerminal() {
  const input = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (on: boolean) => unknown }
  input.isTTY = true
  input.setRawMode = () => input
  const output = new PassThrough() as PassThrough & { isTTY: boolean; columns: number }
  output.isTTY = true
  output.columns = 200
  let shown = ''
  output.on('data', (chunk) => { shown += String(chunk) })
  return { input, output, shown: () => shown }
}

test('askYesNo: Ctrl-C at the question resolves "stopped", not "no answer"', async () => {
  const term = fakeTerminal()
  const answer = askYesNo(ROOT_SANDBOX_QUESTION, { input: term.input, output: term.output })
  await new Promise((r) => setImmediate(r))
  assert.match(term.shown(), /\(yes\/no\)/)
  term.input.write('\x03')
  assert.equal(await answer, 'stopped')
  // The other answers on the same kind of terminal are unchanged.
  const yes = fakeTerminal()
  const said = askYesNo(ROOT_SANDBOX_QUESTION, { input: yes.input, output: yes.output })
  await new Promise((r) => setImmediate(r))
  yes.input.write('yes\r')
  assert.equal(await said, true)
})

test('resolveRootSandbox: a stopped question stores nothing, sets nothing, and says it stopped', async (t) => {
  const home = tempHome(t)
  const out = printer()
  const r = await resolveRootSandbox({ platform: 'linux', uid: 0, home, flag: false, interactive: true, ask: async () => 'stopped' as never, print: out.print })
  assert.equal(r, 'stopped')
  assert.equal(existsSync(rootSandboxPath(home)), false)
})

test('hoai: Ctrl-C at the question stops hoai with 130, starts nothing, stores nothing', async (t) => {
  const m = agentMachine(t)
  const r = await m.launch([], { tty: true, answers: ['stopped' as never] })
  assert.equal(r.code, 130, r.printed.join('\n'))
  assert.equal(r.spawns.length, 0, 'no agent was started')
  assert.equal(existsSync(rootSandboxPath(m.home)), false)
  assert.ok(r.printed.some((l) => /stopped at the sandbox question/i.test(l) && /nothing was/.test(l)), r.printed.join('\n'))
  // And the next launch asks again: nothing was decided.
  const next = await m.launch([], { tty: true, answers: [true] })
  assert.deepEqual(next.asked, [ROOT_SANDBOX_QUESTION])
})

test('hoai-agent-service sandbox: Ctrl-C at the question answers sandbox=stopped, stores nothing', async (t) => {
  const home = tempHome(t)
  const r = await service(['sandbox', '--os', 'Linux', '--uid', '0', '--flag', '0'], home, { interactive: true, answers: ['stopped'] })
  assert.equal(r.code, 0, 'an answer, so bash reads it and does not try the next runtime')
  assert.deepEqual(r.out, ['sandbox=stopped'])
  assert.equal(existsSync(rootSandboxPath(home)), false)
})

/** expect on a real pseudo terminal: spawn, wait for the question, send a key (Ctrl-C by default), report what came out and the exit code. */
function ctrlCOnPty(command: string[], env: Record<string, string>, key = '\\x03') {
  const quoted = command.map((a) => `{${a}}`).join(' ')
  const script = [
    'set timeout 30',
    `spawn ${quoted}`,
    'expect {',
    '  "(yes/no) " {}',
    '  timeout { puts "NO_QUESTION"; exit 3 }',
    '  eof { puts "NO_QUESTION"; exit 3 }',
    '}',
    `send "${key}"`,
    'expect eof',
    'set result [wait]',
    'puts "EXIT=[lindex $result 3]"',
  ].join('\n')
  const r = spawnSync('expect', ['-c', script], { encoding: 'utf8', env: { ...env }, timeout: 60_000 })
  return { out: String(r.stdout ?? '') + String(r.stderr ?? ''), status: r.status }
}

function onPath(name: string): string | null {
  const r = spawnSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8' })
  return String(r.stdout ?? '').trim() || null
}

function runtimes(): string[] {
  const list = [process.execPath]
  const bun = onPath('bun') ?? (existsSync(join(String(process.env.HOME ?? ''), '.bun', 'bin', 'bun')) ? join(String(process.env.HOME), '.bun', 'bin', 'bun') : null)
  if (bun) list.push(bun)
  return list
}

test('real terminal: Ctrl-C at the installer helper\'s question gives sandbox=stopped and stores nothing, on node and bun', (t) => {
  if (process.platform === 'win32' || !onPath('expect')) return t.skip('needs expect on a POSIX host')
  const helper = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'hoai-agent-service.mjs')
  for (const rt of runtimes()) {
    const home = tempHome(t)
    const r = ctrlCOnPty([rt, helper, 'sandbox', '--os', 'Linux', '--uid', '0', '--flag', '0'], { HOME: home, PATH: '/usr/bin:/bin' })
    assert.doesNotMatch(r.out, /NO_QUESTION/, `${rt}: ${r.out}`)
    assert.match(r.out, /sandbox=stopped/, `${rt}: ${r.out}`)
    assert.match(r.out, /EXIT=0/, `${rt}: ${r.out}`)
    assert.equal(existsSync(rootSandboxPath(home)), false, rt)
  }
})

test('real terminal: EOF (Ctrl-D) at the installer helper\'s question prints the no answer line and sandbox=0, stores nothing, on node and bun', (t) => {
  if (process.platform === 'win32' || !onPath('expect')) return t.skip('needs expect on a POSIX host')
  const helper = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'hoai-agent-service.mjs')
  for (const rt of runtimes()) {
    const home = tempHome(t)
    const r = ctrlCOnPty([rt, helper, 'sandbox', '--os', 'Linux', '--uid', '0', '--flag', '0'], { HOME: home, PATH: '/usr/bin:/bin' }, '\\x04')
    assert.doesNotMatch(r.out, /NO_QUESTION/, `${rt}: ${r.out}`)
    assert.match(r.out, /No answer[^\n]*nothing was saved[^\n]*the next run in a terminal asks again/, `${rt}: ${r.out}`)
    assert.match(r.out, /sandbox=0/, `${rt}: ${r.out}`)
    assert.match(r.out, /EXIT=0/, `${rt}: ${r.out}`)
    assert.equal(existsSync(rootSandboxPath(home)), false, rt)
  }
})

test('real terminal: EOF (Ctrl-D) at hoai\'s question prints the no answer line, then starts the agent without IS_SANDBOX=1', (t) => {
  if (process.platform === 'win32' || !onPath('expect')) return t.skip('needs expect on a POSIX host')
  const m = agentMachine(t)
  const r = ctrlCOnPty(...hoaiOnPty(m), '\\x04')
  assert.doesNotMatch(r.out, /NO_QUESTION/, r.out)
  assert.match(r.out, /No answer[^\n]*nothing was saved[^\n]*the next run in a terminal asks again/, r.out)
  assert.match(r.out, /CHILD_READY IS_SANDBOX=unset/, r.out)
  assert.match(r.out, /HOAI_EXIT=0/, r.out)
  assert.equal(existsSync(rootSandboxPath(m.home)), false)
})

/** The real hoai main on a pseudo terminal, root on Linux, a recorded child: the command and env for ctrlCOnPty. */
function hoaiOnPty(m: ReturnType<typeof agentMachine>): [string[], Record<string, string>] {
  const driver = join(m.folder, 'drive-hoai.mjs')
  const core = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'hoai-core.mjs')).href
  writeFileSync(
    driver,
    [
      `import { EventEmitter } from 'node:events'`,
      `import { main } from ${JSON.stringify(core)}`,
      `const [home, cwd, bin] = process.argv.slice(2)`,
      `const code = await main([], {`,
      `  platform: 'linux', uid: 0, env: { PATH: bin }, home, cwd, scriptDir: ${JSON.stringify(CLONE_SCRIPT_DIR)},`,
      `  listProcesses: () => [], registerHooks: () => {}, preseedTrust: () => {}, signals: new EventEmitter(),`,
      `  healthyMs: 60000, hasExpect: true,`,
      `  spawnImpl: (_f, _a, o) => { console.log('CHILD_READY IS_SANDBOX=' + (o?.env?.IS_SANDBOX ?? 'unset')); const c = new EventEmitter(); c.kill = () => {}; setImmediate(() => c.emit('exit', 0, null)); return c },`,
      `})`,
      `console.log('HOAI_EXIT=' + code)`,
      `process.exit(code)`,
      '',
    ].join('\n'),
  )
  const bin = String(spawnSync('/bin/sh', ['-c', 'dirname "$(command -v expect)"'], { encoding: 'utf8' }).stdout).trim()
  return [[process.execPath, driver, m.home, m.folder, bin], { HOME: m.home, PATH: '/usr/bin:/bin' }]
}

test('real terminal: Ctrl-C at hoai\'s question exits 130 and never starts the agent', (t) => {
  if (process.platform === 'win32' || !onPath('expect')) return t.skip('needs expect on a POSIX host')
  const m = agentMachine(t)
  const driver = join(m.folder, 'drive-hoai.mjs')
  const core = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'hoai-core.mjs')).href
  writeFileSync(
    driver,
    [
      `import { EventEmitter } from 'node:events'`,
      `import { main } from ${JSON.stringify(core)}`,
      `const [home, cwd, bin] = process.argv.slice(2)`,
      `const code = await main([], {`,
      `  platform: 'linux', uid: 0, env: { PATH: bin }, home, cwd, scriptDir: ${JSON.stringify(CLONE_SCRIPT_DIR)},`,
      `  listProcesses: () => [], registerHooks: () => {}, preseedTrust: () => {}, signals: new EventEmitter(),`,
      `  healthyMs: 60000, hasExpect: true,`,
      `  spawnImpl: () => { console.log('CHILD_READY'); const c = new EventEmitter(); c.kill = () => {}; setImmediate(() => c.emit('exit', 0, null)); return c },`,
      `})`,
      `console.log('HOAI_EXIT=' + code)`,
      `process.exit(code)`,
      '',
    ].join('\n'),
  )
  const bin = String(spawnSync('/bin/sh', ['-c', 'dirname "$(command -v expect)"'], { encoding: 'utf8' }).stdout).trim()
  const r = ctrlCOnPty([process.execPath, driver, m.home, m.folder, bin], { HOME: m.home, PATH: '/usr/bin:/bin' })
  assert.doesNotMatch(r.out, /NO_QUESTION/, r.out)
  assert.doesNotMatch(r.out, /CHILD_READY/, `the agent must not start: ${r.out}`)
  assert.match(r.out, /HOAI_EXIT=130/, r.out)
  assert.match(r.out, /EXIT=130/, r.out)
  assert.equal(existsSync(rootSandboxPath(m.home)), false)
})

test('a stored answer file that is not ours (garbage, another shape) is no answer', (t) => {
  const home = tempHome(t)
  mkdirSync(join(home, '.bgos-agent'), { recursive: true })
  for (const body of ['', 'yes', '{"answer":"maybe"}', '[1]', '{"answer":true}']) {
    writeFileSync(rootSandboxPath(home), body)
    assert.equal(readRootSandbox(home), null, body)
  }
})

// -- hoai: the direct launch ------------------------------------------------------------

interface Spawned {
  file: string
  args: string[]
  opts: { env?: Record<string, string | undefined> } & Record<string, unknown>
}

function exitingChild(code = 0) {
  const child = new EventEmitter() as EventEmitter & { kill: () => void }
  child.kill = () => child.emit('exit', null, 'SIGTERM')
  setImmediate(() => child.emit('exit', code, null))
  return child
}

function agentMachine(t: TestContext) {
  const home = tempHome(t)
  const folder = mkdtempSync(join(tmpdir(), 'hoai-sandbox-agent-'))
  const bin = mkdtempSync(join(tmpdir(), 'hoai-sandbox-bin-'))
  t.after(() => {
    rmSync(folder, { recursive: true, force: true })
    rmSync(bin, { recursive: true, force: true })
  })
  writeFileSync(join(bin, 'expect'), '')
  writeFileSync(join(folder, FOLDER_PIN_FILE), '871\n')
  mkdirSync(join(home, '.bgos-agent'), { recursive: true })
  const launch = async (
    argv: string[],
    o: { platform?: string; uid?: number | null; tty?: boolean; answers?: Array<boolean | null>; env?: Record<string, string | undefined> } = {},
  ) => {
    const spawns: Spawned[] = []
    const asked: string[] = []
    const printed: string[] = []
    const answers = [...(o.answers ?? [])]
    const env: Record<string, string | undefined> = { PATH: bin, ...(o.env ?? {}) }
    const code = await main(argv, {
      platform: o.platform ?? 'linux',
      uid: o.uid === undefined ? 0 : o.uid,
      env,
      home,
      cwd: folder,
      scriptDir: CLONE_SCRIPT_DIR,
      listProcesses: () => [],
      print: (line: string) => printed.push(line),
      registerHooks: () => {},
      preseedTrust: () => {},
      signals: new EventEmitter(),
      stdinIsTTY: o.tty ?? true,
      stdoutIsTTY: o.tty ?? true,
      askSandbox: async (question: string) => {
        asked.push(question)
        return answers.length > 0 ? answers.shift()! : null
      },
      healthyMs: 60_000,
      hasExpect: true,
      spawnImpl: ((file: string, args: readonly string[], opts: Spawned['opts']) => {
        spawns.push({ file, args: [...args], opts })
        return exitingChild(0)
      }) as never,
    } as never)
    const childEnv = spawns[0]?.opts.env ?? env
    return { code, spawns, asked, printed, childEnv, env }
  }
  return { home, folder, launch }
}

test('hoai as root on Linux: asks once, and Yes puts IS_SANDBOX=1 in the launch env, this launch and the next, with no second question', async (t) => {
  const m = agentMachine(t)
  const first = await m.launch([], { answers: [true] })
  assert.equal(first.code, 0, first.printed.join('\n'))
  assert.deepEqual(first.asked, [ROOT_SANDBOX_QUESTION])
  assert.equal(first.spawns.length, 1, 'claude (under expect) was started')
  assert.equal(first.childEnv.IS_SANDBOX, '1', 'the launch env carries IS_SANDBOX=1')
  assert.equal(readRootSandbox(m.home), 'yes')
  const second = await m.launch([], { answers: [false] })
  assert.deepEqual(second.asked, [], 'not asked again')
  assert.equal(second.childEnv.IS_SANDBOX, '1')
})

test('hoai as root on Linux: No leaves IS_SANDBOX off, and is not asked again', async (t) => {
  const m = agentMachine(t)
  const first = await m.launch([], { answers: [false] })
  assert.equal(first.asked.length, 1)
  assert.equal('IS_SANDBOX' in first.childEnv, false)
  const second = await m.launch([], { answers: [true] })
  assert.deepEqual(second.asked, [])
  assert.equal('IS_SANDBOX' in second.childEnv, false)
  assert.equal(readRootSandbox(m.home), 'no')
})

test('hoai as a normal user on Linux, or on macOS (even as root), or on Windows: never asks, never sets IS_SANDBOX', async (t) => {
  for (const c of [{ platform: 'linux', uid: 1000 }, { platform: 'darwin', uid: 0 }, { platform: 'darwin', uid: 501 }]) {
    const m = agentMachine(t)
    const r = await m.launch([], { ...c, answers: [true] })
    assert.deepEqual(r.asked, [], JSON.stringify(c))
    assert.equal('IS_SANDBOX' in r.childEnv, false, JSON.stringify(c))
    assert.equal(existsSync(rootSandboxPath(m.home)), false, JSON.stringify(c))
  }
})

test('hoai --sandbox: Yes with no question, IS_SANDBOX=1 in the launch env, stored for the next launch', async (t) => {
  const m = agentMachine(t)
  const r = await m.launch(['--sandbox'], { tty: false })
  assert.equal(r.code, 0, r.printed.join('\n'))
  assert.deepEqual(r.asked, [])
  assert.equal(r.childEnv.IS_SANDBOX, '1')
  assert.equal(readRootSandbox(m.home), 'yes')
  const next = await m.launch([], { tty: false })
  assert.equal(next.childEnv.IS_SANDBOX, '1')
})

test('hoai with no terminal, no stored answer and no flag: IS_SANDBOX is not set, and one line says how (the flag)', async (t) => {
  const m = agentMachine(t)
  const r = await m.launch([], { tty: false, answers: [true] })
  assert.deepEqual(r.asked, [])
  assert.equal('IS_SANDBOX' in r.childEnv, false)
  assert.equal(r.printed.filter((l) => l === ROOT_SANDBOX_NO_TTY_LINE).length, 1, r.printed.join('\n'))
  assert.equal(existsSync(rootSandboxPath(m.home)), false)
})

test('hoai with IS_SANDBOX=1 already in the owner\'s shell and nothing stored: no question, the value reaches claude, one line naming hoai sandbox on', async (t) => {
  const m = agentMachine(t)
  const r = await m.launch([], { tty: true, answers: [false], env: { IS_SANDBOX: '1' } })
  assert.equal(r.code, 0, r.printed.join('\n'))
  assert.deepEqual(r.asked, [], 'the owner already decided by hand')
  assert.equal(r.childEnv.IS_SANDBOX, '1')
  assert.equal(r.printed.includes(ROOT_SANDBOX_NO_TTY_LINE), false)
  assert.equal(r.printed.filter((l) => /hoai sandbox on/.test(l)).length, 1, r.printed.join('\n'))
  assert.equal(existsSync(rootSandboxPath(m.home)), false)
})

test('an upgraded service whose owner set IS_SANDBOX=1 by hand, nothing stored: no false no-TTY line on its start, one line naming hoai sandbox on', async (t) => {
  const m = agentMachine(t)
  const r = await m.launch([], { tty: true, env: { HOAI_SUPERVISED: '1', HOAI_SUPERVISED_ASSISTANT_ID: '871', IS_SANDBOX: '1' } })
  assert.equal(r.childEnv.IS_SANDBOX, '1')
  assert.equal(r.printed.includes(ROOT_SANDBOX_NO_TTY_LINE), false, r.printed.join('\n'))
  assert.equal(r.printed.filter((l) => /hoai sandbox on/.test(l)).length, 1, r.printed.join('\n'))
})

test('a supervised launch (the service, whose tmux pane IS a terminal) never asks', async (t) => {
  const m = agentMachine(t)
  const r = await m.launch([], { tty: true, answers: [true], env: { HOAI_SUPERVISED: '1', HOAI_SUPERVISED_ASSISTANT_ID: '871' } })
  assert.deepEqual(r.asked, [], 'nobody sits at a service\'s pane to answer')
  assert.equal('IS_SANDBOX' in r.childEnv, false)
  assert.ok(r.printed.includes(ROOT_SANDBOX_NO_TTY_LINE))
})

test('hoai sandbox off undoes it: stored No, the next launch has no IS_SANDBOX, and a service launch drops the one its unit carries', async (t) => {
  const m = agentMachine(t)
  await m.launch(['--sandbox'], { tty: false })
  assert.equal(readRootSandbox(m.home), 'yes')
  const off = await m.launch(['sandbox', 'off'], { tty: true })
  assert.equal(off.code, 0)
  assert.equal(off.spawns.length, 0, 'the sandbox command launches nothing')
  assert.equal(readRootSandbox(m.home), 'no')
  const next = await m.launch([], { answers: [true] })
  assert.deepEqual(next.asked, [], 'off is an answer: not asked again')
  assert.equal('IS_SANDBOX' in next.childEnv, false)
  // The always-on unit written while it was on still has hoai's marker
  // Environment="HOAI_ROOT_SANDBOX=1", which run.sh hands on as IS_SANDBOX=1 plus the marker.
  const service = await m.launch([], { env: { HOAI_SUPERVISED: '1', HOAI_SUPERVISED_ASSISTANT_ID: '871', IS_SANDBOX: '1', HOAI_ROOT_SANDBOX: '1' } })
  assert.equal(service.spawns.length, 1)
  assert.equal('IS_SANDBOX' in service.childEnv, false, 'after off, a service restart starts claude without it')
  assert.equal('HOAI_ROOT_SANDBOX' in service.childEnv, false, 'the marker is hoai\'s, never claude\'s')
  assert.ok(service.printed.some((l) => /starts without the IS_SANDBOX=1 hoai put in its service/.test(l)), service.printed.join('\n'))
  const on = await m.launch(['sandbox', 'on'], { tty: true })
  assert.equal(on.code, 0)
  assert.equal(readRootSandbox(m.home), 'yes')
})

test('hoai sandbox off says a value you set by hand yourself stays, and where to remove it (your shell, your own systemd override)', async (t) => {
  const m = agentMachine(t)
  const off = await m.launch(['sandbox', 'off'], { tty: true })
  assert.equal(off.code, 0, off.printed.join('\n'))
  const said = off.printed.filter((l) => /by hand yourself/.test(l))
  assert.equal(said.length, 1, off.printed.join('\n'))
  assert.match(said[0]!, /IS_SANDBOX=1/)
  assert.match(said[0]!, /stays/)
  assert.match(said[0]!, /remove it there/)
  assert.match(said[0]!, /your shell/)
  assert.match(said[0]!, /systemd override/)
  assert.ok(said[0]!.includes('~/.config/systemd/user/'), said[0])
  assert.doesNotMatch(said[0]!, /\n/)
})

test('a stored No never removes an IS_SANDBOX the owner set by hand in the service (no hoai marker beside it)', async (t) => {
  // An upgraded box: the owner put IS_SANDBOX=1 in their own systemd override before hoai
  // asked anything. Then a No is stored (asked in a terminal, or hoai sandbox off).
  const m = agentMachine(t)
  mkdirSync(join(m.home, '.bgos-agent'), { recursive: true })
  writeFileSync(rootSandboxPath(m.home), JSON.stringify({ answer: 'no' }))
  const service = await m.launch([], { env: { HOAI_SUPERVISED: '1', HOAI_SUPERVISED_ASSISTANT_ID: '871', IS_SANDBOX: '1' } })
  assert.equal(service.spawns.length, 1)
  assert.equal(service.childEnv.IS_SANDBOX, '1', 'the owner\'s own value survives the No')
  assert.equal(service.printed.some((l) => /starts without the IS_SANDBOX=1/.test(l)), false, service.printed.join('\n'))
  // The marker with any other value is not the marker.
  const other = await m.launch([], { env: { HOAI_SUPERVISED: '1', HOAI_SUPERVISED_ASSISTANT_ID: '871', IS_SANDBOX: '1', HOAI_ROOT_SANDBOX: 'yes' } })
  assert.equal(other.childEnv.IS_SANDBOX, '1')
  assert.equal('HOAI_ROOT_SANDBOX' in other.childEnv, false)
})

test('the marker never reaches claude, whatever the answer', async (t) => {
  const m = agentMachine(t)
  await m.launch(['--sandbox'], { tty: false })
  const r = await m.launch([], { env: { HOAI_SUPERVISED: '1', HOAI_SUPERVISED_ASSISTANT_ID: '871', IS_SANDBOX: '1', HOAI_ROOT_SANDBOX: '1' } })
  assert.equal(r.childEnv.IS_SANDBOX, '1')
  assert.equal('HOAI_ROOT_SANDBOX' in r.childEnv, false)
})

test('hoai sandbox on is refused where it does not apply (macOS, non root Linux) and stores nothing', async (t) => {
  for (const c of [{ platform: 'darwin', uid: 0 }, { platform: 'linux', uid: 1000 }]) {
    const m = agentMachine(t)
    const r = await m.launch(['sandbox', 'on'], c)
    assert.equal(r.code, 1, JSON.stringify(c))
    assert.equal(existsSync(rootSandboxPath(m.home)), false)
  }
})

test('hoai sandbox off where it does not apply (macOS, non root Linux, Windows): the does-not-apply line, nothing stored, exit 0', async (t) => {
  for (const c of [{ platform: 'darwin', uid: 0 }, { platform: 'darwin', uid: 501 }, { platform: 'linux', uid: 1000 }, { platform: 'win32', uid: null }]) {
    const m = agentMachine(t)
    const r = await m.launch(['sandbox', 'off'], c)
    assert.equal(r.code, 0, JSON.stringify(c))
    assert.equal(r.spawns.length, 0)
    assert.equal(existsSync(rootSandboxPath(m.home)), false, `nothing stored: ${JSON.stringify(c)}`)
    assert.deepEqual(r.printed, ['[hoai] Sandbox mode does not apply here: it is only for a Linux computer running as root.'], JSON.stringify(c))
  }
})

test('a user\'s own IS_SANDBOX is never removed outside the service, on any platform', async (t) => {
  const m = agentMachine(t)
  await m.launch(['sandbox', 'off'])
  const r = await m.launch([], { env: { IS_SANDBOX: '1' } })
  assert.equal(r.childEnv.IS_SANDBOX, '1', 'typed by the owner in their own terminal: theirs')
  const mac = agentMachine(t)
  const d = await mac.launch([], { platform: 'darwin', uid: 501, env: { IS_SANDBOX: '1' } })
  assert.equal(d.childEnv.IS_SANDBOX, '1')
})

test('routing: --sandbox is a run flag that combines with the others; sandbox on|off is its own command', () => {
  assert.deepEqual(resolveHoaiAction(['--sandbox']), { action: 'run', rest: [], fresh: false, force: false, sandbox: true })
  assert.deepEqual(resolveHoaiAction(['run', '--new', '--sandbox']), { action: 'run', rest: [], fresh: true, force: false, sandbox: true })
  assert.deepEqual(resolveHoaiAction(['--keep-alive', '--sandbox']), { action: 'run', rest: [], fresh: false, force: false, keepAlive: true, sandbox: true })
  assert.deepEqual(resolveHoaiAction([]), { action: 'run', rest: [], fresh: false, force: false }, 'no flag, no new key')
  assert.deepEqual(resolveHoaiAction(['sandbox', 'off']), { action: 'sandbox', rest: ['off'], fresh: false, force: false })
})

// -- hoai doctor ----------------------------------------------------------------------------

test('hoai doctor: one line when sandbox mode is on, none when it is off', () => {
  // Only the sandbox probe matters here; every other row reports its own probe as missing.
  const rows = (probes: object) => buildDoctorRows(probes as never)
  const on = rows({ sandbox: { on: true } }).filter((r) => r.id === 'sandbox')
  assert.equal(on.length, 1)
  assert.match(on[0]!.detail, /IS_SANDBOX=1/)
  assert.match(on[0]!.detail, /hoai sandbox off/)
  const table = renderDoctorTable(rows({ sandbox: { on: true } }))
  assert.equal(table.split('\n').filter((l) => /Sandbox mode/.test(l)).length, 1, table)
  assert.doesNotMatch(table, /Fix \(Sandbox mode\)/, 'a line, not a failure')
  assert.equal(rows({ sandbox: { on: false } }).some((r) => r.id === 'sandbox'), false)
  assert.equal(rows({}).some((r) => r.id === 'sandbox'), false)
})

// -- hoai-agent install: the bash installer's helper ------------------------------------------

async function service(args: string[], home: string, deps: { interactive?: boolean; answers?: Array<boolean | null | string>; env?: Record<string, string> } = {}) {
  const out: string[] = []
  const err: string[] = []
  const asked: string[] = []
  const answers = [...(deps.answers ?? [])]
  const code = await serviceMain(args, {
    env: { HOME: home, ...(deps.env ?? {}) },
    out: (l: string) => out.push(l),
    err: (l: string) => err.push(l),
    interactive: deps.interactive ?? false,
    ask: async (q: string) => {
      asked.push(q)
      return answers.length > 0 ? answers.shift()! : null
    },
  } as never)
  return { code, out, err, asked }
}

test('hoai-agent-service sandbox: the installer gets the same decision (ask once as root on Linux, --flag 1 skips it, no TTY never sets it)', async (t) => {
  const home = tempHome(t)
  const noTty = await service(['sandbox', '--os', 'Linux', '--uid', '0', '--flag', '0'], home)
  assert.equal(noTty.code, 0)
  assert.deepEqual(noTty.out, ['sandbox=0'])
  assert.deepEqual(noTty.err, [ROOT_SANDBOX_NO_TTY_LINE])
  assert.equal(existsSync(rootSandboxPath(home)), false)

  const asked = await service(['sandbox', '--os', 'Linux', '--uid', '0', '--flag', '0'], home, { interactive: true, answers: [true] })
  assert.deepEqual(asked.asked, [ROOT_SANDBOX_QUESTION])
  assert.deepEqual(asked.out, ['sandbox=1'])
  const again = await service(['sandbox', '--os', 'Linux', '--uid', '0', '--flag', '0'], home, { interactive: true, answers: [false] })
  assert.deepEqual(again.asked, [])
  assert.deepEqual(again.out, ['sandbox=1'])

  const flagged = tempHome(t)
  const f = await service(['sandbox', '--os', 'Linux', '--uid', '0', '--flag', '1'], flagged)
  assert.deepEqual(f.out, ['sandbox=1'])
  assert.deepEqual(f.asked, [])
  assert.equal(JSON.parse(readFileSync(rootSandboxPath(flagged), 'utf8')).answer, 'yes')

  for (const c of [['--os', 'Darwin', '--uid', '0'], ['--os', 'Linux', '--uid', '1000']]) {
    const h = tempHome(t)
    const r = await service(['sandbox', ...c, '--flag', '0'], h, { interactive: true, answers: [true] })
    assert.deepEqual(r.out, ['sandbox=0'], c.join(' '))
    assert.deepEqual(r.asked, [], c.join(' '))
  }
})

test('hoai-agent-service sandbox with IS_SANDBOX=1 in the installer\'s own shell and nothing stored: it asks for the service anyway (the service never sees that shell), and a Yes gives sandbox=1', async (t) => {
  // The review's case: root's shell exports IS_SANDBOX=1 (say from /root/.bashrc), a person at the terminal.
  const home = tempHome(t)
  const r = await service(['sandbox', '--os', 'Linux', '--uid', '0', '--flag', '0'], home, { interactive: true, answers: [true], env: { IS_SANDBOX: '1' } })
  assert.equal(r.code, 0)
  assert.deepEqual(r.asked, [ROOT_SANDBOX_QUESTION], 'asked: the shell\'s value never reaches the service')
  assert.deepEqual(r.out, ['sandbox=1'])
  assert.equal(readRootSandbox(home), 'yes')
  assert.equal(r.err.some((l) => /already set/.test(l)), false, r.err.join(' | '))
  // A No is stored as a No, as without the shell value.
  const no = tempHome(t)
  const n = await service(['sandbox', '--os', 'Linux', '--uid', '0', '--flag', '0'], no, { interactive: true, answers: [false], env: { IS_SANDBOX: '1' } })
  assert.deepEqual(n.asked, [ROOT_SANDBOX_QUESTION])
  assert.deepEqual(n.out, ['sandbox=0'])
  assert.equal(readRootSandbox(no), 'no')
  // No terminal: the one line naming --sandbox, not "already set" (nothing is set for the service).
  const quiet = tempHome(t)
  const q = await service(['sandbox', '--os', 'Linux', '--uid', '0', '--flag', '0'], quiet, { interactive: false, env: { IS_SANDBOX: '1' } })
  assert.deepEqual(q.out, ['sandbox=0'])
  assert.deepEqual(q.err, [ROOT_SANDBOX_NO_TTY_LINE])
  assert.equal(existsSync(rootSandboxPath(quiet)), false)
})
