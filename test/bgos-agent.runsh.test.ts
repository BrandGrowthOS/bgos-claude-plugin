/**
 * run.sh, supervisor generation 2 (design section 4), RUN, not read.
 *
 * run.sh is what launchd and systemd execute on the owner's machine, so these
 * tests generate it with the real bin/bgos-agent write_run_sh and run it with
 * bash in a temp HOME. Every outside effect is a recording fake on PATH: tmux,
 * node (except the root lookup, which hands over to the real node so the
 * actual JS runs), ps, lsof, uname and sleep. PATH holds ONLY those fakes plus
 * a short allowlist of real tools (date, cat, awk, sed, head, readlink, rm), so
 * no real tmux, launchctl or claude can ever be reached from here.
 *
 * Pinned, by what run.sh DID:
 *   - with tmux: hoai (bin/hoai-core.mjs from the CURRENT plugin root) in a
 *     detached session on the agent's OWN socket, -c the workdir, HOAI_SUPERVISED
 *     and BGOS_TMUX_SESSION / BGOS_TMUX_SOCKET in its environment (finding 8:
 *     what turns remote compact ON), 200x50 manual, polled until it ends;
 *   - the root resolved at every launch: a marketplace agent from its install
 *     record (user scope, honouring CLAUDE_CONFIG_DIR), a clone from its
 *     checkout; none found is plugin-root-missing in launch-status and a
 *     nonzero exit, never a guess;
 *   - a stale server on the agent's socket killed BEFORE the singleton wait;
 *   - TERM stops the agent: the tmux server (or the foreground hoai) is ended
 *     and run.sh exits 0 at once;
 *   - no tmux: hoai in the foreground, launch-status compact=off reason=no-tmux;
 *   - the singleton wait and the WEDGED accounting still work, interruptibly.
 *
 * Run: npx tsx --test test/bgos-agent.runsh.test.ts
 */
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'

import { assertBashParses, resolvePosixBash } from './helpers/posix-bash.ts'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const agentSource = readFileSync(join(repoRoot, 'bin', 'bgos-agent'), 'utf8')
// Absolute, because run.sh runs on a PATH of fakes only (resolvePosixBash may answer a bare `bash`).
const BASH = (() => {
  const found = process.platform === 'win32' ? null : resolvePosixBash()
  if (!found || found.startsWith('/')) return found
  return String(spawnSync(found, ['-c', 'command -v bash'], { encoding: 'utf8' }).stdout ?? '').trim() || null
})()
const TOOLS = ['date', 'cat', 'awk', 'sed', 'head', 'tail', 'readlink', 'rm', 'mkdir']

function ready(t: TestContext): boolean {
  if (BASH) return true
  t.skip(process.platform === 'win32' ? 'run.sh is the macOS and Linux supervisor; Windows runs hoai --keep-alive' : 'no bash')
  return false
}

/** write_run_sh, cut out of bin/bgos-agent: from its first line to the `}` after its heredoc. */
function writeRunShSource(): string {
  const lines = agentSource.split('\n')
  const start = lines.findIndex((l) => l.startsWith('write_run_sh() {'))
  assert.ok(start >= 0, 'write_run_sh not found')
  const term = lines.findIndex((l, i) => i > start && l === 'SH')
  const end = lines.findIndex((l, i) => i > term && l === '}')
  assert.ok(term > start && end > term, 'write_run_sh has the shape this harness cuts')
  return lines.slice(start, end + 1).join('\n')
}

