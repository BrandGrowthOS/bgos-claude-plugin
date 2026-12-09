/**
 * Root sandbox through the always-on service (board 7336de6, a field report of
 * 2026-12-08): the unit bin/bgos-agent writes has its own fixed environment,
 * so IS_SANDBOX typed in the owner's terminal never reached the service and
 * the agent failed every start. A Yes now puts ONE Environment= line in the
 * unit, and run.sh hands the value to hoai as an `env` ARGUMENT of the tmux
 * command, because a tmux session takes its environment from its SERVER: a
 * server started earlier (or one that survived the stale server kill) keeps
 * the environment it was started with, and would drop a variable that only
 * the client had.
 *
 * Run for real, not read: install_systemd and write_run_sh are cut out of
 * bin/bgos-agent and run with bash in a temp HOME. The unit's own
 * Environment= lines and ExecStart are then parsed and used to run run.sh,
 * which is the exact command systemd runs. tmux, node, ps, lsof, uname,
 * sleep, systemctl and id are recording fakes. The fake tmux runs the pane as
 * a real tmux does: a fresh server (the normal case) hands the pane run.sh's
 * WHOLE environment, the unit's marker included, and a server that was
 * already there hands it only the environment it was started with. So hoai's
 * environment is checked on both paths, and with no tmux at all.
 *
 * Run: npx tsx --test test/bgos-agent.sandbox.test.ts
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'

import { resolvePosixBash } from './helpers/posix-bash.ts'

// Spelled here rather than imported, so each case below fails on its own before lib/root-sandbox.mjs exists.
const rootSandboxPath = (home: string) => join(home, '.bgos-agent', 'root-sandbox.json')

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const agentSource = readFileSync(join(repoRoot, 'bin', 'bgos-agent'), 'utf8')
const BASH = (() => {
  const found = process.platform === 'win32' ? null : resolvePosixBash()
  if (!found || found.startsWith('/')) return found
  return String(spawnSync(found, ['-c', 'command -v bash'], { encoding: 'utf8' }).stdout ?? '').trim() || null
})()
const TOOLS = ['date', 'cat', 'awk', 'sed', 'head', 'tail', 'readlink', 'rm', 'mkdir', 'dirname']

function ready(t: TestContext): boolean {
  if (BASH) return true
  t.skip(process.platform === 'win32' ? 'bin/bgos-agent is the macOS and Linux installer' : 'no bash')
  return false
}

/** One shell function cut out of bin/bgos-agent: from `name() {` to the first line that is just `}`. */
function fn(name: string): string {
  const lines = agentSource.split('\n')
  const start = lines.findIndex((l) => l.startsWith(`${name}() {`))
  assert.ok(start >= 0, `${name} not found in bin/bgos-agent`)
  const end = lines.findIndex((l, i) => i > start && l === '}')
  return lines.slice(start, end + 1).join('\n')
}

/** write_run_sh: its body is a quoted heredoc, so it ends at the `}` after the `SH` terminator. */
function writeRunShSource(): string {
  const lines = agentSource.split('\n')
  const start = lines.findIndex((l) => l.startsWith('write_run_sh() {'))
  const term = lines.findIndex((l, i) => i > start && l === 'SH')
  const end = lines.findIndex((l, i) => i > term && l === '}')
  assert.ok(start >= 0 && term > start && end > term, 'write_run_sh has the shape this harness cuts')
  return lines.slice(start, end + 1).join('\n')
}

