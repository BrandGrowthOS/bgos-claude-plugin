/**
 * Remote /compact injection: structural safety of the send-keys builders.
 *
 * THE invariant under guard: nothing derived from user/chat content can ever
 * be typed into the CLI's composer. The only injectable strings are the
 * fixed literals in the frozen INJECTABLE_LITERALS allow-list plus the
 * 'Enter' key name; targets/sockets come only from supervisor-set env vars
 * and are validated against strict character sets.
 *
 * Run with:  npm test      (node --test, no extra deps)
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { keyOf } from './helpers/tmux-key.ts'

import {
  GOAL_CONDITION_MAX,
  INJECTABLE_LITERALS,
  resolveTmuxTarget,
  buildProbeArgs,
  buildGoalSetInjectionSteps,
  buildInjectionSteps,
  type TmuxTarget,
} from '../lib/compact-inject.ts'

// ── Allow-list structure ─────────────────────────────────────────────────────

test('allow-list is frozen and contains exactly the known fixed literals', () => {
  assert.ok(Object.isFrozen(INJECTABLE_LITERALS))
  assert.deepEqual(INJECTABLE_LITERALS, {
    compact: '/compact',
    goalClear: '/goal clear',
  })
})

test('buildInjectionSteps throws on a key outside the allow-list', () => {
  const t: TmuxTarget = { target: 's', socketArgs: [], source: 'env-session' }
  assert.throws(() =>
    // Simulates a caller smuggling a free string past the type system.
    buildInjectionSteps(t, 'rm -rf /' as unknown as 'compact'),
  )
})

test('every injected key is either an allow-listed literal or Enter', () => {
  const t: TmuxTarget = {
    target: 'data-900',
    socketArgs: ['-L', 'default'],
    source: 'env-session',
  }
  const allowed = new Set<string>(Object.values(INJECTABLE_LITERALS))
  for (const key of Object.keys(INJECTABLE_LITERALS) as Array<
    keyof typeof INJECTABLE_LITERALS
  >) {
    const steps = buildInjectionSteps(t, key)
    assert.equal(steps.length, 3, 'literal, Enter, paste-safety Enter')
    for (const step of steps) {
      // Shape: tmux [socketArgs] send-keys -t <target> then the payload.
      assert.equal(step.argv[0], 'tmux')
      const sendKeysIdx = step.argv.indexOf('send-keys')
      assert.ok(sendKeysIdx > 0)
      assert.deepEqual(step.argv.slice(1, sendKeysIdx), t.socketArgs)
      assert.equal(step.argv[sendKeysIdx + 1], '-t')
      assert.equal(step.argv[sendKeysIdx + 2], t.target)
      const payload = step.argv.slice(sendKeysIdx + 3)
      const isLiteralStep =
        payload.length === 3 &&
        payload[0] === '-l' &&
        payload[1] === '--' &&
        allowed.has(payload[2]!)
      const isEnterStep = payload.length === 1 && payload[0] === 'Enter'
      assert.ok(
        isLiteralStep || isEnterStep,
        `unexpected injected payload: ${JSON.stringify(payload)}`,
      )
    }
    // First step types the literal (with -l so tmux never key-name-expands
    // it), later steps only press Enter.
    assert.equal(steps[0]!.argv.at(-3), '-l')
    assert.equal(steps[0]!.argv.at(-2), '--', 'the separator guards a literal that starts with a dash')
    assert.ok(allowed.has(steps[0]!.argv.at(-1)!))
    assert.equal(steps[1]!.argv.at(-1), 'Enter')
    assert.equal(steps[2]!.argv.at(-1), 'Enter')
    assert.ok(steps[1]!.delayMsBefore > 0 && steps[2]!.delayMsBefore > 0)
  }
})

// ── Capability detection ─────────────────────────────────────────────────────

test('capability OFF when no env contract and not inside tmux', () => {
  assert.equal(resolveTmuxTarget({}), null)
})

test('BGOS_TMUX_SESSION turns the capability ON (default socket)', () => {
  const t = resolveTmuxTarget({ BGOS_TMUX_SESSION: 'data-900' })
  assert.ok(t)
  assert.equal(t.target, 'data-900')
  assert.deepEqual([...t.socketArgs], [])
  assert.equal(t.source, 'env-session')
})

test('BGOS_TMUX_SOCKET selects a named socket via -L', () => {
  const t = resolveTmuxTarget({
    BGOS_TMUX_SESSION: 'data-900',
    BGOS_TMUX_SOCKET: 'fleet',
  })
  assert.ok(t)
  assert.deepEqual([...t.socketArgs], ['-L', 'fleet'])
})

test('auto-detect: inherited TMUX + TMUX_PANE targets the exact pane via -S', () => {
  const t = resolveTmuxTarget({
    TMUX: '/private/tmp/tmux-501/default,59935,1',
    TMUX_PANE: '%12',
  })
  assert.ok(t)
  assert.equal(t.target, '%12')
  assert.deepEqual([...t.socketArgs], ['-S', '/private/tmp/tmux-501/default'])
  assert.equal(t.source, 'tmux-pane')
})

test('explicit BGOS_TMUX_SESSION wins over auto-detect', () => {
  const t = resolveTmuxTarget({
    BGOS_TMUX_SESSION: 'data-900',
    TMUX: '/tmp/tmux-1/default,1,0',
    TMUX_PANE: '%3',
  })
  assert.ok(t)
  assert.equal(t.target, 'data-900')
  assert.equal(t.source, 'env-session')
})

test('BGOS_REMOTE_COMPACT=off hard-disables everything', () => {
  assert.equal(
    resolveTmuxTarget({
      BGOS_REMOTE_COMPACT: 'off',
      BGOS_TMUX_SESSION: 'data-900',
      TMUX: '/tmp/tmux-1/default,1,0',
      TMUX_PANE: '%3',
    }),
    null,
  )
})

test('malformed targets and sockets are rejected (defense in depth)', () => {
  assert.equal(resolveTmuxTarget({ BGOS_TMUX_SESSION: 'a session' }), null)
  assert.equal(resolveTmuxTarget({ BGOS_TMUX_SESSION: 'x;rm -rf /' }), null)
  assert.equal(resolveTmuxTarget({ BGOS_TMUX_SESSION: '$(boom)' }), null)
  assert.equal(
    resolveTmuxTarget({ BGOS_TMUX_SESSION: 'ok', BGOS_TMUX_SOCKET: 'a b' }),
    null,
  )
  assert.equal(
    resolveTmuxTarget({ TMUX: 'not-absolute,1,0', TMUX_PANE: '%3' }),
    null,
  )
  assert.equal(
    resolveTmuxTarget({ TMUX: '/tmp/sock,1,0', TMUX_PANE: 'nope' }),
    null,
  )
})

test('probe argv resolves any target spec via display-message', () => {
  const t: TmuxTarget = {
    target: '%12',
    socketArgs: ['-S', '/tmp/sock'],
    source: 'tmux-pane',
  }
  assert.deepEqual(buildProbeArgs(t), [
    'tmux', '-S', '/tmp/sock', 'display-message', '-p', '-t', '%12', 'ok',
  ])
})

// The one parameterised literal
//
// The owner's goal condition is the only chat derived text that may ever reach
// a key sequence. It reaches one through buildGoalSetInjectionSteps and through
// nothing else, so every rule that keeps it from becoming a SECOND command is
// tested here rather than at the call site.

const GOAL_TARGET: TmuxTarget = {
  target: '%12',
  socketArgs: ['-S', '/tmp/sock'],
  source: 'tmux-pane',
}

test('a goal set types "/goal <condition>" as ONE literal, then Enter twice', () => {
  const steps = buildGoalSetInjectionSteps(GOAL_TARGET, 'every sign up test passes')
  assert.ok(steps, 'a plain one line condition must be accepted')
  assert.equal(steps.length, 3, 'literal, Enter, paste-safety Enter')
  assert.deepEqual(steps[0]!.argv, [
    'tmux', '-S', '/tmp/sock', 'send-keys', '-t', '%12',
    '-l', '--', '/goal every sign up test passes',
  ])
  assert.equal(steps[0]!.delayMsBefore, 0)
  assert.deepEqual(steps[1]!.argv.slice(-1), ['Enter'])
  assert.deepEqual(steps[2]!.argv.slice(-1), ['Enter'])
  assert.ok(steps[1]!.delayMsBefore > 0 && steps[2]!.delayMsBefore > 0)
})

test('the separator comes before the literal, so a condition starting with a dash is TEXT', () => {
  // Without the separator tmux reads a leading -r as a flag of send-keys and
  // the owner's goal is silently truncated or refused. /compact never hit this;
  // a typed condition can begin with anything.
  const steps = buildGoalSetInjectionSteps(GOAL_TARGET, '-r is handled everywhere')
  assert.ok(steps)
  const sep = steps[0]!.argv.indexOf('--')
  const literal = steps[0]!.argv.indexOf('/goal -r is handled everywhere')
  assert.ok(sep > 0, 'the argv must carry a -- separator')
  assert.equal(literal, sep + 1, 'the separator must come immediately before the literal')
})

test('the condition validator refuses everything that could smuggle a second command', () => {
  // Returns null, never throws: this is reached from a socket handler's path,
  // and a throw there takes the channel down.
  for (const bad of [
    '',
    '   ',
    '\t\t',
    'two\nlines',
    'two\rlines',
    'a bell \u0007 inside',
    'a null \u0000 inside',
    'an escape \u001b[2J inside',
    '/clear',
    '  /goal something',
    'x'.repeat(GOAL_CONDITION_MAX + 1),
  ]) {
    assert.equal(
      buildGoalSetInjectionSteps(GOAL_TARGET, bad),
      null,
      `a condition ${JSON.stringify(bad.slice(0, 20))} must be refused`,
    )
  }
  // The runtime's own cap is 4000 characters, and exactly 4000 is legal.
  const atCap = 'y'.repeat(GOAL_CONDITION_MAX)
  const steps = buildGoalSetInjectionSteps(GOAL_TARGET, atCap)
  assert.ok(steps, 'a condition at the runtime cap must still be injectable')
  assert.equal(steps[0]!.argv.at(-1), `/goal ${atCap}`)
})

test('the validator answers null rather than throwing on a non string', () => {
  assert.equal(
    buildGoalSetInjectionSteps(GOAL_TARGET, undefined as unknown as string),
    null,
  )
  assert.equal(buildGoalSetInjectionSteps(GOAL_TARGET, 42 as unknown as string), null)
})

test('a refused condition builds NO argv at all, so nothing half typed can be sent', () => {
  // The refusal is the whole answer: a caller that ignores null and spreads it
  // would spread nothing, never a partial key sequence.
  assert.equal(buildGoalSetInjectionSteps(GOAL_TARGET, 'line one\nline two'), null)
})

test('automatic goal clear checks the same pane before typing and before each Enter', async () => {
  const { readFileSync } = await import('node:fs')
  const { accountScreen, confirmScreen, CHAT } = await import('./helpers/account-screens.ts')
  const inject = await import('../lib/compact-inject.ts')
  const server = readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
  const goal = server.slice(server.indexOf('async function runGoalInjection('), server.indexOf('function clearNativeGoal('))
  assert.match(goal, /await guardedTmux\(step\.argv, /)
  assert.doesNotMatch(goal, /execFileAsync\(step\.argv/)
  const target: TmuxTarget = { target: '%42', socketArgs: ['-S', '/sock'], source: 'tmux-pane' }
  for (const blockedAt of [0, 1, 2, 3]) {
    const sent: string[] = []
    const run = async (argv: readonly string[]) => {
      if (argv.includes('capture-pane')) {
        assert.deepEqual(argv, ['tmux', '-S', '/sock', 'capture-pane', '-p', '-t', '%42'])
        return sent.length === blockedAt ? (blockedAt === 1 ? confirmScreen() : accountScreen()) : sent.length ? CHAT.replace('❯ ', '❯ /goal clear') : CHAT
      }
      sent.push(keyOf(argv))
      return ''
    }
    for (const step of buildInjectionSteps(target, 'goalClear')) {
      try {
        await inject.guardedTmux(step.argv, run, step.expected)
      } catch (err) {
        assert.match(String(err), /account screen/)
        break
      }
    }
    assert.deepEqual(sent, ['/goal clear', 'Enter', 'Enter'].slice(0, blockedAt))
  }
})

test('all other tmux controls stop on a wrapped heading, blank pane or capture failure', async () => {
  const controls = await import('../lib/compact-inject.ts')
  const target: TmuxTarget = { target: '=agent:', socketArgs: ['-L', 'agent'], source: 'env-session' }
  const steps = [
    ...controls.buildInjectionSteps(target, 'compact'),
    ...controls.buildGoalSetInjectionSteps(target, 'ship the page')!,
    ...controls.buildInterruptSteps(target),
    ...controls.buildSetModelInjectionSteps(target, 'sonnet')!,
    ...controls.buildSetEffortInjectionSteps(target, 'high')!,
  ]
  for (const { argv } of steps) {
    if (!argv.includes('send-keys')) continue
    for (const pane of ['Copy this session\nto your current account?', 'This session belongs to\nanother account', '  ', null]) {
      const calls: string[][] = []
      await assert.rejects(controls.guardedTmux(argv, async args => {
        calls.push(args)
        if (pane === null) throw new Error('capture failed')
        return pane
      }), /account screen|capture failed/)
      assert.deepEqual(calls, [['tmux', '-L', 'agent', 'capture-pane', '-p', '-t', '=agent:']])
    }
  }
})

test('cropped confirmations and unknown dialogs stop every goal clear step, even below an old composer', async () => {
  const { recordedLooks, CHAT } = await import('./helpers/account-screens.ts')
  const { guardedTmux } = await import('../lib/compact-inject.ts')
  const cropped = recordedLooks().at(-1)!.split('\n').slice(-7).join('\n')
  assert.match(cropped, /❯ Continue\n +Go Back/)
  assert.doesNotMatch(cropped, /Copy this session/)
  for (const pane of [cropped, '❯ Continue', 'Choose a destination', CHAT + '\n' + cropped, CHAT + '\n❯ Unknown option\n  Cancel', CHAT + '\nNew question?']) {
    for (const { argv, expected } of buildInjectionSteps(GOAL_TARGET, 'goalClear')) {
      const sent: string[][] = []
      await assert.rejects(guardedTmux(argv, async args => {
        if (!args.includes('capture-pane')) sent.push(args)
        return pane
      }, expected))
      assert.deepEqual(sent, [])
    }
  }
})

test('goal clear cannot append to or submit an unrelated draft', async () => {
  const { CHAT } = await import('./helpers/account-screens.ts')
  const { guardedTmux } = await import('../lib/compact-inject.ts')
  for (const { argv, expected } of buildInjectionSteps(GOAL_TARGET, 'goalClear')) {
    await assert.rejects(guardedTmux(argv, async args => {
      assert.ok(args.includes('capture-pane'))
      return CHAT.replace('❯ ', '❯ /another')
    }, expected), /composer|account screen/)
  }
})

test('an empty composer after submission skips the paste Enter', async () => {
  const { CHAT } = await import('./helpers/account-screens.ts')
  const { guardedTmux } = await import('../lib/compact-inject.ts')
  const sent: string[] = []
  for (const { argv, expected } of buildInjectionSteps(GOAL_TARGET, 'goalClear')) {
    await guardedTmux(argv, async args => {
      if (args.includes('capture-pane')) return sent.length === 1 ? CHAT.replace('❯ ', '❯ /goal clear') : CHAT
      sent.push(keyOf(args))
      return ''
    }, expected)
  }
  assert.deepEqual(sent, ['/goal clear', 'Enter'])
})

test('rvplug533: a goal condition wider than the box is submitted once the box holds exactly that line, wrapped; any other draft is not', async () => {
  const { LIVE_354 } = await import('./helpers/account-screens.ts')
  const { guardedTmux } = await import('../lib/compact-inject.ts')
  const condition = 'every review finding is fixed with a test that fails without its change, the full suite and the typecheck are green, and the report names the commit'
  const steps = buildGoalSetInjectionSteps(GOAL_TARGET, condition)!
  const empty = LIVE_354['in a turn']!.pane
  const box = (...rows: string[]) => empty.replace(/\n❯\s*\n/, `\n${rows.join('\n')}\n`)
  const wrapped = ['❯ /goal every review finding is fixed with a test that fails without its change, the full suite and the', '  typecheck are green, and the report names the commit']
  const drive = async (draft: string) => {
    const sent: string[] = []
    for (const { argv, expected } of steps) {
      await guardedTmux(argv, async args => {
        if (args.includes('capture-pane')) return sent.length === 1 ? draft : empty
        sent.push(keyOf(args))
        return ''
      }, expected)
    }
    return sent
  }
  assert.deepEqual(await drive(box(...wrapped)), [`/goal ${condition}`, 'Enter'])
  for (const draft of [
    box(wrapped[0]!), box(wrapped[0]!, `${wrapped[1]} now`), box(wrapped[0]!.replace('/goal', '/clear'), wrapped[1]!), box(...wrapped, '  and one more row'),
    box(wrapped[0]!.replace('every review', 'every  review'), wrapped[1]!), box(...wrapped).replace('· Cooking…', '  Do you want to proceed?'), box(wrapped[0]!, `  ❯ ${wrapped[1]!.trim()}`),
  ]) await assert.rejects(drive(draft), /composer/, draft)
})

test('on a real tmux: typed text arrives letter for letter, and not one letter goes out when the account question came up after the last read', { skip: spawnSync('tmux', ['-V']).status !== 0, timeout: 120_000 }, async () => {
  const { CHAT, accountScreen, confirmScreen } = await import('./helpers/account-screens.ts')
  const { guardedTmux } = await import('../lib/compact-inject.ts')
  const dir = mkdtempSync(join(tmpdir(), 'hoai-type-'))
  const socket = join(dir, 's')
  const tmux = (...args: string[]) => spawnSync('tmux', ['-S', socket, ...args], { encoding: 'utf8' })
  const [got, shown, script] = ['got', 'shown', 'pane.mjs'].map((name) => join(dir, name)) as [string, string, string]
  writeFileSync(script, `import { appendFileSync, readFileSync } from 'node:fs'
process.stdin.setRawMode(true); process.stdin.on('data', (d) => appendFileSync(${JSON.stringify(got)}, d))
let last; setInterval(() => { const t = readFileSync(${JSON.stringify(shown)}, 'utf8'); if (t !== last) process.stdout.write('\\x1b[2J\\x1b[H' + (last = t).replace(/\\n/g, '\\r\\n')) }, 20)`)
  const plain = (text: string) => text.replace(/\n?hoai-pane-width:\d+\s*$/, '').trimEnd()
  const target: TmuxTarget = { target: '=k:', socketArgs: ['-S', socket], source: 'env-session' }
  const conditions = ['ship the page', `it's "done" when 100% of #{pane_pid} #S $HOME ~ \\n \\ 'quoted' tests pass; then stop ; é 報告 %1 %% {a}`, 'x'.repeat(3900)]
  try {
    writeFileSync(got, '')
    writeFileSync(shown, plain(CHAT))
    const started = tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'k', '-x', '200', '-y', '60', process.execPath, script)
    assert.equal(started.status, 0, started.stderr)
    const settle = async (text: string) => {
      writeFileSync(shown, plain(text))
      const wanted = plain(text).split('\n').at(-1)!.trim()
      for (let i = 0; i < 200 && !tmux('capture-pane', '-p', '-t', '=k:').stdout.trim().endsWith(wanted); i++) await new Promise((r) => setTimeout(r, 50))
      await new Promise((r) => setTimeout(r, 60))
    }
    const type = async (argv: string[], later: string | null) => {
      await settle(CHAT)
      writeFileSync(got, '')
      const run = async (args: string[]) => {
        if (!args.includes('capture-pane') && later) await settle(later)
        const out = spawnSync(args[0]!, args.slice(1), { encoding: 'utf8' })
        if (out.status !== 0) throw new Error(out.stderr)
        return out.stdout
      }
      const end = await guardedTmux(argv, run).then(() => 'typed', (err) => String(err))
      await new Promise((r) => setTimeout(r, 300))
      return [end, readFileSync(got, 'utf8')]
    }
    for (const condition of conditions) {
      const { argv } = buildGoalSetInjectionSteps(target, condition)![0]!
      assert.deepEqual(await type(argv, null), ['typed', `/goal ${condition}`])
      for (const later of [accountScreen(), confirmScreen()]) {
        const [end, typed] = await type(argv, later)
        assert.match(end!, /account screen came up/)
        assert.equal(typed, '', 'not one letter')
      }
    }
  } finally {
    tmux('kill-server')
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a verified model pane must still match at the last read', async () => {
  const { CHAT, confirmScreen } = await import('./helpers/account-screens.ts')
  const { guardedTmux, buildModelSwitchConfirmArgs } = await import('../lib/compact-inject.ts')
  const approvedPane = CHAT.replace('❯ ', '❯ /model opus')
  for (const pane of [CHAT, confirmScreen(), '  ❯ Continue\n  Go Back']) {
    await assert.rejects(guardedTmux(buildModelSwitchConfirmArgs(GOAL_TARGET), async args => {
      assert.ok(args.includes('capture-pane') && args.includes('-e'))
      return pane
    }, { approvedPane }), /account screen|pane changed/)
  }
})

test('round 4 goal clear rejects every cut over a stale composer, including both partial headings', async () => {
  const { recordedLooks, CHAT } = await import('./helpers/account-screens.ts')
  const { guardedTmux } = await import('../lib/compact-inject.ts')
  const steps = buildInjectionSteps(GOAL_TARGET, 'goalClear')
  const screens = ['This session belongs to another account', 'Copy this session to owner-b-long@example.com?', ...recordedLooks()]
  for (const frame of screens) {
    const cells = Array.from(frame.trim())
    for (let i = 1; i <= cells.length; i++) {
      const extra = cells.slice(0, i).join('')
      for (const { argv, expected } of steps) {
        const sent: string[] = []
        const box = expected ? CHAT.replace('❯ ', '❯ /goal clear') : CHAT
        await assert.rejects(guardedTmux(argv, async args => {
          if (!args.includes('capture-pane')) sent.push(keyOf(args))
          return extra + '\n' + box
        }, expected), 'cut ' + i)
        assert.deepEqual(sent, [])
      }
    }
  }
})

test('round 4 each injection and retry needs two identical complete reads, including styled panes', async () => {
  const { CHAT } = await import('./helpers/account-screens.ts')
  const { guardedTmux } = await import('../lib/compact-inject.ts')
  for (const step of buildInjectionSteps(GOAL_TARGET, 'goalClear')) {
    const box = step.expected ? CHAT.replace('❯ ', '❯ /goal clear') : CHAT
    for (const expected of [step.expected, { approvedPane: box }]) {
      let reads = 0
      const sent: string[] = []
      await assert.rejects(guardedTmux(step.argv, async args => {
        if (args.includes('capture-pane')) return ++reads === 1 ? box : box.replace('? for shortcuts', 'paste again to expand')
        sent.push(keyOf(args))
        return ''
      }, expected))
      assert.equal(reads, 2)
      assert.deepEqual(sent, [])
    }
  }
})

test('round 4 a seeded cut of each recorded composer, picker and gate cannot authorize typing', async () => {
  const { readdirSync, readFileSync } = await import('node:fs')
  const { guardedTmux } = await import('../lib/compact-inject.ts')
  const fixtures = new URL('./fixtures/', import.meta.url)
  const frames: string[] = []
  for (const version of ['310', '319']) {
    const dir = new URL('claude-2.1.' + version + '-composer/', fixtures)
    for (const name of readdirSync(dir).sort()) {
      if (name.endsWith('.ansi')) frames.push(readFileSync(new URL(name, dir), 'utf8'))
    }
  }
  const limits = JSON.parse(readFileSync(new URL('limit-screens.json', fixtures), 'utf8')).screens
  const gates = JSON.parse(readFileSync(new URL('gate-paints.json', fixtures), 'utf8')).paints
  for (const id of Object.keys(limits)) frames.push(limits[id].capture)
  for (const id of Object.keys(gates)) frames.push(gates[id].screen)
  let seed = 559
  for (const frame of frames) {
    const cells = Array.from(frame.trimEnd())
    seed = (seed * 48271) % 2147483647
    const cut = cells.slice(0, 1 + seed % (cells.length - 1)).join('')
    for (const { argv, expected } of buildInjectionSteps(GOAL_TARGET, 'goalClear')) {
      let sent = false
      await assert.rejects(guardedTmux(argv, async args => {
        if (!args.includes('capture-pane')) sent = true
        return cut
      }, expected))
      assert.equal(sent, false)
    }
  }
})

test('a key and the last look are one step of tmux: an account question that comes up after the last read gets no Enter and no Escape; a heading quoted in the chat holds nothing', { skip: spawnSync('tmux', ['-V']).status !== 0 }, async () => {
  const { guardedTmux } = await import('../lib/compact-inject.ts')
  const { LIVE_354, accountScreen, confirmScreen } = await import('./helpers/account-screens.ts')
  const dir = mkdtempSync(join(tmpdir(), 'hoai-key-'))
  const socket = join(dir, 's')
  const tmux = (...args: string[]) => spawnSync('tmux', ['-S', socket, ...args], { encoding: 'utf8' })
  const got = join(dir, 'got')
  const live = LIVE_354['in a turn']!.pane
  const plain = (text: string) => text.replace(/\n?hoai-pane-width:\d+\s*$/, '')
  try {
    for (const [after, arrives] of [[null, true], [accountScreen(), false], [confirmScreen(), false]] as const) {
      writeFileSync(got, '')
      // One pane per case: it prints what is in the file, again when that changes, and keeps every byte typed into it.
      const shown = join(dir, 'shown')
      const quote = live.replace(/^/, '● It said: This session belongs to another account\n')
      writeFileSync(shown, quote)
      const script = join(dir, 'pane.mjs')
      writeFileSync(script, `import { appendFileSync, readFileSync } from 'node:fs'
process.stdin.setRawMode(true); process.stdin.on('data', (d) => appendFileSync(${JSON.stringify(got)}, d))
let last; setInterval(() => { const t = readFileSync(${JSON.stringify(shown)}, 'utf8'); if (t !== last) process.stdout.write('\\x1b[2J\\x1b[H' + (last = t).replace(/\\n/g, '\\r\\n')) }, 20)`)
      const started = tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'k', '-x', '200', '-y', '60', process.execPath, script)
      assert.equal(started.status, 0, started.stderr)
      const until = async (words: string) => {
        for (let i = 0; i < 200 && !tmux('capture-pane', '-p', '-t', '=k:').stdout.includes(words); i++) await new Promise((r) => setTimeout(r, 50))
      }
      await until('It said')
      let reads = 0
      const run = async (argv: string[]) => {
        // The question is painted after the last read and before the key.
        if (argv.includes('if-shell') && after) {
          writeFileSync(shown, plain(after))
          await until(after === confirmScreen() ? 'Copy this session to' : 'Started as')
        }
        if (argv.includes('capture-pane')) reads += 1
        return tmux(...argv.slice(3)).stdout
      }
      const press = guardedTmux(['tmux', '-S', socket, 'send-keys', '-t', '=k:', 'Escape'], run, { composer: '' })
      if (arrives) await press
      else await assert.rejects(press, /account screen came up/)
      assert.equal(reads, 2)
      await new Promise((r) => setTimeout(r, 200))
      assert.equal(readFileSync(got, 'utf8'), arrives ? '\x1b' : '')
      tmux('kill-server')
    }
  } finally {
    tmux('kill-server')
    rmSync(dir, { recursive: true, force: true })
  }
})