function realTool(name: string): string {
  return String(spawnSync(BASH!, ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout ?? '').trim()
}

// One write per call: run.sh runs its checks beside a sleep, and lines written in pieces got mixed up.
const RECORD = (name: string) => `l='${name}'; for a in "$@"; do l="$l$(printf '\\t')$a"; done; printf '%s\\n' "$l" >> "$LOG"`

/** FAKE/<name>-hang holds how many calls never answer (bounded, so a missed kill cannot leave one for long). */
const HANG = (name: string) => `h=$(cat "$FAKE/${name}-hang" 2>/dev/null || echo 0)
if [ "$h" -gt 0 ]; then echo $((h - 1)) > "$FAKE/${name}-hang"; echo "${name}-hung $$" >> "$LOG"; exec /bin/sleep 20; fi`

interface Box {
  root: string
  home: string
  state: string
  workdir: string
  realWorkdir: string
  fake: string
  fakeNode: string
  log: string
  cloneRoot: string
  mktRoot: string
  generate: (topology: 'marketplace' | 'clone', opts?: { pluginKey?: string; cloneRoot?: string; nodeBin?: string }) => string
  env: (extra?: Record<string, string>) => Record<string, string>
  calls: () => string[][]
  agentLog: () => string
  status: () => string
  cleanup: () => void
}

function sandbox({ tmux = true }: { tmux?: boolean } = {}): Box {
  const root = mkdtempSync(join(tmpdir(), 'hoai-runsh-'))
  const home = join(root, 'home')
  const state = join(home, '.bgos-agent', '42')
  // A space in the workdir: every path run.sh hands on must survive it.
  const workdir = join(root, 'agent work')
  const bin = join(root, 'fakebin')
  const tools = join(root, 'tools')
  const fake = join(root, 'fake')
  const log = join(root, 'calls.log')
  for (const d of [state, workdir, bin, tools, fake]) mkdirSync(d, { recursive: true })
  const realWorkdir = realpathSync(workdir)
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
  if (tmux) {
    // With FAKE/run-pane, new-session runs its command the way a pane does: in the -c dir, with
    // stdout AND stderr on the pane's terminal (here FAKE/pane), never on run.sh's own log.
    script(
      'tmux',
      `${RECORD('tmux')}
[ "$1" = "-f" ] && shift 2
sub=""
[ "$1" = "-L" ] && sub="$3"
case "$sub" in
  list-sessions) [ -f "$FAKE/tmux-hang" ] && exec /bin/sleep 20; [ -f "$FAKE/stale" ] && exit 0; exit 1 ;;
  kill-server) rm -f "$FAKE/stale" "$FAKE/up-forever"; exit 0 ;;
  new-session)
    [ -f "$FAKE/new-session-rc" ] && exit "$(cat "$FAKE/new-session-rc")"
    if [ -f "$FAKE/run-pane" ]; then
      shift 3
      dir="."
      while [ $# -gt 0 ]; do
        case "$1" in -d) shift ;; -s|-x|-y) shift 2 ;; -c) dir="$2"; shift 2 ;; *) break ;; esac
      done
      ( cd "$dir" && "$@" ) > "$FAKE/pane" 2>&1
    fi
    exit 0 ;;
  has-session)
    [ -f "$FAKE/up-forever" ] && exit 0
    n=$(cat "$FAKE/up-count" 2>/dev/null || echo 0)
    if [ "$n" -gt 0 ]; then echo $((n - 1)) > "$FAKE/up-count"; exit 0; fi
    exit 1 ;;
  *) exit 0 ;;
esac`,
    )
  }
  const fakeNode = script(
    'node',
    `if [ "$1" = "-e" ]; then
  { printf 'node-resolve\\t%s\\t%s\\n' "$3" "$4"; } >> "$LOG"
  exec "${process.execPath}" "$@"
fi
{ printf 'node'; for a in "$@"; do printf '\\t%s' "$a"; done; printf '\\tHOAI_SUPERVISED=%s\\tHOAI_SUPERVISED_ASSISTANT_ID=%s\\tBGOS_TMUX_SESSION=%s\\n' "\${HOAI_SUPERVISED-unset}" "\${HOAI_SUPERVISED_ASSISTANT_ID-unset}" "\${BGOS_TMUX_SESSION-unset}"; } >> "$LOG"
# The trap first: whatever a test waits for before it stops hoai, the trap is already set.
if [ -f "$FAKE/node-block" ]; then trap 'echo node-got-TERM >> "$LOG"; exit 143' TERM; fi
if [ -f "$FAKE/node-spawns-child" ]; then
  # hoai's own children (expect, and claude under it): one more process in hoai's group.
  # Bounded, so a stop that never reaches it cannot leave it behind for long.
  # It says it started only once its trap is set, so a stop can never land before the trap.
  /bin/sh -c 'trap "echo grandchild-got-TERM >> \\"$LOG\\"; exit 143" TERM; echo "grandchild-started $$" >> "$LOG"; i=0; while [ $i -lt 300 ]; do /bin/sleep 0.05; i=$((i + 1)); done' &
fi
if [ -f "$FAKE/node-block" ]; then
  i=0
  while [ $i -lt 300 ]; do /bin/sleep 0.05; i=$((i + 1)); done
fi
# What hoai prints on its way out: FAKE/node-stdout to stdout, FAKE/node-stderr to stderr, and
# FAKE/node-status is the launch-status line hoai writes itself (as its gate tail does).
[ -f "$FAKE/node-stdout" ] && cat "$FAKE/node-stdout"
[ -f "$FAKE/node-stderr" ] && cat "$FAKE/node-stderr" >&2
[ -f "$FAKE/node-status" ] && cat "$FAKE/node-status" > "$HOME/.bgos-agent/42/launch-status"
exit "$(cat "$FAKE/node-rc" 2>/dev/null || echo 0)"`,
  )
  script(
    'ps',
    `${RECORD('ps')}
${HANG('ps')}
[ -f "$FAKE/ps-empty" ] && exit 0
# A real ps lists itself, so every list here does too.
[ -f "$FAKE/ps-list" ] && { echo "  $$ ps"; cat "$FAKE/ps-list"; exit 0; }
# A list cut short by a full disk: what fit, then a failed write (exit 1).
[ -f "$FAKE/ps-cut" ] && { echo "  $$ ps"; echo "  1 launchd"; exit 1; }
[ -f "$FAKE/ps-noself" ] && { echo "  1 launchd"; exit 0; }
echo "  $$ ps"
n=$(cat "$FAKE/ps-count" 2>/dev/null || echo 0)
if [ "$n" -gt 0 ]; then echo $((n - 1)) > "$FAKE/ps-count"; echo "  4242 /usr/local/bin/claude"; fi
exit 0`,
  )
  script(
    'lsof',
    `${RECORD('lsof')}
${HANG('lsof')}
[ -f "$FAKE/lsof-slow" ] && /bin/sleep "$(cat "$FAKE/lsof-slow")"
[ -f "$FAKE/lsof-out" ] && cat "$FAKE/lsof-out"
[ -f "$FAKE/lsof-rc" ] && exit "$(cat "$FAKE/lsof-rc")"
printf 'p4242\\nn%s\\n' "$FAKE_WORKDIR"`,
  )
  script('uname', 'echo Darwin')
  // Instant by default; a REAL sleep when asked, so a wait that is not interruptible shows.
  script('sleep', `${RECORD('sleep')}\n[ -f "$FAKE/sleep-real" ] && exec /bin/sleep "$1"\nexec /bin/sleep 0.02`)

  const cloneRoot = join(root, 'clone')
  mkdirSync(join(cloneRoot, 'bin'), { recursive: true })
  writeFileSync(join(cloneRoot, 'bin', 'hoai-core.mjs'), '// stand-in\n')
  const mktRoot = join(home, '.claude', 'plugins', 'cache', 'hoai', 'hoai', '0.62.0')
  mkdirSync(join(mktRoot, 'bin'), { recursive: true })
  writeFileSync(join(mktRoot, 'bin', 'hoai-core.mjs'), '// stand-in\n')

  const genFile = join(root, 'gen.sh')
  writeFileSync(genFile, ['set -euo pipefail', 'SUPERVISOR_GENERATION=2', writeRunShSource(), 'write_run_sh "$@"', ''].join('\n'))
  const generate = (topology: 'marketplace' | 'clone', opts: { pluginKey?: string; cloneRoot?: string; nodeBin?: string } = {}) => {
    const out = join(state, 'run.sh')
    const r = spawnSync(BASH!, [genFile, out, state, '42', opts.nodeBin ?? fakeNode, topology, topology === 'marketplace' ? (opts.pluginKey ?? 'hoai@hoai') : '', opts.cloneRoot ?? cloneRoot], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    return out
  }
  const env = (extra: Record<string, string> = {}) => ({
    HOME: home,
    PATH: `${bin}:${tools}`,
    LOG: log,
    FAKE: fake,
    FAKE_WORKDIR: realWorkdir,
    ...extra,
  })
  const calls = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => l.split('\t'))
      : []
  const read = (p: string) => (existsSync(p) ? readFileSync(p, 'utf8') : '')
  return {
    root,
    home,
    state,
    workdir,
    realWorkdir,
    fake,
    fakeNode,
    log,
    cloneRoot,
    mktRoot,
    generate,
    env,
    calls,
    agentLog: () => read(join(state, 'agent.log')),
    status: () => read(join(state, 'launch-status')).trim(),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

function runSync(box: Box, runSh: string, extra: Record<string, string> = {}) {
  const r = spawnSync(BASH!, [runSh], { cwd: box.workdir, env: box.env(extra), encoding: 'utf8', timeout: 30_000 })
  // A run that never got going is a harness fault, reported as one, not as a wrong exit code.
  assert.ok(r.status !== null, `run.sh did not exit normally: signal ${r.signal}, ${r.error ?? ''} ${r.stderr}`)
  return r
}

function installRecord(configDir: string, plugins: Record<string, unknown>) {
  mkdirSync(join(configDir, 'plugins'), { recursive: true })
  writeFileSync(join(configDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins }))
}

const indexOf = (calls: string[][], pred: (c: string[]) => boolean) => calls.findIndex(pred)
/** A tmux call without its leading `-f <config>` (only the call that starts the server has one). */
const tmuxArgs = (c: string[]) => (c[0] === 'tmux' && c[1] === '-f' ? [c[0], ...c.slice(3)] : c)
const isTmux = (sub: string) => (c: string[]) => {
  const t = tmuxArgs(c)
  return t[0] === 'tmux' && t[1] === '-L' && t[2] === 'hoai-42' && t[3] === sub
}

test('tmux + marketplace: the stale server goes first, then the singleton wait, then hoai from the CURRENT root in a detached session on the agent\'s own socket with the compact env', (t) => {
  if (!ready(t)) return
  const box = sandbox()
  t.after(box.cleanup)
  // A project-scope record first: the user-scope one is the one a launch must take.
  installRecord(join(box.home, '.claude'), { 'hoai@hoai': [{ scope: 'project', installPath: '/elsewhere' }, { scope: 'user', installPath: box.mktRoot }] })
  writeFileSync(join(box.fake, 'stale'), '')
  writeFileSync(join(box.fake, 'up-count'), '2')
  const runSh = box.generate('marketplace')
  assertBashParses(BASH!, runSh)
  const r = runSync(box, runSh)
  assert.equal(r.status, 0, box.agentLog())
  const calls = box.calls()
  const stale = indexOf(calls, isTmux('list-sessions'))
  const killed = indexOf(calls, isTmux('kill-server'))
  const singleton = indexOf(calls, (c) => c[0] === 'ps')
  const resolved = indexOf(calls, (c) => c[0] === 'node-resolve')
  const launched = indexOf(calls, isTmux('new-session'))
  assert.ok(stale >= 0 && killed > stale, 'a server left on the socket is ended')
  assert.ok(singleton > killed, 'BEFORE the singleton wait, which would otherwise wait on our own orphan')
  assert.ok(resolved > singleton && launched > resolved, 'the root is resolved at this launch, then hoai starts')
  assert.deepEqual(calls[resolved]!.slice(1), [join(box.home, '.claude', 'plugins', 'installed_plugins.json'), 'hoai@hoai'])
  assert.deepEqual(calls[launched], [
    'tmux', '-f', '/dev/null', '-L', 'hoai-42', 'new-session', '-d', '-s', 'hoai-42', '-x', '200', '-y', '50', '-c', box.realWorkdir,
    '/bin/sh', '-c', 'err=$1; shift; exec "$@" 2>>"$err"', 'hoai-stderr', join(box.state, 'hoai.err'),
    '/usr/bin/env', 'HOAI_SUPERVISED=1', 'HOAI_SUPERVISED_ASSISTANT_ID=42', 'BGOS_TMUX_SESSION=hoai-42', 'BGOS_TMUX_SOCKET=hoai-42',
    box.fakeNode, join(box.mktRoot, 'bin', 'hoai-core.mjs'),
  ])
  assert.deepEqual(calls[launched + 1], ['tmux', '-L', 'hoai-42', 'set-option', '-g', 'window-size', 'manual'])
  assert.deepEqual(calls[launched + 2], ['tmux', '-L', 'hoai-42', 'resize-window', '-t', '=hoai-42:', '-x', '200', '-y', '50'])
  // Polled until the session ends (2 up, then gone), each nap a `sleep 5 & wait`.
  const polls = calls.filter(isTmux('has-session'))
  assert.equal(polls.length, 3)
  assert.ok(polls.every((c) => c[4] === '-t' && c[5] === '=hoai-42'))
  assert.equal(calls.filter((c) => c[0] === 'sleep' && c[1] === '5').length, 2)
  assert.ok(!calls.some((c) => c[0] === 'node'), 'hoai itself runs inside tmux, never beside it')
  assert.match(box.agentLog(), /running in tmux session hoai-42 \(remote compact ON/)
  assert.match(box.agentLog(), /tmux server from an earlier run is still on socket hoai-42/)
  assert.equal(readFileSync(join(box.state, 'failcount'), 'utf8').trim(), '1', 'a lap under 20 s is counted')
})

test('tmux + clone: the root is the checkout recorded at install, no install record is read, and a clean socket is left alone', (t) => {
  if (!ready(t)) return
  const box = sandbox()
  t.after(box.cleanup)
  const runSh = box.generate('clone')
  const r = runSync(box, runSh)
  assert.equal(r.status, 0, box.agentLog())
  const calls = box.calls()
  assert.equal(indexOf(calls, isTmux('kill-server')), -1)
  assert.equal(indexOf(calls, (c) => c[0] === 'node-resolve'), -1)
  const launched = calls.find(isTmux('new-session'))!
  assert.equal(launched.at(-1), join(box.cloneRoot, 'bin', 'hoai-core.mjs'))
})

test('the agent\'s OWN tmux server starts with no user config (-f /dev/null): remain-on-exit, destroy-unattached or a continuum restore in ~/.tmux.conf never reach it', (t) => {
  if (!ready(t)) return
  const box = sandbox()
  t.after(box.cleanup)
  const r = runSync(box, box.generate('clone'))
  assert.equal(r.status, 0, box.agentLog())
  const starts = box.calls().filter(isTmux('new-session'))
  assert.equal(starts.length, 1)
  assert.deepEqual(starts[0]!.slice(0, 5), ['tmux', '-f', '/dev/null', '-L', 'hoai-42'], 'the call that starts the server names its (empty) config')
  // Every other call addresses that running server, which reads no config again.
  const others = box.calls().filter((c) => c[0] === 'tmux' && !isTmux('new-session')(c))
  assert.ok(others.length > 0 && others.every((c) => c[1] === '-L'), JSON.stringify(others))
})

test('tmux: what hoai prints to stderr before it writes launch-status (a node too old to parse it, a missing module) reaches agent.log, and launch-status NAMES it instead of staying at outcome=starting', (t) => {
  if (!ready(t)) return
  const box = sandbox()
  t.after(box.cleanup)
  writeFileSync(join(box.fake, 'run-pane'), '')
  writeFileSync(join(box.fake, 'node-stderr'), "file:///x/bin/hoai-core.mjs:120\n  const v = a ?? b\n                ^\n\nSyntaxError: Unexpected token '?'\n")
  writeFileSync(join(box.fake, 'node-stdout'), '[hoai] this line stays on the pane\n')
  writeFileSync(join(box.fake, 'node-rc'), '1')
  // The third fast lap: the WEDGED line must carry the reason too.
  writeFileSync(join(box.state, 'failcount'), '2\n')
  const r = runSync(box, box.generate('clone'))
  assert.equal(r.status, 0, box.agentLog())
  assert.ok(box.calls().some((c) => c[0] === 'node' && c[1] === join(box.cloneRoot, 'bin', 'hoai-core.mjs')), 'hoai ran in the pane')
  const log = box.agentLog()
  assert.match(log, /hoai's error output \(stderr\) from this launch:\n(  \| .*\n)*  \| SyntaxError: Unexpected token '\?'\n/)
  assert.doesNotMatch(log, /this line stays on the pane/, 'stdout is still the pane\'s: attach and remote compact use it')
  assert.match(readFileSync(join(box.fake, 'pane'), 'utf8'), /this line stays on the pane/)
  assert.match(box.status(), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} outcome=hoai-exited-without-status detail="SyntaxError: Unexpected token '\?'"$/)
  assert.match(log, /WEDGED: agent exited after \d+s .*3 times in a row\.\n.*Last launch: .*outcome=hoai-exited-without-status detail="SyntaxError/)
})

test('tmux: a launch-status hoai wrote itself is left as it is, an empty stderr adds nothing to agent.log, and the previous launch\'s stderr is not repeated', (t) => {
  if (!ready(t)) return
  const box = sandbox()
  t.after(box.cleanup)
  writeFileSync(join(box.fake, 'run-pane'), '')
  writeFileSync(join(box.state, 'hoai.err'), 'an error from the PREVIOUS launch\n')
  writeFileSync(join(box.fake, 'node-status'), '2026-10-07 10:00:00 outcome=gate-blocked screen=trust\n')
  runSync(box, box.generate('clone'))
  assert.equal(box.status(), '2026-10-07 10:00:00 outcome=gate-blocked screen=trust', 'hoai\'s own measurement wins')
  assert.doesNotMatch(box.agentLog(), /hoai's error output|PREVIOUS launch/)

  // Nothing on stderr and no status of its own: still named, never left at outcome=starting.
  const quiet = sandbox()
  t.after(quiet.cleanup)
  writeFileSync(join(quiet.fake, 'run-pane'), '')
  runSync(quiet, quiet.generate('clone'))
  assert.match(quiet.status(), /outcome=hoai-exited-without-status detail="no error output"$/)
})

test('marketplace under a custom CLAUDE_CONFIG_DIR: the install record is read from THAT config dir', (t) => {
  if (!ready(t)) return
  const box = sandbox()
  t.after(box.cleanup)
  const custom = join(box.root, 'custom claude')
  installRecord(custom, { 'hoai@hoai': [{ scope: 'user', installPath: box.mktRoot }] })
  const r = runSync(box, box.generate('marketplace'), { CLAUDE_CONFIG_DIR: custom })
  assert.equal(r.status, 0, box.agentLog())
  const calls = box.calls()
  assert.equal(calls.find((c) => c[0] === 'node-resolve')?.[1], join(custom, 'plugins', 'installed_plugins.json'))
  assert.equal(calls.find(isTmux('new-session'))?.at(-1), join(box.mktRoot, 'bin', 'hoai-core.mjs'))
})

test('no plugin root is a NAMED failure: plugin-root-missing in launch-status, a nonzero exit, and nothing launched', (t) => {
  if (!ready(t)) return
  const cases: Array<{ name: string; setup: (box: Box) => string; topology: RegExp }> = [
    { name: 'no install record at all', setup: (box) => box.generate('marketplace'), topology: /topology=marketplace key=hoai@hoai root="none"/ },
    {
      name: 'a record whose directory has no hoai',
      setup: (box) => {
        installRecord(join(box.home, '.claude'), { 'hoai@hoai': [{ scope: 'user', installPath: join(box.root, 'gone') }] })
        return box.generate('marketplace')
      },
      topology: /topology=marketplace key=hoai@hoai root=".*gone"/,
    },
    {
      name: 'a record for another marketplace only',
      setup: (box) => {
        installRecord(join(box.home, '.claude'), { 'hoai@other': [{ scope: 'user', installPath: box.mktRoot }] })
        return box.generate('marketplace')
      },
      topology: /topology=marketplace key=hoai@hoai/,
    },
    { name: 'a clone checkout that is gone', setup: (box) => box.generate('clone', { cloneRoot: join(box.root, 'deleted checkout') }), topology: /topology=clone key=none root=".*deleted checkout"/ },
    {
      // The fallback takes THE installed HOAI plugin, never one of several.
      name: 'a clone checkout that is gone, with two HOAI install records to choose between',
      setup: (box) => {
        installRecord(join(box.home, '.claude'), { 'hoai@hoai': [{ scope: 'user', installPath: box.mktRoot }], 'hoai@other': [{ scope: 'user', installPath: box.mktRoot }] })
        return box.generate('clone', { cloneRoot: join(box.root, 'deleted checkout') })
      },
      topology: /topology=clone key=none root=".*deleted checkout"/,
    },
  ]
  for (const c of cases) {
    const box = sandbox()
    try {
      const r = runSync(box, c.setup(box))
      assert.notEqual(r.status, 0, c.name)
      assert.match(box.status(), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} outcome=plugin-root-missing /, c.name)
      assert.match(box.status(), c.topology, c.name)
      assert.equal(box.calls().filter(isTmux('new-session')).length, 0, c.name)
      assert.ok(!box.calls().some((call) => call[0] === 'node'), c.name)
      assert.match(box.agentLog(), /cannot launch agent 42/)
    } finally {
      box.cleanup()
    }
  }
})

test('no tmux on the host: hoai runs in the foreground with HOAI_SUPERVISED and no tmux env, launch-status says compact=off reason=no-tmux, and its exit is run.sh\'s', (t) => {
  if (!ready(t)) return
  const box = sandbox({ tmux: false })
  t.after(box.cleanup)
  writeFileSync(join(box.fake, 'node-rc'), '7')
  const r = runSync(box, box.generate('clone'))
  assert.equal(r.status, 7)
  const node = box.calls().find((c) => c[0] === 'node')
  assert.deepEqual(node, ['node', join(box.cloneRoot, 'bin', 'hoai-core.mjs'), 'HOAI_SUPERVISED=1', 'HOAI_SUPERVISED_ASSISTANT_ID=42', 'BGOS_TMUX_SESSION=unset'])
  assert.match(box.status(), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} outcome=starting compact=off reason=no-tmux$/)
  assert.match(box.agentLog(), /tmux is not installed: running agent 42 without it, so remote compact is OFF/)
})

test('a clone checkout that is gone (pruned) falls back to the installed plugin\'s record before it fails, and says so', (t) => {
  if (!ready(t)) return
  const box = sandbox()
  t.after(box.cleanup)
  installRecord(join(box.home, '.claude'), { 'hoai@hoai': [{ scope: 'user', installPath: box.mktRoot }] })
  const r = runSync(box, box.generate('clone', { cloneRoot: join(box.root, 'pruned 0.61.0') }))
  assert.equal(r.status, 0, box.agentLog())
  const calls = box.calls()
  assert.deepEqual(calls.find((c) => c[0] === 'node-resolve')?.slice(1), [join(box.home, '.claude', 'plugins', 'installed_plugins.json'), ''])
  assert.equal(calls.find(isTmux('new-session'))?.at(-1), join(box.mktRoot, 'bin', 'hoai-core.mjs'))
  assert.doesNotMatch(box.status(), /plugin-root-missing/)
  assert.match(box.agentLog(), /pruned 0\.61\.0.*has no bin\/hoai-core\.mjs any more; starting hoai from the installed plugin at .*0\.62\.0/)
})

test('a clone checkout that is still there is used as is: the install record is not even read', (t) => {
  if (!ready(t)) return
  const box = sandbox()
  t.after(box.cleanup)
  installRecord(join(box.home, '.claude'), { 'hoai@hoai': [{ scope: 'user', installPath: box.mktRoot }] })
  runSync(box, box.generate('clone'))
  assert.equal(box.calls().filter((c) => c[0] === 'node-resolve').length, 0)
  assert.equal(box.calls().find(isTmux('new-session'))?.at(-1), join(box.cloneRoot, 'bin', 'hoai-core.mjs'))
})

test('the node baked at install is gone: this launch runs on the node the service PATH has, and says so', (t) => {
  if (!ready(t)) return
  const box = sandbox()
  t.after(box.cleanup)
  installRecord(join(box.home, '.claude'), { 'hoai@hoai': [{ scope: 'user', installPath: box.mktRoot }] })
  const gone = join(box.root, 'old node', 'bin', 'node')
  const r = runSync(box, box.generate('marketplace', { nodeBin: gone }))
  assert.equal(r.status, 0, box.agentLog())
  const calls = box.calls()
  assert.ok(calls.some((c) => c[0] === 'node-resolve'), 'the root lookup ran on the PATH node')
  const launched = calls.find(isTmux('new-session'))!
  assert.equal(launched.at(-2), box.fakeNode, 'hoai starts on the node found on PATH')
  assert.equal(launched.at(-1), join(box.mktRoot, 'bin', 'hoai-core.mjs'))
  assert.match(box.agentLog(), /the node baked at install \(.*old node\/bin\/node\) is gone; using .*\/node from the service PATH/)
})

test('no node at all: launch-status says node-missing (not plugin-root-missing), the exit is nonzero, and nothing is launched', (t) => {
  if (!ready(t)) return
  const box = sandbox()
  t.after(box.cleanup)
  installRecord(join(box.home, '.claude'), { 'hoai@hoai': [{ scope: 'user', installPath: box.mktRoot }] })
  const gone = join(box.root, 'old node', 'bin', 'node')
  const runSh = box.generate('marketplace', { nodeBin: gone })
  rmSync(box.fakeNode)
  const r = runSync(box, runSh)
  assert.notEqual(r.status, 0)
  assert.match(box.status(), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} outcome=node-missing /)
  assert.match(box.status(), /baked=".*old node\/bin\/node"/)
  assert.doesNotMatch(box.status(), /plugin-root-missing/)
  assert.equal(box.calls().filter(isTmux('new-session')).length, 0)
  assert.match(box.agentLog(), /cannot launch agent 42: no node/)
})

function untilFile(path: string, pattern: RegExp, what: string): Promise<void> {
  const deadline = Date.now() + 10_000
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (existsSync(path) && pattern.test(readFileSync(path, 'utf8'))) return resolve()
      if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${what}`))
      setTimeout(tick, 20)
    }
    tick()
  })
}

function runAsync(box: Box, runSh: string, extra: Record<string, string> = {}) {
  const child = spawn(BASH!, [runSh], { cwd: box.workdir, env: box.env(extra), stdio: 'ignore' })
  let sentAt = 0
  const exited = new Promise<{ code: number | null; ms: number }>((resolve) => {
    child.on('exit', (code) => resolve({ code, ms: sentAt ? Date.now() - sentAt : -1 }))
  })
  const term = () => {
    sentAt = Date.now()
    child.kill('SIGTERM')
  }
  return { child, exited, term }
}

test('TERM (kickstart -k, bootout, systemctl restart, uninstall) ends the agent\'s tmux server and run.sh exits 0 at once', async (t) => {
  if (!ready(t)) return
  const box = sandbox()
  t.after(box.cleanup)
  writeFileSync(join(box.fake, 'up-forever'), '')
  // Real 5 s naps: the stop must not wait for the current one to finish.
  writeFileSync(join(box.fake, 'sleep-real'), '')
  const run = runAsync(box, box.generate('clone'))
  t.after(() => run.child.kill('SIGKILL'))
  await untilFile(box.log, /has-session/, 'the poll loop')
  run.term()
  const { code, ms } = await run.exited
  assert.equal(code, 0)
  assert.ok(ms < 3_000, `the trap ran at once, not after a nap (${ms} ms)`)
  const calls = box.calls()
  const launched = indexOf(calls, isTmux('new-session'))
  const killed = calls.findIndex((c, i) => i > launched && isTmux('kill-server')(c))
  assert.ok(launched >= 0 && killed > launched, 'the server is killed after it was started, by the trap')
  assert.match(box.agentLog(), /stop requested: ending agent 42/)
})

test('TERM with no tmux stops the foreground hoai too, and run.sh exits 0', async (t) => {
  if (!ready(t)) return
  const box = sandbox({ tmux: false })
  t.after(box.cleanup)
  writeFileSync(join(box.fake, 'node-block'), '')
  const run = runAsync(box, box.generate('clone'))
  t.after(() => run.child.kill('SIGKILL'))
  await untilFile(box.log, /^node\t/m, 'hoai to start')
  run.term()
  const { code } = await run.exited
  assert.equal(code, 0)
  await untilFile(box.log, /node-got-TERM/, 'hoai to be told to stop')
})

test('TERM with no tmux stops hoai\'s whole process GROUP: the expect and claude it started stop too, not only node', async (t) => {
  if (!ready(t)) return
  const box = sandbox({ tmux: false })
  t.after(box.cleanup)
  writeFileSync(join(box.fake, 'node-block'), '')
  writeFileSync(join(box.fake, 'node-spawns-child'), '')
  const run = runAsync(box, box.generate('clone'))
  t.after(() => run.child.kill('SIGKILL'))
  await untilFile(box.log, /^grandchild-started /m, 'hoai to start its child')
  run.term()
  const { code } = await run.exited
  assert.equal(code, 0)
  await untilFile(box.log, /node-got-TERM/, 'hoai to be told to stop')
  await untilFile(box.log, /grandchild-got-TERM/, 'hoai\'s child (expect, claude) to be told to stop as well')
  // Job control is switched on for that one job only, and quietly: no terminal warnings in the log.
  assert.doesNotMatch(box.agentLog(), /job control|terminal process group|syntax error|command not found/)
  assert.match(box.agentLog(), /stop requested: ending agent 42/)
})

test('the singleton wait still holds the launch while a claude sits in this workdir, and says so', (t) => {
  if (!ready(t)) return
  const box = sandbox()
  t.after(box.cleanup)
  writeFileSync(join(box.fake, 'ps-count'), '2')
  const r = runSync(box, box.generate('clone'))
  assert.equal(r.status, 0, box.agentLog())
  const calls = box.calls()
  assert.ok(calls.some((c) => c[0] === 'lsof' && c.includes('4242')), 'the incumbent\'s cwd was read')
  const waited = indexOf(calls, (c) => c[0] === 'sleep' && c[1] === '5')
  assert.ok(waited >= 0 && waited < indexOf(calls, isTmux('new-session')), 'it waited before launching')
  assert.match(box.agentLog(), /waiting for an incumbent claude in .*agent work to exit before taking over/)
})

// The check before every start (one Mac, 2026-12-19): run.sh sat for over 80 s between its
// first line and "starting agent", twice, with nothing in agent.log, and it ignored TERM meanwhile.
const CHECK_FAST = { HOAI_START_CHECK_LIMIT_S: '1' }
const hungPid = (box: Box, name: string) => Number(new RegExp(`^${name}-hung (\\d+)`, 'm').exec(readFileSync(box.log, 'utf8'))?.[1])
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const launches = (box: Box) => box.calls().filter(isTmux('new-session')).length

for (const step of ['ps', 'lsof'] as const) {
  test(`start check: TERM while ${step} hangs stops run.sh at once, takes the hung ${step} with it, and starts nothing`, async (t) => {
    if (!ready(t)) return
    const box = sandbox()
    t.after(box.cleanup)
    writeFileSync(join(box.fake, 'ps-count'), '9')
    writeFileSync(join(box.fake, `${step}-hang`), '9')
    const run = runAsync(box, box.generate('clone'))
    t.after(() => run.child.kill('SIGKILL'))
    await untilFile(box.log, new RegExp(`^${step}-hung `, 'm'), `${step} to hang`)
    run.term()
    const { code, ms } = await run.exited
    assert.equal(code, 0)
    assert.ok(ms < 3_000, `the stop did not wait for ${step} (${ms} ms)`)
    assert.match(box.agentLog(), /stop requested: ending agent 42/)
    assert.equal(alive(hungPid(box, step)), false, `the hung ${step} is gone too`)
    assert.equal(launches(box), 0)
  })

  test(`start check: a ${step} that never answers is cut off and asked again, says so, and is never read as "nobody is here"`, (t) => {
    if (!ready(t)) return
    const box = sandbox()
    t.after(box.cleanup)
    writeFileSync(join(box.fake, 'ps-count'), step === 'ps' ? '1' : '2')
    writeFileSync(join(box.fake, `${step}-hang`), '1')
    const r = runSync(box, box.generate('clone'), CHECK_FAST)
    assert.equal(r.status, 0, box.agentLog())
    const log = box.agentLog()
    assert.match(log, new RegExp(`${step} did not answer within 1s.*trying again`))
    // The second look finds the claude that was there all along, and the start waits for it.
    assert.match(log, /waiting for an incumbent claude/)
    assert.ok(log.indexOf('did not answer') < log.indexOf('waiting for an incumbent'))
    assert.ok(log.indexOf('waiting for an incumbent') < log.indexOf('starting agent'))
    assert.equal(alive(hungPid(box, step)), false)
    assert.equal(launches(box), 1)
  })
}

test('start check: one that never finishes starts nothing, and after the limit launch-status names it for the owner', async (t) => {
  if (!ready(t)) return
  const box = sandbox()
  t.after(box.cleanup)
  writeFileSync(join(box.fake, 'ps-count'), '99')
  writeFileSync(join(box.fake, 'lsof-hang'), '99')
  const run = runAsync(box, box.generate('clone'), { ...CHECK_FAST, HOAI_START_CHECK_TELL_S: '5' })
  t.after(() => run.child.kill('SIGKILL'))
  await untilFile(join(box.state, 'launch-status'), /outcome=checking-folder step=lsof/, 'the first status')
  await untilFile(join(box.state, 'launch-status'), /outcome=folder-check-stuck step=lsof/, 'the stuck status')
  assert.match(box.agentLog(), /not started: .*lsof.*another session.*restart this computer/i)
  assert.equal(launches(box), 0)
  run.term()
  assert.equal((await run.exited).code, 0)
  assert.equal(launches(box), 0)
})

test('start check: a slow one that does answer is waited for, and agent.log says what took the time', (t) => {
  if (!ready(t)) return
  const box = sandbox()
  t.after(box.cleanup)
  writeFileSync(join(box.fake, 'ps-list'), '  4242 /usr/local/bin/claude\n')
  writeFileSync(join(box.fake, 'lsof-slow'), '2')
  writeFileSync(join(box.fake, 'lsof-out'), 'p4242\nfcwd\nn/somewhere/else\n')
  writeFileSync(join(box.fake, 'lsof-rc'), '0')
  const r = runSync(box, box.generate('clone'))
  assert.equal(r.status, 0, box.agentLog())
  assert.match(box.agentLog(), /lsof took [23]s/)
  assert.doesNotMatch(box.agentLog(), /did not answer/)
  assert.equal(launches(box), 1)
})

test('start check: every claude on the computer is asked about in ONE lsof, and only one in this folder holds the start', (t) => {
  if (!ready(t)) return
  const box = sandbox()
  t.after(box.cleanup)
  writeFileSync(join(box.fake, 'ps-list'), '  11 claude\n  12 /opt/x/claude\n  13 /usr/bin/claude-helper\n  14 node\n  15 claude\n')
  // 12 ended in between: lsof leaves it out and exits 1, which is an answer, not a failure.
  writeFileSync(join(box.fake, 'lsof-out'), `p11\nfcwd\nn/somewhere/else\np15\nfcwd\nn${box.realWorkdir}/inner\n`)
  writeFileSync(join(box.fake, 'lsof-rc'), '1')
  const r = runSync(box, box.generate('clone'))
  assert.equal(r.status, 0, box.agentLog())
  const asked = box.calls().filter((c) => c[0] === 'lsof')
  assert.equal(asked.length, 1)
  assert.ok(asked[0].includes('11,12,15'), asked[0].join(' '))
  assert.doesNotMatch(box.agentLog(), /waiting for an incumbent|did not answer/)
  assert.equal(launches(box), 1)
})

test('start check: an lsof that was killed is no answer either', (t) => {
  if (!ready(t)) return
  const box = sandbox()
  t.after(box.cleanup)
  // The fake sleep returns at once: a list that runs out within the limit would make "nobody is here" true.
  writeFileSync(join(box.fake, 'ps-count'), '99999')
  writeFileSync(join(box.fake, 'lsof-out'), '')
  writeFileSync(join(box.fake, 'lsof-rc'), '137')
  // 2 s failed 3 of 4 runs alone on a real Mac.
  const r = spawnSync(BASH!, [box.generate('clone')], { cwd: box.workdir, env: box.env(), encoding: 'utf8', timeout: 8_000, killSignal: 'SIGTERM' })
  assert.ok(r.status === 0 || r.signal === 'SIGTERM')
  assert.match(box.agentLog(), /lsof ended by a signal \(137\).*trying again/)
  assert.equal(launches(box), 0)
})

test('start check: an answer that could not be kept (no write, or a full disk) is no answer, never "nobody is here"', (t) => {
  if (!ready(t)) return
  const box = sandbox()
  t.after(box.cleanup)
  writeFileSync(join(box.fake, 'ps-count'), '99999')
  // Where the answers are kept takes no writes: the file of the first version and the folder of this one.
  writeFileSync(join(box.state, 'start-check.out'), '')
  chmodSync(join(box.state, 'start-check.out'), 0o400)
  mkdirSync(join(box.state, 'start-checks'), { mode: 0o500 })
  const r = spawnSync(BASH!, [box.generate('clone')], { cwd: box.workdir, env: box.env(), encoding: 'utf8', timeout: 4_000, killSignal: 'SIGTERM' })
  assert.ok(r.status === 0 || r.signal === 'SIGTERM')
  assert.match(box.agentLog(), /the answer of ps could not be kept.*trying again/)
  assert.equal(launches(box), 0)
})

test('start check: when answers cannot be kept, a tmux server on this socket is still ended, as the log says', (t) => {
  if (!ready(t)) return
  const box = sandbox()
  t.after(box.cleanup)
  writeFileSync(join(box.fake, 'ps-count'), '99999')
  mkdirSync(join(box.state, 'start-checks'), { mode: 0o500 })
  const r = spawnSync(BASH!, [box.generate('clone')], { cwd: box.workdir, env: box.env(), encoding: 'utf8', timeout: 4_000, killSignal: 'SIGTERM' })
  assert.ok(r.status === 0 || r.signal === 'SIGTERM')
  assert.match(box.agentLog(), /the answer of tmux on socket hoai-42 could not be kept; ending any server there/)
  // The stop on SIGTERM ends the server once more; the start check must have ended it before that.
  assert.ok(box.calls().filter(isTmux('kill-server')).length >= 2, 'kill-server ran at the start check, not only its log line')
  assert.equal(launches(box), 0)
})

test('start check: a ps that lists nothing, not even itself, lost its answer (a full disk) and is asked again', (t) => {
  if (!ready(t)) return
  const box = sandbox()
  t.after(box.cleanup)
  writeFileSync(join(box.fake, 'ps-empty'), '')
  const r = spawnSync(BASH!, [box.generate('clone')], { cwd: box.workdir, env: box.env(), encoding: 'utf8', timeout: 4_000, killSignal: 'SIGTERM' })
  assert.ok(r.status === 0 || r.signal === 'SIGTERM')
  assert.match(box.agentLog(), /ps did not list itself.*trying again/)
  assert.equal(launches(box), 0)
})

for (const [flag, said] of [
  ['ps-cut', /ps stopped before its list was whole \(exit 1\).*trying again/],
  ['ps-noself', /ps did not list itself.*trying again/],
] as const) {
  test(`start check: a ps list that is not whole (${flag}) is no answer, and nothing starts`, (t) => {
    if (!ready(t)) return
    const box = sandbox()
    t.after(box.cleanup)
    writeFileSync(join(box.fake, flag), '')
    const r = spawnSync(BASH!, [box.generate('clone')], { cwd: box.workdir, env: box.env(), encoding: 'utf8', timeout: 4_000, killSignal: 'SIGTERM' })
    assert.ok(r.status === 0 || r.signal === 'SIGTERM')
    assert.match(box.agentLog(), said)
    assert.equal(launches(box), 0)
  })
}

test('start check: an answer file that takes no more writes after one look never lets the last answer count again', async (t) => {
  if (!ready(t)) return
  if (process.getuid?.() === 0) return t.skip('root writes through 0444')
  const box = sandbox()
  t.after(box.cleanup)
  writeFileSync(join(box.fake, 'ps-count'), '99999')
  writeFileSync(join(box.fake, 'lsof-out'), `p4242\nfcwd\nn${box.realWorkdir}\n`)
  writeFileSync(join(box.fake, 'lsof-rc'), '0')
  const run = runAsync(box, box.generate('clone'), CHECK_FAST)
  t.after(() => run.child.kill('SIGKILL'))
  await untilFile(join(box.state, 'agent.log'), /waiting for an incumbent claude/, 'the first look')
  const checks = join(box.state, 'start-checks')
  for (const f of readdirSync(checks)) chmodSync(join(checks, f), 0o444)
  // The claude goes away: a check that still answers would now see nobody and start.
  writeFileSync(join(box.fake, 'ps-count'), '0')
  await untilFile(join(box.state, 'agent.log'), /could not be kept.*trying again/, 'the next look')
  assert.equal(launches(box), 0)
  run.term()
  await run.exited
  assert.equal(launches(box), 0)
})

test('start check: a tmux server that does not answer is cut off too, and named', (t) => {
  if (!ready(t)) return
  const box = sandbox()
  t.after(box.cleanup)
  writeFileSync(join(box.fake, 'tmux-hang'), '')
  const r = runSync(box, box.generate('clone'), CHECK_FAST)
  assert.equal(r.status, 0, box.agentLog())
  assert.match(box.agentLog(), /tmux server on socket hoai-42 did not answer within 1s/)
  assert.ok(box.calls().some(isTmux('kill-server')), 'it is ended like any server left from an earlier run')
  assert.equal(launches(box), 1)
})

test('WEDGED: the third fast lap is named with the measured reason, and the back-off sleep is interruptible', (t) => {
  if (!ready(t)) return
  const box = sandbox()
  t.after(box.cleanup)
  writeFileSync(join(box.state, 'failcount'), '2\n')
  const r = runSync(box, box.generate('marketplace'))
  assert.notEqual(r.status, 0)
  assert.equal(readFileSync(join(box.state, 'failcount'), 'utf8').trim(), '3')
  assert.match(box.agentLog(), /starting agent \(consecutive fast-fails: 2\)/)
  assert.match(box.agentLog(), /WEDGED: agent exited after \d+s \(plugin root missing\), 3 times in a row\./)
  assert.match(box.agentLog(), /Last launch: .*outcome=plugin-root-missing/)
  assert.ok(box.calls().some((c) => c[0] === 'sleep' && c[1] === '60'))
  assert.doesNotMatch(box.agentLog(), /syntax error|command not found|unbound variable|bad substitution/)
})

test('gatefix1: after hoai says gate-held (3 unanswered startup screens in a row) run.sh STOPS relaunching, says why in one plain line naming the screen, and a stop still ends it', async (t) => {
  if (!ready(t)) return
  const box = sandbox()
  t.after(box.cleanup)
  writeFileSync(join(box.fake, 'run-pane'), '')
  writeFileSync(join(box.state, 'gate-unanswered'), '3\n')
  writeFileSync(
    join(box.fake, 'node-status'),
    '2026-12-10 19:12:08 outcome=gate-held:channels why=gate-unreadable:channels answered=[] screen="WARNING: Loading development channels 2. Exit enter to confirm esc to cancel" tries=3 killed=4242 compact=on\n',
  )
  const run = runAsync(box, box.generate('clone'))
  t.after(() => run.child.kill('SIGKILL'))
  await untilFile(join(box.state, 'agent.log'), /STOPPED/, 'the stop line')
  // Still running, and holding: the OS service would relaunch a run.sh that exits.
  await new Promise((r) => setTimeout(r, 500))
  assert.equal(run.child.exitCode, null, 'run.sh holds instead of exiting into another launch')
  const launches = box.calls().filter(isTmux('new-session')).length
  assert.equal(launches, 1, 'one launch, no relaunch')
  const stopLines = box.agentLog().split('\n').filter((l) => /STOPPED/.test(l))
  assert.equal(stopLines.length, 1, 'ONE plain line')
  assert.match(stopLines[0]!, /STOPPED: agent 42 is not started again\. Claude Code showed a start up screen HOAI could not read on 3 launches in a row, and nothing was pressed on it: "WARNING: Loading development channels 2\. Exit enter to confirm esc to cancel"\. To try again: hoai-agent restart --assistant 42/)
  assert.equal(existsSync(join(box.state, 'gate-unanswered')), false, 'a restart starts the count again')
  assert.match(box.status(), /outcome=gate-held:channels/, 'launch-status keeps the reason for status and the watcher')
  run.term()
  const { code } = await run.exited
  assert.equal(code, 0)
  assert.doesNotMatch(box.agentLog(), /syntax error|command not found|unbound variable|bad substitution/)
})

/** run.sh with hoai's gate-held status line given, until its one STOPPED line; that line. */
async function stoppedLineFor(t: TestContext, status: string): Promise<{ line: string; box: Box }> {
  const box = sandbox()
  t.after(box.cleanup)
  writeFileSync(join(box.fake, 'run-pane'), '')
  writeFileSync(join(box.state, 'gate-unanswered'), '3\n')
  writeFileSync(join(box.fake, 'node-status'), status)
  const run = runAsync(box, box.generate('clone'))
  t.after(() => run.child.kill('SIGKILL'))
  await untilFile(join(box.state, 'agent.log'), /STOPPED/, 'the stop line')
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(run.child.exitCode, null, 'run.sh holds instead of exiting into another launch')
  const stopLines = box.agentLog().split('\n').filter((l) => /STOPPED/.test(l))
  assert.equal(stopLines.length, 1, 'ONE plain line')
  run.term()
  await run.exited
  assert.doesNotMatch(box.agentLog(), /syntax error|command not found|unbound variable|bad substitution/)
  return { line: stopLines[0]!, box }
}

test('account rule: an account screen HOAI did not answer, and a confirm screen it stopped on, each say what happened and how the owner chooses', async (t) => {
  if (!ready(t)) return
  // HOAI answers Claude Code's account screen when it can tell that the account on it is the one the
  // agent uses now, in the words it knows (lib/gate-block.tcl, the account rule). A hold on it means it
  // did not; a hold on the confirm screen means Copy was chosen and the next screen was not the one
  // HOAI knows. Both are read on the FIRST launch and refused by rule, so never "could not read on
  // 3 launches", and neither claims a reason HOAI did not check.
  const cases = [
    {
      why: 'gate-refused:account',
      answered: '',
      screen: 'This session belongs to another account Started as owner-a@example.com Logged in as owner-c@example.com Exit Claude Code Change login Copy to owner-c@example.com and continue',
      says: /STOPPED: agent 42 is not started again\. Claude Code asks which login to continue this session on \("This session belongs to another account"\)\. HOAI answers that by itself only when it can tell that the account on the screen is the one this agent uses now, and it could not tell that here\./,
    },
    {
      why: 'gate-refused:copy',
      answered: 'account',
      screen: 'Copy this session to owner-c@example.com Continue Go back',
      says: /STOPPED: agent 42 is not started again\. Claude Code asked which login to continue this session on, and HOAI chose to copy it to the login this agent uses now, but the screen after that did not show the words HOAI knows, so HOAI pressed nothing there\./,
    },
  ]
  for (const { why, answered, screen, says } of cases) {
    const { line, box } = await stoppedLineFor(
      t,
      `2026-01-02 03:04:05 outcome=gate-held:${why.split(':')[1]} why=${why} answered=[${answered}] screen="${screen}" tries=3 killed=4242 compact=on\n`,
    )
    assert.match(line, says, why)
    assert.ok(line.includes(`Open the folder with hoai and choose there: cd "${box.realWorkdir}" && hoai.`), line)
    assert.match(line, /Then restart the agent: hoai-agent restart --assistant 42$/)
    assert.doesNotMatch(line, /could not read|3 launches|never chooses/)
    assert.doesNotMatch(line, /@/, 'the line names no login')
  }
})

test('a hold on an arrow whose marker never moved says so, never that the screen could not be read or that nothing was pressed', async (t) => {
  if (!ready(t)) return
  const stuck = async (gate: string, answered: string, screen: string) =>
    (await stoppedLineFor(t, `2026-01-02 03:04:05 outcome=gate-held:${gate} why=gate-selection-stuck:${gate} answered=[${answered}] screen="${screen}" tries=3 killed=4242 compact=on\n`)).line
  const account = await stuck('account', '', 'This session belongs to another account')
  assert.match(account, /STOPPED: agent 42 is not started again\. Claude Code showed a start up screen on 3 launches in a row, and HOAI could not see its arrow key move the marker there, so it pressed no Enter on it: "This session belongs to another account"\./)
  const copy = await stuck('copy', 'account', 'Copy this session to')
  assert.match(copy, /on 3 launches in a row, after HOAI chose to copy this session to the login this agent uses now, and HOAI could not see its arrow key move the marker there/)
  for (const line of [account, copy]) assert.doesNotMatch(line, /could not read|nothing was pressed/)
})

test('a hold on the question about an old chat in other words than the known ones says that it may cost money, that nothing was pressed, and how the owner chooses', async (t) => {
  if (!ready(t)) return
  const priced = 'Resume this conversation? This conversation has been inactive for 3d and is 21k tokens long. Resuming it will be billed as extra usage, about $4.'
  for (const gate of ['conversation', 'resume']) {
    const { line, box } = await stoppedLineFor(t, `2026-12-22 09:00:00 outcome=gate-held:${gate} why=gate-unreadable:${gate} answered=[channels] screen="${priced}" tries=3 killed=4242 compact=on\n`)
    assert.ok(line.includes(`STOPPED: agent 42 is not started again. Claude Code asks whether to go on with this agent's old chat, in words HOAI does not answer by itself: "${priced}". It may cost money, so HOAI pressed nothing. Open the folder with hoai and choose there: cd "${box.realWorkdir}" && hoai. Then restart the agent: hoai-agent restart --assistant 42`), line)
  }
})