function realTool(name: string): string {
  return String(spawnSync(BASH!, ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout ?? '').trim()
}

const RECORD = (name: string) => `{ printf '%s' '${name}'; for a in "$@"; do printf '\\t%s' "$a"; done; printf '\\n'; } >> "$LOG"`

function machine(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hoai-sandbox-unit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const state = join(home, '.bgos-agent', '42')
  const workdir = join(root, 'agent work')
  const bin = join(root, 'fakebin')
  const tools = join(root, 'tools')
  const fake = join(root, 'fake')
  const log = join(root, 'calls.log')
  for (const d of [state, workdir, bin, tools, fake]) mkdirSync(d, { recursive: true })
  for (const name of TOOLS) {
    const real = realTool(name)
    assert.ok(real, `${name} must exist on this machine`)
    symlinkSync(real, join(tools, name))
  }
  const script = (name: string, body: string) => {
    const path = join(bin, name)
    writeFileSync(path, `#!/bin/sh\n${body}\n`)
    chmodSync(path, 0o755)
    return path
  }
  // tmux. A session's environment is its SERVER's (man tmux: "When the server is started, tmux
  // copies the environment into the global environment"), merged into the pane command's.
  // A FRESH server, the normal case (run.sh kills the old one first), is started by run.sh's own
  // call, so the pane gets run.sh's WHOLE environment: the unit's marker and the owner's
  // override included, whatever the command line says. FAKE/stale is a server already on the
  // socket, started by an earlier run with only HOME, PATH, LOG and FAKE, plus whatever
  // FAKE/stale-env lists (that earlier run's own environment). FAKE/kill-fails makes it survive
  // kill-server.
  script(
    'tmux',
    `${RECORD('tmux')}
[ "$1" = "-f" ] && shift 2
sub=""
[ "$1" = "-L" ] && sub="$3"
case "$sub" in
  list-sessions) [ -f "$FAKE/stale" ] && exit 0; exit 1 ;;
  kill-server) [ -f "$FAKE/kill-fails" ] && exit 1; rm -f "$FAKE/stale"; exit 0 ;;
  new-session)
    shift 3
    dir="."
    while [ $# -gt 0 ]; do
      case "$1" in -d) shift ;; -s|-x|-y) shift 2 ;; -c) dir="$2"; shift 2 ;; *) break ;; esac
    done
    if [ -f "$FAKE/stale" ]; then
      echo "new-session joined an existing server" >> "$LOG"
      old=""
      [ -f "$FAKE/stale-env" ] && old="$(cat "$FAKE/stale-env")"
      ( cd "$dir" && /usr/bin/env -i HOME="$HOME" PATH="$PATH" LOG="$LOG" FAKE="$FAKE" $old "$@" ) > "$FAKE/pane" 2>&1
    else
      ( cd "$dir" && "$@" ) > "$FAKE/pane" 2>&1
    fi
    exit 0 ;;
  has-session) exit 1 ;;
  *) exit 0 ;;
esac`,
  )
  const fakeNode = script(
    'node',
    `{ printf 'node'; for a in "$@"; do printf '\\t%s' "$a"; done; printf '\\n'; } >> "$LOG"
printf 'node-env\\tIS_SANDBOX=%s\\n' "\${IS_SANDBOX-unset}" >> "$LOG"
printf 'node-marker\\tHOAI_ROOT_SANDBOX=%s\\n' "\${HOAI_ROOT_SANDBOX-unset}" >> "$LOG"
/usr/bin/env | while IFS= read -r l; do printf 'node-envline\\t%s\\n' "$l"; done >> "$LOG"
exit 0`,
  )
  script('ps', `${RECORD('ps')}\nexit 0`)
  script('lsof', `${RECORD('lsof')}\nexit 0`)
  script('uname', 'echo Linux')
  script('sleep', 'exec /bin/sleep 0.01')
  script('systemctl', `${RECORD('systemctl')}\nexit 1`)
  const cloneRoot = join(root, 'clone')
  mkdirSync(join(cloneRoot, 'bin'), { recursive: true })
  writeFileSync(join(cloneRoot, 'bin', 'hoai-core.mjs'), '// stand-in\n')

  /** The unit install_systemd writes for agent 42, with the sandbox answer ($8) given, or none at all. */
  const writeUnit = (sandbox: '1' | '0' | null) => {
    const gen = join(root, `unit-${sandbox ?? 'none'}.sh`)
    writeFileSync(
      gen,
      [
        'set -euo pipefail',
        'ensure_user_bus() { :; }',
        'unit_for() { printf "bgos-agent-%s-home-test" "$1"; }',
        'unitfile_for() { printf "%s/.config/systemd/user/%s.service" "$HOME" "$(unit_for "$1")"; }',
        'legacy_unit_for() { printf "bgos-agent-%s" "$1"; }',
        'legacy_unitfile_for() { printf "%s/.config/systemd/user/%s.service" "$HOME" "$(legacy_unit_for "$1")"; }',
        'undo_rename_dropin() { :; }',
        'file_records_home() { return 1; }',
        'systemd_rename() { :; }',
        'ok() { :; }',
        'die() { echo "die: $*" >&2; exit 1; }',
        'service_note() { :; }',
        fn('systemd_env_line'),
        fn('install_systemd'),
        'install_systemd "$@"',
        '',
      ].join('\n'),
    )
    const args = [gen, '42', workdir, state, '/usr/local/bin:/usr/bin:/bin', '', '', 'absent', ...(sandbox === null ? [] : [sandbox])]
    // systemctl answers non zero to everything, so `enable --now` dies after the unit is written: only the file matters here.
    spawnSync(BASH!, args, { encoding: 'utf8', env: { HOME: home, USER: 'root', PATH: `${bin}:${tools}:/usr/bin:/bin`, LOG: log } })
    const unitFile = join(home, '.config', 'systemd', 'user', 'bgos-agent-42-home-test.service')
    assert.ok(existsSync(unitFile), 'install_systemd wrote the unit')
    const text = readFileSync(unitFile, 'utf8')
    rmSync(unitFile)
    return text
  }

  /** run.sh for agent 42 (a clone topology, the fake node baked), from the real write_run_sh. */
  const writeRunSh = () => {
    const gen = join(root, 'gen-runsh.sh')
    writeFileSync(gen, ['set -euo pipefail', 'SUPERVISOR_GENERATION=2', writeRunShSource(), 'write_run_sh "$@"', ''].join('\n'))
    const out = join(state, 'run.sh')
    const r = spawnSync(BASH!, [gen, out, state, '42', fakeNode, 'clone', '', cloneRoot, 'hoai-42-home-test'], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    return out
  }

  /**
   * What systemd does with the unit: its Environment= lines (plain or quoted, with the \\ \" and %%
   * escapes undone) are the WHOLE environment, and ExecStart runs in WorkingDirectory. PATH is
   * swapped for the fakes (the unit's PATH names real directories), LOG and FAKE are this
   * harness's plumbing; everything else is exactly what the unit sets. `dropIns` are the owner's
   * own `<unit>.service.d/*.conf` files: systemd reads their Environment= lines after the unit's,
   * into the same one environment.
   */
  const runUnit = (unit: string, dropIns: string[] = []) => {
    const env: Record<string, string> = {}
    let execStart = ''
    let cwd = ''
    for (const line of [unit, ...dropIns].join('\n').split('\n')) {
      const quoted = /^Environment="((?:[^"\\]|\\.)*)"$/.exec(line)
      const plain = /^Environment=(.*)$/.exec(line)
      const assignment = quoted ? quoted[1]!.replace(/\\(.)/g, '$1').replace(/%%/g, '%') : plain ? plain[1]! : null
      if (assignment !== null) {
        const eq = assignment.indexOf('=')
        env[assignment.slice(0, eq)] = assignment.slice(eq + 1)
      }
      if (line.startsWith('ExecStart=')) execStart = line.slice('ExecStart='.length)
      if (line.startsWith('WorkingDirectory=')) cwd = line.slice('WorkingDirectory='.length)
    }
    assert.equal(execStart, `/bin/bash "${state}/run.sh"`, 'the command the unit runs')
    assert.equal(cwd, workdir)
    const r = spawnSync(BASH!, [join(state, 'run.sh')], {
      cwd,
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...env, PATH: `${bin}:${tools}`, LOG: log, FAKE: fake },
    })
    assert.ok(r.status !== null, `run.sh did not exit normally: ${r.signal} ${r.stderr}`)
    return { env, status: r.status }
  }

  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => l.split('\t')) : [])
  const agentLog = () => (existsSync(join(state, 'agent.log')) ? readFileSync(join(state, 'agent.log'), 'utf8') : '')
  /** The whole environment hoai (the fake node) was started with by run.sh's tmux command. */
  const hoaiEnv = () => {
    const env: Record<string, string> = {}
    for (const c of calls()) {
      if (c[0] !== 'node-envline') continue
      const line = c.slice(1).join('\t')
      const eq = line.indexOf('=')
      if (eq > 0) env[line.slice(0, eq)] = line.slice(eq + 1)
    }
    return env
  }
  return { root, home, state, workdir, realWorkdir: realpathSync(workdir), bin, tools, fake, fakeNode, cloneRoot, log, writeUnit, writeRunSh, runUnit, calls, agentLog, hoaiEnv, script }
}