test('gatefix2: a hold whose key was pressed and ignored does not say "nothing was pressed"', async (t) => {
  if (!ready(t)) return
  // why=key-ignored:<gate> (gatefix3; gatefix2 said no-live-marker): the block read the gate and
  // pressed the option it read, and claude painted nothing after it (review rvgatefix1 finding 1).
  // Saying "nothing was pressed on it" would be false.
  const { line } = await stoppedLineFor(
    t,
    '2026-12-11 09:00:00 outcome=gate-held:channels why=key-ignored:channels answered=[channels] screen="is for local channel development only. 1. I am using this for local development 2. Exit" tries=3 killed=4242 compact=on\n',
  )
  assert.match(line, /STOPPED: agent 42 is not started again\. Claude Code stayed on a start up screen after HOAI pressed the option it read there, on 3 launches in a row: "is for local channel development only\. 1\. I am using this for local development 2\. Exit"\. To try again: hoai-agent restart --assistant 42$/)
  assert.doesNotMatch(line, /nothing was pressed/)
})

test('gatefix3: why=no-live-marker alone never says HOAI pressed: a key went out only when the verdict is key-ignored', async (t) => {
  if (!ready(t)) return
  // Review rvgatefix2 finding 5: the "pressed" line was chosen from why=no-live-marker, which also
  // holds for a start up screen found in the supervised wait that no key ever went to (an update
  // notice painted after the dev channels key, a screen painted late). Its own words, and the truth.
  const { line } = await stoppedLineFor(
    t,
    '2026-12-12 09:00:00 outcome=gate-held:unknown why=no-live-marker answered=[channels] screen="Claude Code has been updated to 2.2.0 What\'s new: faster start up Press Enter to continue" tries=3 killed=4242 compact=on\n',
  )
  assert.match(line, /STOPPED: agent 42 is not started again\. Claude Code showed a start up screen HOAI could not read on 3 launches in a row, and nothing was pressed on it: "Claude Code has been updated to 2\.2\.0 What's new: faster start up Press Enter to continue"\. To try again: hoai-agent restart --assistant 42$/)
  assert.doesNotMatch(line, /HOAI pressed/)
})