/** The owner's own systemd override (`<unit>.service.d/override.conf`), made by hand: IS_SANDBOX=1. */
const OWNER_OVERRIDE = '[Service]\nEnvironment="IS_SANDBOX=1"\n'

/**
 * The real hoai (bin/hoai-core.mjs main), started as the service starts it: with exactly the
 * environment run.sh handed the fake node, root on Linux, `home` as root's home. Only the OS
 * effects are fakes (claude's spawn is recorded). Imported here, not at the top, so the bash
 * cases above stay on their own.
 */
async function hoaiStartsWith(env: Record<string, string>, home: string, folder: string, argv: string[] = []) {
  const { main, FOLDER_PIN_FILE } = await import('../bin/hoai-core.mjs')
  const { EventEmitter } = await import('node:events')
  const expectBin = join(folder, '.fake-expect')
  mkdirSync(expectBin, { recursive: true })
  writeFileSync(join(expectBin, 'expect'), '')
  writeFileSync(join(folder, FOLDER_PIN_FILE), '42\n')
  mkdirSync(join(home, '.bgos-agent'), { recursive: true })
  const spawns: Array<{ env?: Record<string, string | undefined> }> = []
  const printed: string[] = []
  const launchEnv: Record<string, string | undefined> = { ...env, PATH: expectBin }
  const code = await main(argv, {
    platform: 'linux',
    uid: 0,
    env: launchEnv,
    home,
    cwd: folder,
    scriptDir: '/root/bgos-claude-plugin/bin',
    listProcesses: () => [],
    print: (line: string) => printed.push(line),
    registerHooks: () => {},
    preseedTrust: () => {},
    signals: new EventEmitter(),
    stdinIsTTY: true,
    stdoutIsTTY: true,
    askSandbox: async () => null,
    healthyMs: 60_000,
    hasExpect: true,
    spawnImpl: ((_file: string, _args: readonly string[], opts: { env?: Record<string, string | undefined> }) => {
      spawns.push(opts)
      const child = new EventEmitter() as InstanceType<typeof EventEmitter> & { kill: () => void }
      child.kill = () => child.emit('exit', null, 'SIGTERM')
      setImmediate(() => child.emit('exit', 0, null))
      return child
    }) as never,
  } as never)
  return { code, printed, childEnv: spawns[0]?.env }
}

const newSession = (c: string[]) => c[0] === 'tmux' && c.includes('new-session')

test('a Yes puts ONLY the marker in the unit (no IS_SANDBOX line), so an IS_SANDBOX in the service can only be the owner\'s, and changes nothing else', (t) => {
  if (!ready(t)) return
  const m = machine(t)
  const on = m.writeUnit('1')
  const off = m.writeUnit('0')
  const none = m.writeUnit(null)
  const lines = on.split('\n')
  assert.equal(lines.filter((l) => /(^|[^_])IS_SANDBOX/.test(l)).length, 0, `hoai writes no IS_SANDBOX line: ${on}`)
  assert.equal(lines.filter((l) => l.includes('HOAI_ROOT_SANDBOX')).length, 1, on)
  assert.ok(lines.includes('Environment="HOAI_ROOT_SANDBOX=1"'), on)
  assert.ok(on.indexOf('Environment="HOAI_ROOT_SANDBOX=1"') > on.indexOf('[Service]') && on.indexOf('Environment="HOAI_ROOT_SANDBOX=1"') < on.indexOf('[Install]'))
  assert.doesNotMatch(off, /IS_SANDBOX/)
  assert.equal(off, none, 'no answer and No write the same unit')
  assert.equal(lines.filter((l) => l !== 'Environment="HOAI_ROOT_SANDBOX=1"').join('\n'), off, 'the marker is the only difference')
})

test('run.sh: the owner\'s own IS_SANDBOX=1 goes on with no marker (marker or not); hoai\'s marker alone goes on as IS_SANDBOX=1 plus the marker', (t) => {
  if (!ready(t)) return
  // The owner's own override, no hoai marker: the value, no marker.
  const m = machine(t)
  m.writeRunSh()
  m.runUnit(m.writeUnit('0'), [OWNER_OVERRIDE])
  const launched = m.calls().find(newSession)!
  assert.ok(launched.includes('IS_SANDBOX=1'), launched.join(' '))
  assert.equal(launched.some((a) => a.startsWith('HOAI_ROOT_SANDBOX=')), false, launched.join(' '))
  // hoai's marker alone (a Yes): the value and the marker.
  const lone = machine(t)
  lone.writeRunSh()
  lone.runUnit(lone.writeUnit('1'))
  const started = lone.calls().find(newSession)!
  assert.ok(started.includes('IS_SANDBOX=1'), started.join(' '))
  assert.ok(started.includes('HOAI_ROOT_SANDBOX=1'), started.join(' '))
  // Both: the owner's own value wins, so no marker goes on and hoai can never drop it.
  const both = machine(t)
  both.writeRunSh()
  both.runUnit(both.writeUnit('1'), [OWNER_OVERRIDE])
  const went = both.calls().find(newSession)!
  assert.ok(went.includes('IS_SANDBOX=1'), went.join(' '))
  assert.equal(went.some((a) => a.startsWith('HOAI_ROOT_SANDBOX=')), false, went.join(' '))
  assert.deepEqual(both.calls().filter((c) => c[0] === 'node-marker'), [['node-marker', 'HOAI_ROOT_SANDBOX=unset']])
})