test('gatefix3: a signed out Claude Code ("Select login method") and its first run setup ("Choose the text style") are each held with what the owner does', async (t) => {
  if (!ready(t)) return
  // Recorded on real Claude Code 2.1.346 with a config that never finished first run setup: the
  // theme picker, then the login method screen. HOAI answers neither: signing in is the owner's.
  const login = await stoppedLineFor(
    t,
    '2026-12-12 09:00:00 outcome=gate-held:login why=gate-refused:login answered=[] screen="Select login method: 1. Claude account with subscription 2. Anthropic Console account" tries=3 killed=4242 compact=on\n',
  )
  assert.match(login.line, /STOPPED: agent 42 is not started again\. Claude Code asks how to log in \("Select login method"\): it is not signed in on this machine, and HOAI never signs in for the owner\./)
  assert.ok(login.line.includes(`cd "${login.box.realWorkdir}" && hoai.`), login.line)
  assert.match(login.line, /Then restart the agent: hoai-agent restart --assistant 42$/)
  assert.doesNotMatch(login.line, /could not read|3 launches|HOAI pressed/)
  const theme = await stoppedLineFor(
    t,
    '2026-12-12 09:00:00 outcome=gate-held:theme why=gate-refused:theme answered=[] screen="Choose the text style that looks best with your terminal To change this later, run /theme" tries=3 killed=4242 compact=on\n',
  )
  // Review rvgatefix3 nit 3: the block knows only that the theme picker is up. A config folder that
  // was never set up shows the same picker, so the line says nothing about settings being reset.
  assert.match(theme.line, /STOPPED: agent 42 is not started again\. Claude Code is showing its first run setup \("Choose the text style"\) and HOAI never finishes setup for the owner\. Finish it once in the folder with hoai: /)
  assert.doesNotMatch(theme.line, /reset/)
  assert.ok(theme.line.includes(`cd "${theme.box.realWorkdir}" && hoai.`), theme.line)
  assert.doesNotMatch(theme.line, /could not read|3 launches|HOAI pressed/)
})