test('the owner\'s IS_SANDBOX=1 (their own override) plus hoai\'s marker, then a stored No: run through run.sh, the real hoai keeps IS_SANDBOX=1 for claude', async (t) => {
  if (!ready(t)) return
  const m = machine(t)
  m.writeRunSh()
  m.runUnit(m.writeUnit('1'), [OWNER_OVERRIDE])
  mkdirSync(join(m.home, '.bgos-agent'), { recursive: true })
  writeFileSync(rootSandboxPath(m.home), JSON.stringify({ answer: 'no' }))
  const r = await hoaiStartsWith(m.hoaiEnv(), m.home, m.workdir)
  assert.equal(r.code, 0, r.printed.join('\n'))
  assert.equal(r.childEnv?.IS_SANDBOX, '1', `the owner's own value reaches claude: ${r.printed.join(' | ')}`)
  assert.equal(r.printed.some((l) => /starts without the IS_SANDBOX=1/.test(l)), false, r.printed.join('\n'))
})

/**
 * How run.sh reaches hoai: a fresh tmux server (the normal case), no tmux on the host, or a
 * server an earlier run started, still on the socket after the kill, with that run's own
 * environment (the unit's marker, and the owner's override when there is one).
 */
type LaunchPath = 'fresh tmux server' | 'no tmux' | 'earlier server'
const LAUNCH_PATHS: LaunchPath[] = ['fresh tmux server', 'no tmux', 'earlier server']
function takePath(m: ReturnType<typeof machine>, path: LaunchPath, byHand: boolean) {
  if (path === 'no tmux') rmSync(join(m.bin, 'tmux'))
  if (path === 'earlier server') {
    writeFileSync(join(m.fake, 'stale'), '')
    writeFileSync(join(m.fake, 'kill-fails'), '')
    writeFileSync(join(m.fake, 'stale-env'), byHand ? 'HOAI_ROOT_SANDBOX=1 IS_SANDBOX=1' : 'HOAI_ROOT_SANDBOX=1')
  }
}

test('--sandbox at install, then hoai sandbox off: a value the owner set by hand still reaches claude; hoai\'s own one is dropped (fresh tmux server, no tmux, an earlier server)', async (t) => {
  if (!ready(t)) return
  const helper = join(repoRoot, 'bin', 'hoai-agent-service.mjs')
  // One subtest per launch path, so each path passes or fails on its own.
  for (const path of LAUNCH_PATHS) await t.test(path, async (st) => { for (const byHand of [true, false]) {
    const m = machine(st)
    takePath(m, path, byHand)
    // hoai-agent install --sandbox: the real helper stores Yes, install_systemd writes the unit with it.
    const said = spawnSync(process.execPath, [helper, 'sandbox', '--os', 'Linux', '--uid', '0', '--flag', '1'], { encoding: 'utf8', env: { HOME: m.home, PATH: '/usr/bin:/bin' } })
    assert.match(String(said.stdout), /^sandbox=1$/m, said.stderr)
    const unit = m.writeUnit('1')
    m.writeRunSh()
    // hoai sandbox off, the real command.
    const off = await hoaiStartsWith({}, m.home, m.workdir, ['sandbox', 'off'])
    assert.equal(off.code, 0, off.printed.join('\n'))
    assert.equal(JSON.parse(readFileSync(rootSandboxPath(m.home), 'utf8')).answer, 'no')
    // The service restarts: the unit, the owner's override if any, run.sh, then the real hoai.
    const ran = m.runUnit(unit, byHand ? [OWNER_OVERRIDE] : [])
    assert.equal(ran.status, 0, `${path}: ${m.agentLog()}`)
    const hoaiEnv = m.hoaiEnv()
    assert.equal(hoaiEnv.IS_SANDBOX, '1', `${path}: hoai is handed IS_SANDBOX=1 either way`)
    // The marker reaches hoai only beside hoai's own value, never beside the owner's.
    assert.equal(hoaiEnv.HOAI_ROOT_SANDBOX, byHand ? undefined : '1', `${path}, by hand ${byHand}: the marker`)
    const r = await hoaiStartsWith(hoaiEnv, m.home, m.workdir)
    assert.equal(r.code, 0, r.printed.join('\n'))
    if (byHand) {
      assert.equal(r.childEnv?.IS_SANDBOX, '1', `${path}, set by hand: stays. ${r.printed.join(' | ')}`)
      assert.equal(r.printed.some((l) => /starts without the IS_SANDBOX=1/.test(l)), false, `${path}: ${r.printed.join('\n')}`)
    } else {
      assert.equal(r.childEnv && 'IS_SANDBOX' in r.childEnv, false, `${path}, hoai's own: dropped. ${r.printed.join(' | ')}`)
      assert.ok(r.printed.some((l) => /starts without the IS_SANDBOX=1 hoai put in its service/.test(l)), `${path}: ${r.printed.join('\n')}`)
    }
    assert.equal(r.childEnv && 'HOAI_ROOT_SANDBOX' in r.childEnv, false, 'the marker never reaches claude')
  } })
})

test('the owner\'s IS_SANDBOX=1 set by hand survives a stored No on every launch path: a fresh tmux server, no tmux, an earlier server; with no override, nothing is set', async (t) => {
  if (!ready(t)) return
  for (const path of LAUNCH_PATHS) await t.test(path, async (st) => { for (const answer of ['1', '0'] as const) for (const byHand of [true, false]) {
    const m = machine(st)
    takePath(m, path, byHand)
    if (path === 'earlier server' && answer === '0') writeFileSync(join(m.fake, 'stale-env'), byHand ? 'IS_SANDBOX=1' : '')
    m.writeRunSh()
    const ran = m.runUnit(m.writeUnit(answer), byHand ? [OWNER_OVERRIDE] : [])
    assert.equal(ran.status, 0, `${path}: ${m.agentLog()}`)
    mkdirSync(join(m.home, '.bgos-agent'), { recursive: true })
    writeFileSync(rootSandboxPath(m.home), JSON.stringify({ answer: 'no' }))
    const hoaiEnv = m.hoaiEnv()
    const what = `${path}, unit ${answer}, by hand ${byHand}`
    assert.equal(hoaiEnv.HOAI_ROOT_SANDBOX, !byHand && answer === '1' ? '1' : undefined, `${what}: the marker`)
    const r = await hoaiStartsWith(hoaiEnv, m.home, m.workdir)
    assert.equal(r.code, 0, r.printed.join('\n'))
    assert.equal(r.childEnv?.IS_SANDBOX, byHand ? '1' : undefined, `${what}: ${r.printed.join(' | ')}`)
    assert.equal(r.childEnv && 'HOAI_ROOT_SANDBOX' in r.childEnv, false, `${what}: the marker never reaches claude`)
  } })
})

test('the exact command the unit runs: hoai\'s marker in the unit reaches hoai as IS_SANDBOX=1 through run.sh and the tmux command line, never through tmux\'s own environment', (t) => {
  if (!ready(t)) return
  const m = machine(t)
  const unit = m.writeUnit('1')
  m.writeRunSh()
  const r = m.runUnit(unit)
  assert.equal(r.env.HOAI_ROOT_SANDBOX, '1', 'the unit sets the marker')
  assert.equal(r.env.IS_SANDBOX, undefined, 'and no IS_SANDBOX of its own')
  assert.equal(r.status, 0, m.agentLog())
  const launched = m.calls().find(newSession)
  assert.deepEqual(launched, [
    'tmux', '-f', '/dev/null', '-L', 'hoai-42-home-test', 'new-session', '-d', '-s', 'hoai-42-home-test', '-x', '200', '-y', '50', '-c', m.realWorkdir,
    '/bin/sh', '-c', 'err=$1; shift; exec "$@" 2>>"$err"', 'hoai-stderr', join(m.state, 'hoai.err'),
    // -u first: env removes the marker the server's own environment has (a fresh server copies
    // run.sh's), then sets what run.sh hands on, so hoai has the marker only from this line.
    '/usr/bin/env', '-u', 'HOAI_ROOT_SANDBOX',
    'HOAI_SUPERVISED=1', 'HOAI_SUPERVISED_ASSISTANT_ID=42', 'BGOS_TMUX_SESSION=hoai-42-home-test', 'BGOS_TMUX_SOCKET=hoai-42-home-test', 'IS_SANDBOX=1',
    'HOAI_ROOT_SANDBOX=1',
    m.fakeNode, join(m.cloneRoot, 'bin', 'hoai-core.mjs'),
  ])
  // The unit has no IS_SANDBOX: hoai has it anyway, from the command line, and the marker with it.
  assert.deepEqual(m.calls().filter((c) => c[0] === 'node-env'), [['node-env', 'IS_SANDBOX=1']])
  assert.deepEqual(m.calls().filter((c) => c[0] === 'node-marker'), [['node-marker', 'HOAI_ROOT_SANDBOX=1']])
})

test('a tmux server that already exists on the agent\'s socket, and survives the kill, still cannot drop it: the value is on the command line', (t) => {
  if (!ready(t)) return
  const m = machine(t)
  writeFileSync(join(m.fake, 'stale'), '')
  writeFileSync(join(m.fake, 'kill-fails'), '')
  const unit = m.writeUnit('1')
  m.writeRunSh()
  const r = m.runUnit(unit)
  assert.equal(r.status, 0, m.agentLog())
  const calls = m.calls()
  const kill = calls.findIndex((c) => c[0] === 'tmux' && c.includes('kill-server'))
  const joined = calls.findIndex((c) => c[0] === 'new-session joined an existing server')
  const launched = calls.findIndex(newSession)
  assert.ok(kill >= 0 && launched > kill, 'run.sh tried to end the old server first')
  assert.ok(joined > launched, 'the session landed on the server that was already there')
  assert.ok(calls[launched]!.includes('IS_SANDBOX=1'))
  assert.deepEqual(calls.filter((c) => c[0] === 'node-env'), [['node-env', 'IS_SANDBOX=1']])
  assert.match(m.agentLog(), /a tmux server from an earlier run is still on socket hoai-42-home-test/)
})

test('a unit without the line (No, no answer, macOS, non root): no IS_SANDBOX on the tmux command line and none in hoai\'s environment', (t) => {
  if (!ready(t)) return
  const m = machine(t)
  const unit = m.writeUnit('0')
  m.writeRunSh()
  const r = m.runUnit(unit)
  assert.equal(r.status, 0, m.agentLog())
  const launched = m.calls().find(newSession)!
  assert.equal(launched.some((a) => a.startsWith('IS_SANDBOX')), false, launched.join(' '))
  assert.deepEqual(m.calls().filter((c) => c[0] === 'node-env'), [['node-env', 'IS_SANDBOX=unset']])
})

test('run.sh forwards only the value 1: anything else in the service environment is not handed on', (t) => {
  if (!ready(t)) return
  const m = machine(t)
  const unit = m.writeUnit('0').replace('Environment=CLAUDE_CODE_ENABLE_TODO_TOOLS=1', 'Environment=CLAUDE_CODE_ENABLE_TODO_TOOLS=1\nEnvironment="IS_SANDBOX=yes please"')
  m.writeRunSh()
  m.runUnit(unit)
  const launched = m.calls().find(newSession)!
  assert.equal(launched.some((a) => a.startsWith('IS_SANDBOX')), false, launched.join(' '))
})

// -- the installer's question ------------------------------------------------------------------

function decide(t: TestContext, { os, uid, flag, stdin, helperSays, env }: { os: string; uid: string; flag: '0' | '1'; stdin?: string; helperSays?: string; env?: Record<string, string> }) {
  const m = machine(t)
  // id -u is the fake uid; node runs the real helper on the runtime running this test,
  // or, with helperSays, stands in for a helper that answered that line.
  m.script('id', `case "$1" in -u) echo ${uid} ;; *) echo root ;; esac`)
  m.script('node', helperSays === undefined ? `exec '${process.execPath}' "$@"` : `echo '${helperSays}'`)
  const gen = join(m.root, 'decide.sh')
  writeFileSync(
    gen,
    [
      'set -euo pipefail',
      `OS=${os}`,
      `AGENT_SERVICE_JS='${join(repoRoot, 'bin', 'hoai-agent-service.mjs')}'`,
      `SANDBOX_FLAG=${flag}`,
      'R=""; Z=""',
      'warn() { printf "! %s\\n" "$*" >&2; }',
      // The installer's own one line die, as it is in bin/bgos-agent.
      /^die\(\)\s*\{.*\}$/m.exec(agentSource)![0],
      fn('decide_root_sandbox'),
      'decide_root_sandbox',
      'printf "SANDBOX=%s\\n" "$SANDBOX"',
      '',
    ].join('\n'),
  )
  const r = spawnSync(BASH!, [gen], {
    encoding: 'utf8',
    input: stdin ?? '',
    env: { ...(env ?? {}), HOME: m.home, PATH: `${m.bin}:${m.tools}:/usr/bin:/bin` },
  })
  return { ...r, home: m.home }
}

test('hoai-agent install from a root shell that exports IS_SANDBOX=1: the shell never answers for the service, so with no terminal it is the one line naming --sandbox, never "already set"', (t) => {
  if (!ready(t)) return
  const r = decide(t, { os: 'Linux', uid: '0', flag: '0', env: { IS_SANDBOX: '1' } })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^SANDBOX=0$/m)
  assert.doesNotMatch(r.stderr, /already set/, r.stderr)
  assert.equal(r.stderr.split('\n').filter((l) => l.includes('--sandbox') && /runs as root/.test(l)).length, 1, r.stderr)
  assert.equal(existsSync(rootSandboxPath(r.home)), false)
  // And --sandbox from that shell is still Yes for the service.
  const f = decide(t, { os: 'Linux', uid: '0', flag: '1', env: { IS_SANDBOX: '1' } })
  assert.match(f.stdout, /^SANDBOX=1$/m, f.stderr)
})

test('hoai-agent install --sandbox, as root on Linux: Yes with no question, stored for this machine', (t) => {
  if (!ready(t)) return
  const r = decide(t, { os: 'Linux', uid: '0', flag: '1' })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^SANDBOX=1$/m)
  assert.equal(JSON.parse(readFileSync(rootSandboxPath(r.home), 'utf8')).answer, 'yes')
})

test('hoai-agent install with no terminal and no answer: not set, nothing stored, and the one line naming --sandbox', (t) => {
  if (!ready(t)) return
  const r = decide(t, { os: 'Linux', uid: '0', flag: '0' })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^SANDBOX=0$/m)
  const said = r.stderr.split('\n').filter((l) => l.includes('--sandbox'))
  assert.equal(said.length, 1, r.stderr)
  assert.match(said[0]!, /runs as root/)
  assert.equal(existsSync(rootSandboxPath(r.home)), false)
})

test('hoai-agent install on macOS or as a normal user: never asks, never sets, says nothing', (t) => {
  if (!ready(t)) return
  for (const c of [{ os: 'Darwin', uid: '0' }, { os: 'Linux', uid: '1000' }]) {
    const r = decide(t, { ...c, flag: '0' })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /^SANDBOX=0$/m, JSON.stringify(c))
    assert.equal(r.stderr.trim(), '', JSON.stringify(c))
    assert.equal(existsSync(rootSandboxPath(r.home)), false)
  }
})

test('hoai-agent install, Ctrl-C at the sandbox question: the installer dies saying it stopped and nothing of the agent was written', (t) => {
  if (!ready(t)) return
  const r = decide(t, { os: 'Linux', uid: '0', flag: '0', helperSays: 'sandbox=stopped' })
  assert.notEqual(r.status, 0, 'the install stops')
  assert.doesNotMatch(r.stdout, /SANDBOX=/, 'nothing after the question ran')
  // On a first install the plugin was already cloned, its deps installed and the daemon
  // wrapper written before the question, so the line claims only what is true.
  assert.match(r.stderr, /stopped at the sandbox question; nothing of the agent was written/)
  assert.doesNotMatch(r.stderr, /nothing was changed/)
  assert.equal(existsSync(rootSandboxPath(r.home)), false)
})

test('wiring: the sandbox question comes before anything of the agent is written, so "nothing of the agent was written" is true', () => {
  const install = fn('cmd_install')
  const decided = install.indexOf('decide_root_sandbox')
  assert.ok(decided > 0, 'cmd_install asks')
  for (const write of ['mkdir -p "$workdir" "$statedir"', 'write_mcp_json ', 'write_claude_md_stub ']) {
    const at = install.indexOf(write)
    assert.ok(at > 0, `${write} is in cmd_install`)
    assert.ok(decided < at, `asked before ${write}`)
  }
})

test('wiring: --sandbox is an install option, the answer is decided before the service is written, and install_systemd gets it', () => {
  assert.ok(/^\s+--sandbox\)\s+SANDBOX_FLAG=1; shift;;$/m.test(agentSource), 'the flag loop takes --sandbox')
  const install = fn('cmd_install')
  const decided = install.indexOf('decide_root_sandbox')
  const runSh = install.indexOf('write_run_sh ')
  assert.ok(decided > 0 && decided < runSh, 'decided before anything of the supervisor is written')
  assert.ok(
    /install_systemd "\$ASSISTANT_ID" "\$workdir" "\$statedir" "\$path" "\$config_dir" "\$namespace" "\$legacy_state" "\$SANDBOX"/.test(install),
    'install_systemd is handed the answer',
  )
  assert.ok(/--sandbox\s+.*throwaway/.test(agentSource), 'the help names the option')
})
