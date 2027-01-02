/**
 * An agent stopped on the Claude usage limit comes back by itself once the Claude login changed, whether
 * or not its limit screen could be read (restartlimit1, mission 820 goal 12).
 *
 * THE REPORT. Several agents hit the weekly limit at once and the owner changed the Claude login. Each card
 * said "its screen did not show the limit choices clearly, so the watcher pressed nothing", then offered a
 * Restart, and the agents stayed down until a person went to the computer. Every way the limit pass could end
 * without its Enter ended in a notice, never in a restart.
 *
 * THE RULE HELD HERE. With proof that the login changed, an Enter that cannot be pressed or does not free the
 * agent is followed by one restart of that agent, recorded on disk first. Where the screen shows no picker (or
 * cannot be read) the session may be coming back by itself, so it is given a few quiet minutes before that.
 *
 * The screens are real ones of Claude Code 2.1.357 (test/fixtures/limit-screens-2.1.357.json). Everything else
 * is a fake: the disk, the clock, tmux, the signed in account, and the restart itself (lib/agent-relaunch.mjs,
 * tested through the owner's Restart and the sweep in test/watcher-checkup.test.ts).
 *
 * Run: npx tsx --test test/watcher-limit-restart.test.ts
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { agentServiceNamesFor, buildLaunchRecipe } from '../lib/agent-inventory.mjs'
import { pluginSkipped } from '../lib/agent-restart.mjs'
import { createStatusReader, peekAccount } from '../lib/claude-account-id.mjs'
import { nextLiveMarker } from '../lib/boot-hello.ts'
import { CONNECT_FAILURE_FILE_NAME, CONNECT_FAILURE_KEEP_MS, CONNECT_FAILURE_KEY } from '../lib/claude-preseed.mjs'
import { limitNoticeText, parseLimitNotice } from '../lib/limit-screen.mjs'
import { loginTokenOf, nextLimitWake } from '../lib/limit-wake.ts'
import { oweWakeAfterRelaunch, parseLimitWakeRecord } from '../lib/limit-wake-record.mjs'
import { LIMIT_NOTICE_FILE_NAME, LIMIT_WATCH_FILE_NAME, freeLimitFor, limitFreeObservation, runLimitPass } from '../lib/watcher-limit.mjs'
import { listAgents } from '../lib/agent-inventory.mjs'
import { freeLimitResult } from '../lib/watcher-core.mjs'
import { tendAccountStop } from '../lib/watcher-account.mjs'
import { supervisorFileBody } from '../bin/hoai-core.mjs'
import { FIXTURE_ORG, seatToken } from './helpers/claude-auth-status.ts'
import { limitScreen } from './helpers/limit-screens.ts'
import { memoryFs, type MemoryFs } from './helpers/memory-fs.ts'
import { tmuxKey } from './helpers/tmux-key.ts'
import { accountScreen, confirmScreen } from './helpers/account-screens.ts'

const MIN = 60_000
const HOUR = 60 * MIN
const HOME = '/home/kc'
const LIMIT_AT = Date.parse('2026-12-21T06:31:00.000Z')
const RESETS_AT = Date.parse('2026-12-27T10:10:00.000Z')
const SWAP_AT = LIMIT_AT + 30 * MIN
const iso = (ms: number) => new Date(ms).toISOString()

const dir = (id: string) => `${HOME}/.bgos-agent/${id}`
const cwdOf = (id: string) => `${HOME}/hoai-agents/a${id}`
const sidOf = (id: string) => `8c1f0000-0000-4000-8000-000000000${id}`
const transcriptOf = (id: string) => `${HOME}/.claude/projects/${cwdOf(id).replace(/[^a-zA-Z0-9]/g, '-')}/${sidOf(id)}.jsonl`
const socketOf = (id: string) => agentServiceNamesFor(id, HOME, 'linux')!.current.tmuxSocket
const WATCH = `${HOME}/.bgos-agent/watcher/${LIMIT_WATCH_FILE_NAME}`

const limitRecord = (atMs: number, resetsAtMs = RESETS_AT) =>
  JSON.stringify({
    type: 'assistant',
    isApiErrorMessage: true,
    error: 'rate_limit',
    apiErrorStatus: 429,
    apiErrorParams: { rate_limit_info: { status: 'rejected', resetsAt: resetsAtMs / 1000, rateLimitType: 'seven_day', isUsingOverage: false }, limit_kind: 'weekly' },
    timestamp: iso(atMs),
    message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: "You've hit your weekly limit · resets Dec 27 at 10:10am (UTC)" }] },
  })
const turn = (atMs: number) =>
  JSON.stringify({ type: 'assistant', timestamp: iso(atMs), message: { role: 'assistant', model: 'claude-opus-5-6', content: [{ type: 'text', text: 'Back.' }] } })

function write(fs: MemoryFs, id: string, atMs: number, ...lines: string[]) {
  fs.writeFile(transcriptOf(id), `${fs.readFile(transcriptOf(id)) ?? ''}${lines.join('\n')}\n`)
  fs.touch(transcriptOf(id), atMs)
}

type Screen = string | { code: number }
type World = ReturnType<typeof world>

/**
 * A computer with these agents, each stopped on its weekly limit at LIMIT_AT on account A, and account B signed
 * in since SWAP_AT. `screen` is what an agent's pane shows; `restart` is what the restart seam does.
 */
function world(
  ids: string[],
  o: {
    screen?: (id: string, entered: number) => Screen
    restart?: (id: string, nowMs: number, fs: MemoryFs) => { ok: boolean; back: boolean; how?: string; message?: string; refused?: { resetsAtMs: number | null }; held?: unknown }
    seen?: boolean
    over?: Record<string, unknown>
  } = {},
) {
  const files: Record<string, string> = {}
  for (const id of ids) {
    files[`${HOME}/.bgos-agent/credentials-${id}.json`] = JSON.stringify({ pairingToken: `x-${id}`, backendUrl: 'x' })
    files[`${dir(id)}/launch.json`] = JSON.stringify(buildLaunchRecipe({ assistantId: id, cwd: cwdOf(id), argv: ['--x'], installMethod: 'marketplace', pluginRoot: `${HOME}/plugin`, node: 'node', startedAt: 'x', pid: 4242 }))
    files[`${dir(id)}/supervisor.json`] = supervisorFileBody(4242, iso(LIMIT_AT - 6 * HOUR))
    files[`${dir(id)}/session-id`] = `${sidOf(id)}\n`
    files[`${cwdOf(id)}/.bgos-agent-id`] = `${id}\n`
  }
  // What the first look at the limit recorded: account A was signed in at it.
  if (o.seen !== false) files[WATCH] = JSON.stringify({ schemaVersion: 1, agents: Object.fromEntries(ids.map((id) => [id, { limitAccount: { limitAt: iso(LIMIT_AT), token: seatToken('A') } }])) })
  const fs = memoryFs(files, ids.map(cwdOf))
  for (const id of ids) write(fs, id, LIMIT_AT, turn(LIMIT_AT - 5 * MIN), limitRecord(LIMIT_AT))

  let nowMs = SWAP_AT + MIN
  const onSleep: Array<(nowMs: number) => void> = []
  const entered: Record<string, number> = {}
  const restarts: Array<{ id: string; atMs: number; record: any }> = []
  const logs: string[] = []
  const agentOf = (socket: string) => ids.find((id) => socketOf(id) === socket)
  const ctx: any = {
    home: HOME,
    env: { USER: 'kc' },
    platform: 'linux',
    fs,
    exec: async (file: string, args: string[]) => {
      const id = agentOf(args[1]!)
      const none = { code: 1, stdout: '', stderr: 'no server running', error: null, timedOut: false }
      if (!/tmux$/.test(file) || !id) return none
      const shown = (o.screen ?? (() => limitScreen('week-picker-far')))(id, entered[id] ?? 0)
      if (args[2] !== 'capture-pane') {
        const key = tmuxKey(args, typeof shown === 'string' ? shown : '')
        assert.ok(key, `tmux ${args[2]}: one key by its name, on the approved row alone`)
        if (key.pressed) entered[id] = (entered[id] ?? 0) + 1
        return { ...none, code: 0, stdout: key.stdout }
      }
      // as tmux does: every row of the window, the empty ones at its foot too
      return typeof shown === 'string' ? { code: 0, stdout: `${shown}${'\n'.repeat(Math.max(1, 51 - shown.split('\n').length))}`, stderr: '', error: null, timedOut: false } : { ...none, code: shown.code }
    },
    execSync: () => ({ code: 1, stdout: '' }),
    now: () => nowMs,
    sleep: async (ms: number) => {
      nowMs += ms
      for (const hook of onSleep) hook(nowMs)
    },
    log: (line: string) => logs.push(line),
    pidAlive: (pid: number) => pid === 4242,
    uid: 501,
    assistantIds: ids,
    tmuxPath: '/usr/bin/tmux',
    readAccount: Object.assign(() => ({ ok: true, token: seatToken(nowMs >= SWAP_AT ? 'B' : 'A'), readAt: nowMs }), {
      before: (_input: unknown, atMs: number) => ({ readAt: atMs - MIN, account: seatToken('A') }),
    }),
    restart: async (row: any) => {
      const id = String(row.assistantId)
      restarts.push({ id, atMs: nowMs, record: JSON.parse(fs.readFile(WATCH)!).agents[id] })
      const out = (o.restart ?? ((who, at, disk) => (write(disk, who, at + 1000, turn(at + 1000)), { ok: true, back: true })))(id, nowMs, fs)
      return { how: 'marker', message: 'ok', restartedAtMs: nowMs, ...out }
    },
    ...o.over,
  }
  return {
    fs, ctx, restarts, entered, logs, onSleep,
    now: () => nowMs,
    set: (ms: number) => void (nowMs = ms),
    pass: async () => Object.fromEntries((await runLimitPass(ctx)).agents.map((a: any) => [a.id, a])) as Record<string, any>,
    watch: (id: string) => JSON.parse(fs.readFile(WATCH) ?? '{"agents":{}}').agents[id] ?? null,
    notice: (id: string) => {
      const raw = fs.readFile(`${dir(id)}/${LIMIT_NOTICE_FILE_NAME}`)
      return raw == null ? null : parseLimitNotice(raw)
    },
  }
}
const said = (w: World, id: string) => limitNoticeText(w.notice(id)!)

/** The real picker with its pointer somewhere an Enter must never land. */
const pointerMoved = () => limitScreen('week-picker-far').replace('❯ 1. Stop', '  1. Stop').replace('  3. Upgrade', '❯ 3. Upgrade')
/** The real picker, with words between the limit line and its title. */
const wordsBetween = () => {
  const rows = limitScreen('week-picker-far').split('\n')
  rows[20] = '● Something else was written here.'
  return rows.join('\n')
}
/** Another menu under the same title (the spend limit's), with no "Stop and wait". */
const otherMenu = () => limitScreen('week-picker-far').replace('Stop and wait for limit to reset', 'Wait for limit to reset')

// -- a limit screen that is up and cannot be pressed ---------------------------------------------------

test('the login changed and the limit screen is up but not clear enough to press: the agent is restarted on the new login at once, once, and the owner is told that', async () => {
  for (const [name, screen] of [['pointer moved', pointerMoved], ['words between', wordsBetween], ['another menu', otherMenu]] as const) {
    const w = world(['912'], { screen })
    const out = await w.pass()
    assert.equal(out['912'].outcome, 'restarted', name)
    assert.equal(w.entered['912'], undefined, `${name}: no key`)
    assert.deepEqual(w.restarts.map((r) => r.id), ['912'], name)
    assert.equal(w.restarts[0]!.record.limitRestart.limitAt, iso(LIMIT_AT), `${name}: on disk before the act`)
    assert.equal(w.notice('912')?.outcome, 'restarted', name)
    assert.match(said(w, '912'), /restarted it on the new login at 2026-12-21 07:02 UTC, and it is back/)
    assert.doesNotMatch(said(w, '912'), /pressed nothing|Tap Restart/)
    w.set(w.now() + 5 * MIN)
    assert.equal((await w.pass())['912'].outcome, 'none')
    assert.equal(w.restarts.length, 1, `${name}: once`)
  }
})

test('the weekly picker at the foot of the pane, the screen of the report: one Enter frees it, no restart is needed', async () => {
  const w = world(['912'], { screen: (_id, entered) => limitScreen(entered ? 'week-resumed' : 'week-picker-far') })
  w.onSleep.push((nowMs) => {
    if (w.entered['912'] === 1 && !w.fs.readFile(transcriptOf('912'))!.includes(iso(nowMs))) write(w.fs, '912', nowMs, turn(nowMs))
  })
  assert.equal((await w.pass())['912'].outcome, 'freed')
  assert.deepEqual([w.entered['912'], w.restarts.length], [1, 0])
})

test('the Enter does not close the limit screen: the agent is restarted in the same look', async () => {
  const w = world(['912'], { screen: () => limitScreen('week-picker-near') })
  assert.equal((await w.pass())['912'].outcome, 'restarted')
  assert.deepEqual([w.entered['912'], w.restarts.length], [1, 1])
})

test('several agents at the weekly limit at once: each one is restarted in the same pass, and one that fails holds up nobody', async () => {
  const w = world(['912', '913', '914'], {
    screen: pointerMoved,
    restart: (id, at, fs) => {
      if (id === '913') throw new Error('kickstart refused')
      write(fs, id, at + 1000, turn(at + 1000))
      return { ok: true, back: true }
    },
  })
  const out = await w.pass()
  assert.deepEqual(w.restarts.map((r) => r.id), ['912', '913', '914'])
  assert.deepEqual([out['912'].outcome, out['914'].outcome], ['restarted', 'restarted'])
  assert.notEqual(out['913'].outcome, 'restarted')
  assert.match(said(w, '913'), /Tap Restart now/, 'a restart that could not be made leaves the owner the button')
  w.set(w.now() + 75_000)
  await w.pass()
  assert.equal(w.restarts.length, 3, 'and is not tried again on the next sweep')
})

// -- no picker, or no way to see one: a few quiet minutes first --------------------------------------------

test('no picker, a screen that cannot be read, or no tmux: the session gets a few quiet minutes to come back by itself, then it is restarted', async () => {
  const cases: Array<[string, Parameters<typeof world>[1]]> = [
    ['the automatic continue', { screen: () => limitScreen('five-auto') }],
    ['an idle prompt', { screen: () => limitScreen('week-resumed') }],
    ['a pane that cannot be read', { screen: () => ({ code: 1 }) }],
    ['a pane with no limit line left', { screen: () => '❯' }],
    ['no tmux', { over: { tmuxPath: null } }],
  ]
  for (const [name, o] of cases) {
    const w = world(['912'], o)
    const first = (await w.pass())['912']
    assert.notEqual(first.outcome, 'restarted', name)
    assert.equal(w.restarts.length, 0, `${name}: not on the first look`)
    assert.equal(w.notice('912'), null, `${name}: the owner is not asked to do anything while the watcher still will`)
    w.set(w.now() + 75_000)
    await w.pass()
    assert.equal(w.restarts.length, 0, `${name}: not yet`)
    w.set(w.now() + 2 * MIN)
    assert.equal((await w.pass())['912'].outcome, 'restarted', name)
    assert.equal(w.restarts.length, 1, name)
    assert.equal(w.notice('912')?.outcome, 'restarted', name)
  }
})

test('a session that is working is never restarted: a real turn since the limit, or a transcript written moments ago', async () => {
  const w = world(['912'], { screen: () => limitScreen('week-resumed') })
  await w.pass()
  w.set(w.now() + 4 * MIN)
  // The wake's own turn began: its prompt is on disk, no answer yet.
  write(w.fs, '912', w.now() - 30_000, JSON.stringify({ type: 'user', timestamp: iso(w.now() - 30_000), message: { role: 'user', content: 'x' } }))
  assert.notEqual((await w.pass())['912'].outcome, 'restarted')
  write(w.fs, '912', w.now(), turn(w.now()))
  w.set(w.now() + 10 * MIN)
  assert.equal((await w.pass())['912'].outcome, 'none')
  assert.equal(w.restarts.length, 0)
})

/** What the agent's daemon publishes about its session, fresh now (lib/agent-state.ts). */
function daemonSays(w: World, id: string, over: Record<string, unknown> = {}) {
  w.fs.writeFile(
    `${HOME}/.bgos-plugin-state/${id}/agent-state.json`,
    JSON.stringify({
      schemaVersion: 1, assistantId: id, pid: 4242, claudePid: null, runningVersion: '0.92.76', pendingRestartVersion: null,
      turnInFlight: false, pendingMessages: 0, pendingPermissions: 0, activeOperations: 0, lastActivityAt: null, sessionId: sidOf(id),
      updatedAt: iso(w.now()), turnSignal: 'hooks', ...over,
    }),
  )
}
const prompt = (atMs: number) => JSON.stringify({ type: 'user', timestamp: iso(atMs), message: { role: 'user', content: 'x' } })
const rowOf = (w: World, id: string) => listAgents({ home: HOME, env: {}, platform: 'linux', fs: w.fs, pidAlive: w.ctx.pidAlive, execSync: w.ctx.execSync, now: w.now(), uid: 501 }).find((a: any) => a.assistantId === id)!

test('a turn that writes nothing for minutes is a session at work: while its daemon says a turn runs the sweep does not restart it', async () => {
  const w = world(['912'], { screen: () => limitScreen('week-resumed') })
  await w.pass()
  w.set(w.now() + 4 * MIN)
  const promptAt = w.now()
  write(w.fs, '912', promptAt, prompt(promptAt))
  for (const thinking of [2 * MIN + 10_000, 6 * MIN, 25 * MIN]) {
    w.set(promptAt + thinking)
    daemonSays(w, '912', { turnInFlight: true, lastActivityAt: iso(promptAt) })
    assert.equal((await w.pass())['912'].outcome, 'restart_due', `${thinking} ms`)
  }
  assert.equal(w.restarts.length, 0)
  // The turn ended with no answer: the session is idle, and still on its limit.
  daemonSays(w, '912', { turnInFlight: false, lastActivityAt: iso(promptAt) })
  assert.equal((await w.pass())['912'].outcome, 'restarted')
})

test('a check up does not restart an agent whose turn is running either', async () => {
  const w = world(['912'], { screen: () => limitScreen('week-resumed') })
  const promptAt = w.now()
  write(w.fs, '912', promptAt, prompt(promptAt))
  w.set(promptAt + 2 * MIN + 10_000)
  daemonSays(w, '912', { turnInFlight: true, lastActivityAt: iso(promptAt) })
  assert.equal((await freeLimitFor(rowOf(w, '912'), w.ctx, { asked: true })).outcome, 'restart_due')
  assert.equal(w.restarts.length, 0)
  daemonSays(w, '912', { turnInFlight: false })
  assert.equal((await freeLimitFor(rowOf(w, '912'), w.ctx, { asked: true })).outcome, 'restarted')
})

test('a daemon that cannot say whether a turn runs vouches for nothing: a silent prompt then gets the five minutes the daemon itself gives one', async () => {
  for (const [name, state] of [['no state', null], ['no turn signal', { turnSignal: 'none' }], ['a state not written for minutes', { updatedAt: iso(LIMIT_AT) }]] as const) {
    const w = world(['912'], { screen: () => limitScreen('week-resumed') })
    await w.pass()
    w.set(w.now() + 4 * MIN)
    const promptAt = w.now()
    write(w.fs, '912', promptAt, prompt(promptAt))
    w.set(promptAt + 2 * MIN + 10_000)
    if (state) daemonSays(w, '912', state)
    assert.equal((await w.pass())['912'].outcome, 'restart_due', name)
    w.set(promptAt + 5 * MIN)
    if (state) daemonSays(w, '912', state)
    assert.equal((await w.pass())['912'].outcome, 'restarted', name)
  }
})

test('a turn flag nothing has backed for two hours does not keep a stopped agent down for good', async () => {
  const w = world(['912'], { screen: () => limitScreen('week-resumed') })
  const look = async (atMs: number, lastActivityAt: number) => {
    w.set(atMs)
    daemonSays(w, '912', { turnInFlight: true, lastActivityAt: iso(lastActivityAt) })
    return (await w.pass())['912'].outcome
  }
  await look(w.now(), LIMIT_AT)
  assert.equal(await look(LIMIT_AT + 2 * HOUR - MIN, LIMIT_AT), 'restart_due')
  // A helper agent of it still works: its tools move the daemon's activity time, not the session's transcript.
  assert.equal(await look(LIMIT_AT + 3 * HOUR, LIMIT_AT + 2.5 * HOUR), 'restart_due')
  assert.equal(await look(LIMIT_AT + 4.5 * HOUR, LIMIT_AT + 2.5 * HOUR), 'restarted')
})

test('the screen cannot be read after the Enter: the queued messages may be running, so the agent is restarted only once it is quiet', async () => {
  const w = world(['912'], { screen: (_id, entered) => (entered ? { code: 1 } : limitScreen('week-picker-near')) })
  let working = true
  w.onSleep.push((nowMs) => {
    if (!w.entered['912'] || !working) return
    write(w.fs, '912', nowMs, prompt(nowMs))
    daemonSays(w, '912', { turnInFlight: true, lastActivityAt: iso(nowMs) })
  })
  const out = (await w.pass())['912']
  assert.equal(out.outcome, 'restart_due')
  assert.equal(typeof out.pressedAtMs, 'number', 'the report still says an Enter went out')
  assert.deepEqual([w.entered['912'], w.restarts.length], [1, 0])
  assert.equal(w.notice('912'), null, 'the owner is not asked to do anything while the watcher still will')
  working = false
  w.set(w.now() + 75_000)
  daemonSays(w, '912')
  assert.equal((await w.pass())['912'].outcome, 'restart_due', 'written a moment ago')
  w.set(w.now() + 2 * MIN)
  daemonSays(w, '912')
  assert.equal((await w.pass())['912'].outcome, 'restarted')
  assert.deepEqual([w.entered['912'], w.restarts.length], [1, 1], 'one Enter, one restart')
})

test('a refusal seen after the Enter\'s own look: a turn that began since is not ended by the restart, which waits for it', async () => {
  const w = world(['912'], { screen: (_id, entered) => limitScreen(entered ? 'week-resumed' : 'week-picker-far') })
  assert.equal((await w.pass())['912'].outcome, 'closed')
  const refusedAt = w.now() + MIN
  write(w.fs, '912', refusedAt, limitRecord(refusedAt))
  write(w.fs, '912', refusedAt + MIN, prompt(refusedAt + MIN))
  w.set(refusedAt + 4 * MIN)
  daemonSays(w, '912', { turnInFlight: true, lastActivityAt: iso(refusedAt + MIN) })
  assert.equal((await w.pass())['912'].outcome, 'restart_due')
  assert.equal(w.restarts.length, 0)
  daemonSays(w, '912')
  assert.equal((await w.pass())['912'].outcome, 'restarted')
})

test('an agent somebody restarted a moment ago is starting: it gets the same few minutes again, never a second restart on top', async () => {
  for (const stamp of ['lastRestartAt', 'lastUpdateRestartAt']) {
    const w = world(['912'], { screen: () => limitScreen('week-resumed') })
    await w.pass()
    w.set(w.now() + 10 * MIN)
    // The owner's Restart (or an update's) went out a minute ago: watcher/keepalive-state.json has its time.
    w.fs.writeFile(`${HOME}/.bgos-agent/watcher/keepalive-state.json`, JSON.stringify({ schemaVersion: 1, enabled: true, agents: { 912: { state: 'restarted', reason: 'owner_restart', [stamp]: iso(w.now() - MIN) } } }))
    const due = (await w.pass())['912']
    assert.equal(due.outcome, 'restart_due', stamp)
    // A check up says what is so: it was restarted a moment ago, not that it was at work.
    assert.match(freeLimitResult(due).detail, /^The login changed, but it was restarted a moment ago and may still be starting \(.+\); nothing was restarted on top of that\.$/, stamp)
    w.set(w.now() + 3 * MIN)
    assert.equal((await w.pass())['912'].outcome, 'restarted', stamp)
    assert.equal(w.restarts.length, 1, stamp)
  }
})

test('an Enter that could not be sent does not hold the restart for its hour', async () => {
  let looks = 0
  // The screen changes between the look and the key, so no key goes out; then it stays unreadable.
  const w = world(['912'], { screen: () => (looks++ === 0 ? limitScreen('week-picker-far') : '') })
  assert.equal((await w.pass())['912'].outcome, 'not_pressed')
  w.set(w.now() + 4 * MIN)
  assert.equal((await w.pass())['912'].outcome, 'restarted')
})

test('an Enter that closed the screen with nothing waiting leaves the agent at its prompt: it is not restarted later', async () => {
  const w = world(['912'], { screen: (_id, entered) => limitScreen(entered ? 'week-resumed' : 'week-picker-far') })
  assert.equal((await w.pass())['912'].outcome, 'closed')
  for (const later of [5 * MIN, 30 * MIN, 2 * HOUR]) {
    w.set(SWAP_AT + later)
    await w.pass()
  }
  assert.equal(w.restarts.length, 0)
})

// -- refused again after the Enter ------------------------------------------------------------------------------

test('refused again with the very same reset: the running session still speaks for the old login, so it is restarted once', async () => {
  const w = world(['912'], { screen: () => limitScreen('week-picker-near'), restart: (id, at, fs) => (write(fs, id, at + 1000, limitRecord(at + 1000)), { ok: true, back: false, refused: { resetsAtMs: RESETS_AT } }) })
  let refused = false
  w.onSleep.push((nowMs) => {
    if (w.entered['912'] === 1 && !refused) {
      refused = true
      write(w.fs, '912', nowMs, limitRecord(nowMs))
    }
  })
  assert.equal((await w.pass())['912'].outcome, 'still_limited')
  assert.equal(w.restarts.length, 1)
  assert.match(said(w, '912'), /restarted it on the new login .* but Claude still refuses .* waits for the limit to reset at 2026-12-27 10:10 UTC/)
  for (const later of [5 * MIN, 45 * MIN, 5 * HOUR]) {
    w.set(SWAP_AT + later)
    await w.pass()
  }
  assert.equal(w.restarts.length, 1, 'the new login is at its limit too: only the reset counts now')
})

test('refused again with another reset: the new login has a limit of its own, so nothing is restarted', async () => {
  const w = world(['912'], { screen: () => limitScreen('week-picker-near') })
  let refused = false
  w.onSleep.push((nowMs) => {
    if (w.entered['912'] === 1 && !refused) {
      refused = true
      write(w.fs, '912', nowMs, limitRecord(nowMs, RESETS_AT + 26 * HOUR))
    }
  })
  assert.equal((await w.pass())['912'].outcome, 'still_limited')
  assert.equal(w.restarts.length, 0)
})

// -- the proof -------------------------------------------------------------------------------------------------

/** `seat`: the login a status read names too (seatToken). */
const account = (n: number, seat?: string) =>
  JSON.stringify({ oauthAccount: { accountUuid: `${n}1111111-1111-4111-8111-111111111111`, emailAddress: seat ? `${seat.toLowerCase()}@seats.example.test` : `p${n}@example.test`, organizationUuid: seat ? FIXTURE_ORG : 'o' } })
/** What the agent's own daemon keeps for a stop (lib/limit-wake.ts): the login the stop began on. */
function daemonSaw(w: World, id: string, n: number, atMs: number, seat?: string) {
  const path = `${dir(id)}/limit-wake/limit-wake.json`
  w.fs.writeFile(path, JSON.stringify({ login: loginTokenOf(account(n, seat)), woke: null }))
  w.fs.touch(path, atMs)
}

test('the watcher never read the login at the limit: the agent daemon\'s own record of it proves the change', async () => {
  const w = world(['912'], { seen: false, screen: pointerMoved })
  w.ctx.readAccount = () => ({ ok: false, why: 'failed' })
  w.fs.writeFile(`${HOME}/.claude.json`, account(2))
  assert.equal((await w.pass())['912'].outcome, 'limited', 'no record of the daemon: nothing is known')
  daemonSaw(w, '912', 1, LIMIT_AT + 20_000)
  assert.equal((await w.pass())['912'].outcome, 'restarted')
})

test('the daemon\'s record is no proof on the same login, for another stop, or when the account file cannot be read', async () => {
  const cases: Array<[string, (w: World) => void]> = [
    ['the same login', (w) => (w.fs.writeFile(`${HOME}/.claude.json`, account(1)), daemonSaw(w, '912', 1, LIMIT_AT + 20_000))],
    ['written before this limit', (w) => (w.fs.writeFile(`${HOME}/.claude.json`, account(2)), daemonSaw(w, '912', 1, LIMIT_AT - HOUR))],
    ['no account file', (w) => daemonSaw(w, '912', 1, LIMIT_AT + 20_000)],
    ['a torn account file', (w) => (w.fs.writeFile(`${HOME}/.claude.json`, '{"oauthAcc'), daemonSaw(w, '912', 1, LIMIT_AT + 20_000))],
  ]
  for (const [name, setUp] of cases) {
    const w = world(['912'], { seen: false, screen: pointerMoved })
    w.ctx.readAccount = () => ({ ok: false, why: 'failed' })
    setUp(w)
    assert.equal((await w.pass())['912'].outcome, 'limited', name)
    assert.equal(w.restarts.length, 0, name)
  }
})

// -- the new login is at its limit too -----------------------------------------------------------------------

const RESETS_B = RESETS_AT + 26 * HOUR

/**
 * Ninety minutes (past the last retry's half hour, many looks past the grace) of one agent whose new login (B) is at its limit as well: `session` is what a restarted session
 * writes. The daemon's side is the real rule (nextLimitWake) on the real record, looked at every 25 s, and the
 * restart owes the wake as the real one does (oweWakeAfterRelaunch). `known`: the Helper's reads say B was the
 * login at B's limit; without it they differ around it, so it only has the daemon's record to go by.
 */
async function aWhileOnB(o: Parameters<typeof world>[1], known: boolean, session: (atMs: number) => string[]) {
  const file = `${dir('912')}/limit-wake/limit-wake.json`
  let limitAtMs = LIMIT_AT
  const w = world(['912'], {
    ...o,
    restart: (id, at, fs) => {
      oweWakeAfterRelaunch({ stateDir: dir(id) }, fs)
      fs.touch(file, at)
      limitAtMs = at + 5_000
      write(fs, id, limitAtMs, ...session(limitAtMs))
      return { ok: true, back: false, refused: { resetsAtMs: RESETS_B } }
    },
  })
  if (known) w.ctx.readAccount.before = (_input: unknown, atMs: number) => ({ readAt: atMs - 30_000, account: seatToken(atMs - 30_000 >= SWAP_AT ? 'B' : 'A') })
  w.fs.writeFile(`${HOME}/.claude.json`, account(2))
  daemonSaw(w, '912', 1, LIMIT_AT + 20_000)
  const start = w.now()
  for (let at = 0; at <= 90 * MIN; at += 25_000) {
    // A pass that waited on its Enter moved the clock already.
    w.set(Math.max(w.now(), start + at))
    if (w.now() > limitAtMs) {
      const record = parseLimitWakeRecord(w.fs.readFile(file))
      const next = nextLimitWake({ record, held: { atMs: limitAtMs }, loginNow: loginTokenOf(account(2)), loginBefore: null, promptAtMs: null })
      if (JSON.stringify(next.record) !== JSON.stringify(record)) {
        w.fs.writeFile(file, JSON.stringify(next.record))
        w.fs.touch(file, w.now())
      }
    }
    if (at % 75_000 === 0) await w.pass()
  }
  return w
}

const LIMITED_SCREENS: Array<[string, Parameters<typeof world>[1]]> = [
  ['choices up, not safe to press', { screen: pointerMoved }],
  ['no tmux', { over: { tmuxPath: null } }],
  ['the automatic continue', { screen: () => limitScreen('five-auto') }],
]

test('the new login is at its limit too: the agent is restarted once, never again on that proof, however often it is refused', async () => {
  for (const [name, o] of LIMITED_SCREENS) {
    for (const known of [true, false]) {
      const w = await aWhileOnB(o, known, (atMs) => [limitRecord(atMs, RESETS_B)])
      assert.equal(w.restarts.length, 1, `${name}, login at the limit ${known ? 'known' : 'not known'}`)
      assert.equal((await w.pass())['912'].outcome, 'limited', name)
    }
  }
})

test('the restarted session answers once and is then refused: the Helper read the same login at that limit and now, so the daemon\'s older record is no proof against it', async () => {
  for (const [name, o] of LIMITED_SCREENS) {
    const w = await aWhileOnB(o, true, (atMs) => [turn(atMs - 1000), limitRecord(atMs, RESETS_B)])
    assert.equal(w.restarts.length, 1, name)
  }
})

test('a restart after an Enter, refused much later with the very same reset: that was the new session, so it is not restarted for it again', async () => {
  const w = world(['912'], { screen: () => limitScreen('week-picker-near'), restart: () => ({ ok: true, back: false, message: 'agent_deaf_after_restart' }) })
  assert.equal((await w.pass())['912'].outcome, 'restart_failed')
  const refusedAt = w.now() + 10 * MIN
  write(w.fs, '912', refusedAt, limitRecord(refusedAt))
  // The Helper was down meanwhile: its next look is past the half hour of a second try.
  w.set(refusedAt + 40 * MIN)
  assert.equal((await w.pass())['912'].outcome, 'limited')
  assert.deepEqual([w.entered['912'], w.restarts.length], [1, 1])
})

test('once it really worked on the new login, a later limit and another login are a new case: it is restarted for that one', async () => {
  const w = world(['912'], { screen: pointerMoved })
  let login = 'B'
  w.ctx.readAccount = Object.assign(() => ({ ok: true, token: seatToken(login), readAt: w.now() }), { before: (_input: unknown, atMs: number) => ({ readAt: atMs - MIN, account: seatToken('B') }) })
  assert.equal((await w.pass())['912'].outcome, 'restarted')
  const limitB = w.now() + 3 * HOUR
  write(w.fs, '912', limitB, limitRecord(limitB, RESETS_B))
  w.set(limitB + MIN)
  assert.equal((await w.pass())['912'].outcome, 'limited')
  login = 'C'
  w.set(w.now() + 10 * MIN)
  assert.equal((await w.pass())['912'].outcome, 'restarted')
  assert.equal(w.restarts.length, 2)
})

/** The Helper's reads from here on: `login()` is signed in now, and B was before and at every limit. */
function readsLogin(w: World, login: () => string) {
  w.ctx.readAccount = Object.assign(() => ({ ok: true, token: seatToken(login()), readAt: w.now() }), { before: (_input: unknown, atMs: number) => ({ readAt: atMs - MIN, account: seatToken('B') }) })
}

test('days after a restart the new login reaches its own limit and the owner signs in to a third one: that is a new case, also when no real turn is left in the transcript tail', async () => {
  const tails: Array<[string, (w: World) => void]> = [
    ['a new session, refused at its first request', (w) => void w.fs.writeFile(transcriptOf('912'), '')],
    ['much written after the last real turn', (w) => write(w.fs, '912', w.now(), JSON.stringify({ type: 'user', timestamp: iso(w.now()), message: { role: 'user', content: 'x'.repeat(300 * 1024) } }))],
  ]
  for (const [screenName, screen] of [['choices up', pointerMoved], ['no choices', () => limitScreen('week-resumed')]] as const) {
    for (const [tailName, setUp] of tails) {
      const name = `${screenName}, ${tailName}`
      const w = world(['912'], { screen })
      let login = 'B'
      await w.pass()
      w.set(w.now() + 4 * MIN)
      await w.pass()
      assert.equal(w.restarts.length, 1, name)
      readsLogin(w, () => login)
      w.set(w.now() + 3 * 24 * HOUR)
      setUp(w)
      const limitB = w.now() + MIN
      write(w.fs, '912', limitB, limitRecord(limitB, RESETS_B))
      w.set(limitB + MIN)
      assert.equal((await w.pass())['912'].outcome, 'limited', name)
      login = 'C'
      w.set(limitB + 10 * MIN)
      await w.pass()
      w.set(w.now() + 4 * MIN)
      await w.pass()
      assert.equal(w.restarts.length, 2, name)
    }
  }
})

test('the new login stays at its limit for a day, with a message refused every hour: still one restart, also after the window of its first refusal', async () => {
  const file = `${dir('912')}/limit-wake/limit-wake.json`
  for (const [name, o] of LIMITED_SCREENS) {
    for (const known of [true, false]) {
      const w = await aWhileOnB(o, known, (atMs) => [limitRecord(atMs, RESETS_B)])
      for (let hour = 0; hour < 24; hour++) {
        const refusedAt = w.now() + HOUR - 5 * MIN
        write(w.fs, '912', refusedAt, limitRecord(refusedAt, RESETS_B))
        const record = parseLimitWakeRecord(w.fs.readFile(file))
        const next = nextLimitWake({ record, held: { atMs: refusedAt }, loginNow: loginTokenOf(account(2)), loginBefore: null, promptAtMs: null })
        assert.deepEqual(next.record, record, 'the daemon has nothing new to write')
        for (const later of [MIN, 5 * MIN]) {
          w.set(refusedAt + later)
          await w.pass()
        }
      }
      assert.equal(w.restarts.length, 1, `${name}, login at the limit ${known ? 'known' : 'not known'}`)
    }
  }
})

test('the Helper cannot tell the login at the limit, and every restarted session answers once and is then refused: three restarts on the daemon\'s word, then no more until the first is five hours old', async () => {
  for (const [name, o] of LIMITED_SCREENS) {
    const w = await aWhileOnB(o, false, (atMs) => [turn(atMs - 1000), limitRecord(atMs, RESETS_B)])
    assert.equal(w.restarts.length, 3, name)
    assert.equal((await w.pass())['912'].outcome, 'limited', name)
    const again = async (refusedAt: number) => {
      write(w.fs, '912', refusedAt, turn(refusedAt - 1000), limitRecord(refusedAt, RESETS_B))
      daemonSaw(w, '912', 1, refusedAt + 20_000)
      for (const later of [MIN, 5 * MIN]) {
        // A restart in the first look is a new session, and a new refusal.
        w.set(Math.max(w.now(), refusedAt + later))
        if (w.restarts.length === 3) await w.pass()
      }
    }
    await again(w.restarts[0]!.atMs + 5 * HOUR - 10 * MIN)
    assert.equal(w.restarts.length, 3, `${name}: not yet`)
    await again(w.restarts[0]!.atMs + 5 * HOUR + MIN)
    assert.equal(w.restarts.length, 4, `${name}: held back, never for good`)
  }
})

test('the cap is on the daemon\'s word only: another login the Helper itself read is never held back by the restarts before it', async () => {
  const w = await aWhileOnB({ screen: pointerMoved }, false, (atMs) => [turn(atMs - 1000), limitRecord(atMs, RESETS_B)])
  assert.equal(w.restarts.length, 3)
  let login = 'B'
  readsLogin(w, () => login)
  const limitB = w.now() + MIN
  write(w.fs, '912', limitB, turn(limitB - 1000), limitRecord(limitB, RESETS_B))
  w.set(limitB + MIN)
  assert.equal((await w.pass())['912'].outcome, 'limited')
  login = 'C'
  w.set(limitB + 10 * MIN)
  await w.pass()
  assert.equal(w.restarts.length, 4)
})

// -- a restart that failed: the old session is still there ----------------------------------------------------

/** The first restart fails and leaves the old session (login A) as it was; a later one works. */
function firstRestartFails(o: Parameters<typeof world>[1] = {}) {
  let tries = 0
  return world(['912'], {
    screen: pointerMoved,
    restart: (id, at, fs) => {
      if (tries++ === 0) return { ok: false, back: false, message: 'launchctl timed out' }
      write(fs, id, at + 1000, turn(at + 1000))
      return { ok: true, back: true }
    },
    ...o,
  })
}

test('a restart that failed does not spend the login proof: the old session, refused again with the same reset, is tried again half an hour later', async () => {
  const cases: Array<[string, (w: World, refusedAt: number) => void]> = [
    // The new login (B) is signed in when the old session is refused, so by the clock alone B is at its limit.
    ['the Helper read the login at that refusal', (w) => readsLogin(w, () => 'B')],
    ['the Helper reads no login, the daemon wrote its record after the refusal', (w, refusedAt) => {
      w.ctx.readAccount = () => ({ ok: false, why: 'failed' })
      w.fs.writeFile(`${HOME}/.claude.json`, account(2))
      daemonSaw(w, '912', 1, refusedAt + 20_000)
    }],
    ['the Helper reads no login, the daemon wrote its record at the stop', (w) => {
      w.ctx.readAccount = () => ({ ok: false, why: 'failed' })
      w.fs.writeFile(`${HOME}/.claude.json`, account(2))
      daemonSaw(w, '912', 1, LIMIT_AT + 20_000)
    }],
  ]
  for (const [name, setUp] of cases) {
    const w = firstRestartFails()
    const failedAt = w.now()
    assert.equal((await w.pass())['912'].outcome, 'cannot_press', name)
    const refusedAt = failedAt + 10 * MIN
    write(w.fs, '912', refusedAt, limitRecord(refusedAt))
    setUp(w, refusedAt)
    w.set(refusedAt + MIN)
    await w.pass()
    assert.equal(w.restarts.length, 1, `${name}: the same limit, so not at once`)
    w.set(failedAt + 30 * MIN)
    assert.equal((await w.pass())['912'].outcome, 'restarted', name)
    assert.equal(w.restarts.length, 2, name)
  }
})

test('after a restart that failed the owner goes back to the login that is at its limit: no proof, no restart', async () => {
  const w = firstRestartFails()
  const failedAt = w.now()
  await w.pass()
  const refusedAt = failedAt + 10 * MIN
  write(w.fs, '912', refusedAt, limitRecord(refusedAt))
  readsLogin(w, () => 'A')
  w.set(failedAt + 40 * MIN)
  assert.equal((await w.pass())['912'].outcome, 'limited')
  assert.equal(w.restarts.length, 1)
})

test('every restart fails and the old session is refused every ten minutes: three tries in all, half an hour apart', async () => {
  for (const known of [true, false]) {
    const w = world(['912'], { screen: pointerMoved, seen: known, restart: () => ({ ok: false, back: false, message: 'launchctl timed out' }) })
    if (known) readsLogin(w, () => 'B')
    else w.ctx.readAccount = () => ({ ok: false, why: 'failed' })
    w.fs.writeFile(`${HOME}/.claude.json`, account(2))
    daemonSaw(w, '912', 1, LIMIT_AT + 20_000)
    const start = w.now()
    await w.pass()
    for (let at = 10 * MIN; at <= 12 * HOUR; at += 10 * MIN) {
      write(w.fs, '912', start + at - MIN, limitRecord(start + at - MIN))
      w.set(start + at)
      await w.pass()
    }
    assert.deepEqual(w.restarts.map((r) => (r.atMs - start) / MIN), [0, 30, 60], known ? 'login known' : 'login not known')
  }
})

test('a restart that is called failed but did start a session: refused at the new login\'s own limit it is that login\'s limit, and the restarts stay capped', async () => {
  for (const known of [true, false]) {
    const w = world(['912'], {
      screen: pointerMoved,
      restart: (id, at, fs) => {
        write(fs, id, at + 5_000, limitRecord(at + 5_000, RESETS_B))
        daemonSaw(w, '912', 1, at + 20_000)
        return { ok: false, back: false, message: 'launchctl timed out' }
      },
    })
    if (known) w.ctx.readAccount.before = (_input: unknown, atMs: number) => ({ readAt: atMs - 1000, account: seatToken(atMs - 1000 >= SWAP_AT ? 'B' : 'A') })
    w.fs.writeFile(`${HOME}/.claude.json`, account(2))
    const start = w.now()
    for (let at = 0; at <= 4 * HOUR; at += 75_000) {
      w.set(start + at)
      await w.pass()
    }
    assert.equal(w.restarts.length, known ? 1 : 3, known ? 'login known' : 'login not known')
  }
})

/** Every restart fails, and the old session is refused again every hour for `hours`. Returns each notice the owner got. */
async function restartsFailWhileRefused(o: Parameters<typeof world>[1], known: boolean, hours: number) {
  const w = world(['912'], { ...o, seen: known, restart: () => ({ ok: false, back: false, message: 'launchctl timed out' }) })
  if (known) readsLogin(w, () => 'B')
  else w.ctx.readAccount = () => ({ ok: false, why: 'failed' })
  w.fs.writeFile(`${HOME}/.claude.json`, account(2))
  daemonSaw(w, '912', 1, LIMIT_AT + 20_000)
  const told: string[] = []
  // The daemon posts a notice and removes its file, so a file that is there after a look is one more message.
  const look = async () => {
    await w.pass()
    if (w.notice('912') === null) return
    told.push(said(w, '912'))
    w.fs.rm(`${dir('912')}/${LIMIT_NOTICE_FILE_NAME}`)
  }
  const start = w.now()
  for (let at = 0; at <= hours * HOUR; at += 10 * MIN) {
    // A pass that waited on its Enter moved the clock already.
    w.set(Math.max(w.now(), start + at))
    if (at > 0 && at % HOUR === 0) write(w.fs, '912', w.now() - MIN, limitRecord(w.now() - MIN))
    await look()
  }
  return { w, told, look }
}

test('every restart fails and the old session is refused every hour: the owner is asked to tap Restart once, for the stop it was, not at every refusal', async () => {
  const screens: Array<[string, Parameters<typeof world>[1]]> = [
    ['no tmux', { over: { tmuxPath: null } }],
    ['a pane that cannot be read', { screen: () => ({ code: 1 }) }],
    ['choices up, not safe to press', { screen: pointerMoved }],
  ]
  for (const [screen, o] of screens) {
    for (const known of [true, false]) {
      const name = `${screen}, ${known ? 'login known' : 'login not known'}`
      const { w, told } = await restartsFailWhileRefused(o, known, 12)
      assert.equal(w.restarts.length, 3, `${name}: the tries stay as they were`)
      assert.equal(told.length, 1, `${name}: told once`)
      assert.match(told[0]!, /stopped at 2026-12-21 06:31 UTC .*Tap Restart now/, name)
    }
  }
})

test('after restarts that failed the limit resets: that is news, so the owner is told once more', async () => {
  const { w, told, look } = await restartsFailWhileRefused({ over: { tmuxPath: null } }, true, 6)
  const before = told.length
  for (const later of [2, 12, 22]) {
    w.set(RESETS_AT + later * MIN)
    await look()
  }
  assert.equal(told.length, before + 1)
  assert.match(told.at(-1)!, /The limit reset at 2026-12-27 10:10 UTC, so usage is available again.*Tap Restart now/)
})

/**
 * A first stop on login A whose restarts fail (`tries` of them), then the owner restarts the agent by hand and it
 * works on login B, goes back to A before A's limit resets, is refused at that same reset, and signs in to B again.
 * `known`: the Helper reads the logins; without it only the daemon's record says which login a stop began on.
 * `restart` is what the restarts of the SECOND stop do. Returns each notice the owner got, and the second stop's time.
 */
async function secondStopAtTheSameReset(o: Parameters<typeof world>[1], tries: number, known: boolean, restart?: NonNullable<Parameters<typeof world>[1]>['restart']) {
  let second = false
  const w = world(['912'], { ...o, seen: known, restart: (id, at, fs) => (second && restart ? restart(id, at, fs) : { ok: false, back: false, message: 'launchctl timed out' }) })
  let login = 'B'
  const signIn = (to: 'A' | 'B') => {
    login = to
    w.fs.writeFile(`${HOME}/.claude.json`, account(to === 'A' ? 1 : 2, to))
  }
  signIn('B')
  // The login read a minute before a limit is the one that is signed in at it.
  if (known) w.ctx.readAccount = Object.assign(() => ({ ok: true, token: seatToken(login), readAt: w.now() }), { before: (_input: unknown, atMs: number) => ({ readAt: atMs - MIN, account: seatToken(login) }) })
  else w.ctx.readAccount = () => ({ ok: false, why: 'failed' })
  daemonSaw(w, '912', 1, LIMIT_AT + 20_000, 'A')
  const told: string[] = []
  const look = async (atMs: number) => {
    w.set(Math.max(w.now(), atMs))
    const out = (await w.pass())['912']
    if (w.notice('912') !== null) {
      told.push(said(w, '912'))
      w.fs.rm(`${dir('912')}/${LIMIT_NOTICE_FILE_NAME}`)
    }
    return out
  }
  const start = w.now()
  // With no screen to press the session first gets its grace, so the first try is made at the second look.
  for (let at = 0; w.restarts.length < tries && at < 3 * HOUR; at += 5 * MIN) await look(start + at)
  assert.equal(w.restarts.length, tries, 'the tries of the first stop')
  second = true
  write(w.fs, '912', w.now() + 2 * MIN, turn(w.now() + 2 * MIN))
  assert.equal((await look(w.now() + 3 * MIN)).outcome, 'none', 'it works')
  signIn('A')
  const stopAt = w.now() + 2 * MIN
  write(w.fs, '912', stopAt, limitRecord(stopAt))
  daemonSaw(w, '912', 1, stopAt + 20_000, 'A')
  assert.equal((await look(stopAt + MIN)).outcome, 'limited', 'login A is at its limit')
  signIn('B')
  return { w, told, look, stopAt }
}

const NO_CHOICES: Array<[string, Parameters<typeof world>[1]]> = [
  ['no tmux', { over: { tmuxPath: null } }],
  ['a pane that cannot be read', { screen: () => ({ code: 1 }) }],
  ['choices up, not safe to press', { screen: pointerMoved }],
]

test('after a restart that failed the agent worked again, and is then stopped at the same reset: that is a second stop, so the owner is told of it, once', async () => {
  for (const [screen, o] of NO_CHOICES) {
    for (const tries of [1, 3]) {
      for (const known of [true, false]) {
        const name = `${screen}, ${tries} tries failed before, ${known ? 'login known' : 'login not known'}`
        const { w, told, look, stopAt } = await secondStopAtTheSameReset(o, tries, known)
        assert.equal(told.length, 1, `${name}: told of the first stop`)
        // At the first look, not hours later. Also where only the daemon knows the login and its three restarts were made:
        // its word starts nothing more, but the files say that another login is signed in.
        await look(stopAt + 2 * MIN)
        assert.equal(told.length, 2, `${name}: told as soon as another login is signed in`)
        // Every restart fails, and the old session is refused every hour.
        for (let at = 2 * MIN; at <= 6 * HOUR; at += 10 * MIN) {
          if (at > HOUR && (at - 2 * MIN) % HOUR === 0) write(w.fs, '912', stopAt + at - MIN, limitRecord(stopAt + at - MIN))
          await look(stopAt + at)
        }
        assert.equal(told.length, 2, `${name}: told of the second stop, once`)
        const [day, time] = iso(stopAt).split('T')
        assert.ok(told[1]!.includes(`stopped at ${day} ${time!.slice(0, 5)} UTC`), `${name}: ${told[1]}`)
        assert.match(told[1]!, /Tap Restart now/, name)
        assert.equal(w.restarts.length, 3, `${name}: three tries for one limit, as before`)
      }
    }
  }
})

test('the second stop is refused again before its restart is due: the login of THAT stop still counts, so the restart is made, also when the turn before it left the transcript tail', async () => {
  for (const [screen, o] of NO_CHOICES) {
    for (const [tail, setUp] of [
      ['the turn still in the tail', () => {}],
      ['the turn no longer in the tail', (w: World, atMs: number) => write(w.fs, '912', atMs, JSON.stringify({ type: 'user', timestamp: iso(atMs), message: { role: 'user', content: 'x'.repeat(300 * 1024) } }))],
    ] as Array<[string, (w: World, atMs: number) => void]>) {
      const name = `${screen}, ${tail}`
      const { w, told, look, stopAt } = await secondStopAtTheSameReset(o, 1, true, (id, at, fs) => (write(fs, id, at + 1000, turn(at + 1000)), { ok: true, back: true }))
      await look(stopAt + 2 * MIN)
      // Login B is signed in at this refusal, but the session that got it still speaks for A.
      setUp(w, stopAt + 5 * MIN)
      write(w.fs, '912', stopAt + 5 * MIN, limitRecord(stopAt + 5 * MIN))
      for (let at = 6 * MIN; at <= 45 * MIN; at += 75_000) await look(stopAt + at)
      assert.equal(w.restarts.length, 2, name)
      assert.match(told.at(-1)!, /restarted it on the new login .* and it is back/, name)
    }
  }
})

test('the Helper never looked while the agent worked between its two stops: the turn in the transcript says so, and the second stop is told once', async () => {
  const w = world(['912'], { over: { tmuxPath: null }, restart: () => ({ ok: false, back: false, message: 'launchctl timed out' }) })
  let login = 'B'
  w.ctx.readAccount = Object.assign(() => ({ ok: true, token: seatToken(login), readAt: w.now() }), { before: (_input: unknown, atMs: number) => ({ readAt: atMs - MIN, account: seatToken(login) }) })
  await w.pass()
  w.set(w.now() + 5 * MIN)
  await w.pass()
  assert.equal(w.restarts.length, 1)
  login = 'A'
  const stopAt = w.now() + 10 * MIN
  write(w.fs, '912', stopAt, turn(stopAt - 5 * MIN), limitRecord(stopAt))
  w.set(stopAt + MIN)
  assert.equal((await w.pass())['912'].outcome, 'limited')
  login = 'B'
  const told: string[] = []
  for (let at = 2 * MIN; at <= 3 * HOUR; at += 5 * MIN) {
    w.set(stopAt + at)
    if (at > HOUR && (at - 2 * MIN) % (30 * MIN) === 0) write(w.fs, '912', w.now() - MIN, limitRecord(w.now() - MIN))
    await w.pass()
    const { key, limitAt } = w.notice('912')!
    if (told.at(-1) !== key) told.push(key)
    assert.equal(limitAt, iso(stopAt))
  }
  assert.equal(told.length, 1)
})

test('the turn that ended the first stop left the transcript tail before the second refusal: the Helper saw it work, so that is still a second stop', async () => {
  for (const own of [false, true]) {
    const w = world(['912'], { over: { tmuxPath: null }, restart: () => ({ ok: false, back: false, message: 'launchctl timed out' }) })
    let login = 'B'
    w.ctx.readAccount = Object.assign(() => ({ ok: true, token: seatToken(login), readAt: w.now() }), { before: (_input: unknown, atMs: number) => ({ readAt: atMs - MIN, account: seatToken(login) }) })
    await w.pass()
    w.set(w.now() + 5 * MIN)
    await w.pass()
    assert.equal(w.restarts.length, 1)
    const firstKey = w.notice('912')!.key
    // It worked; `own`: and login B then met a limit of its own, which is all the Helper saw after that turn.
    const workedAt = w.now() + MIN
    write(w.fs, '912', workedAt, turn(workedAt), ...(own ? [limitRecord(workedAt + 1000, RESETS_B)] : []))
    w.set(workedAt + MIN)
    assert.equal((await w.pass())['912'].outcome, own ? 'limited' : 'none')
    login = 'A'
    const stopAt = w.now() + 2 * MIN
    w.fs.writeFile(transcriptOf('912'), '')
    write(w.fs, '912', stopAt, limitRecord(stopAt))
    w.set(stopAt + MIN)
    await w.pass()
    login = 'B'
    w.set(stopAt + 2 * MIN)
    assert.equal((await w.pass())['912'].outcome, 'cannot_press')
    assert.notEqual(w.notice('912')!.key, firstKey, own ? 'after a limit of login B' : 'after a look at it working')
    assert.equal(w.notice('912')!.limitAt, iso(stopAt))
  }
})

test('the login at the second stop is read only some looks later: it is kept for that stop, so a refusal after it does not lose the restart', async () => {
  const { w, look, stopAt } = await secondStopAtTheSameReset({ screen: pointerMoved }, 1, false, (id, at, fs) => (write(fs, id, at + 1000, turn(at + 1000)), { ok: true, back: true }))
  // The daemon has no record of it, and the Helper's first answer about login A comes only now.
  w.fs.rm(`${dir('912')}/limit-wake/limit-wake.json`)
  let login = 'A'
  w.ctx.readAccount = Object.assign(() => ({ ok: true, token: seatToken(login), readAt: w.now() }), { before: (_input: unknown, atMs: number) => ({ readAt: atMs - MIN, account: seatToken('A') }) })
  assert.equal((await look(stopAt + 3 * MIN)).outcome, 'limited')
  login = 'B'
  write(w.fs, '912', stopAt + 5 * MIN, limitRecord(stopAt + 5 * MIN))
  for (let at = 6 * MIN; at <= 45 * MIN; at += 75_000) await look(stopAt + at)
  assert.equal(w.restarts.length, 2)
})

test('no proof of another login, no restart: the same account, and a reset that passed, keep the old rules', async () => {
  const same = world(['912'], { screen: pointerMoved })
  same.ctx.readAccount = Object.assign(() => ({ ok: true, token: seatToken('A'), readAt: same.now() }), {})
  assert.equal((await same.pass())['912'].outcome, 'limited')
  const reset = world(['912'], { screen: pointerMoved })
  reset.set(RESETS_AT + 2 * MIN)
  assert.equal((await reset.pass())['912'].outcome, 'cannot_press')
  assert.deepEqual([same.restarts.length, reset.restarts.length], [0, 0])
})

// -- a restart that does not bring it back ---------------------------------------------------------------------

test('a restart that did not bring the agent back is made again half an hour later, three times at most', async () => {
  const w = world(['912'], { screen: pointerMoved, restart: () => ({ ok: true, back: false, message: 'agent_deaf_after_restart' }) })
  assert.equal((await w.pass())['912'].outcome, 'restart_failed')
  assert.match(said(w, '912'), /restarted it on the new login at 2026-12-21 07:02 UTC, but it has not answered yet/)
  const start = w.now()
  for (let at = 75_000; at <= 4 * HOUR; at += 75_000) {
    w.set(start + at)
    await w.pass()
  }
  assert.equal(w.restarts.length, 3)
  assert.ok(w.restarts[1]!.atMs - w.restarts[0]!.atMs >= 30 * MIN && w.restarts[2]!.atMs - w.restarts[1]!.atMs >= 30 * MIN)
})

test('a restart that cannot be recorded on disk is not made', async () => {
  const w = world(['912'], { screen: pointerMoved })
  const writeFile = w.fs.writeFile
  w.fs.writeFile = (path: string, ...rest: any[]) => {
    if (path.includes(LIMIT_WATCH_FILE_NAME)) throw new Error('EROFS')
    return (writeFile as any)(path, ...rest)
  }
  await w.pass()
  assert.equal(w.restarts.length, 0)
})

// -- Claude Code leaves HOAI out for some minutes after a slow start ---------------------------------------------

const LEFT_OUT = `${HOME}/.claude/${CONNECT_FAILURE_FILE_NAME}`
/** Claude Code remembers since `atMs` that HOAI did not start in time. `stuck`: nobody can take that note away. */
function leftOut(fs: MemoryFs, atMs: number, stuck: boolean) {
  fs.writeFile(LEFT_OUT, JSON.stringify({ [CONNECT_FAILURE_KEY]: { timestamp: atMs, id: 'f00d' }, 'another:server': { timestamp: 1, id: 'aa' } }))
  if (!stuck) return
  const rename = fs.rename
  fs.rename = (from: string, to: string) => {
    if (to === LEFT_OUT) throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
    rename(from, to)
  }
}
/** The restart as the agent's own authority answers it (lib/agent-restart.mjs restartAgent): not into a start that would not hear. */
function restartAsTheAuthority(w: () => World) {
  return (id: string, at: number, fs: MemoryFs) => {
    const held = pluginSkipped(rowOf(w(), id), { fs, now: at, env: w().ctx.env })
    // As lib/agent-relaunch.mjs relaunchOnNewLogin answers it: the refusal names the note.
    if (held) return { ok: false, back: false, how: 'none', message: held.message, held }
    write(fs, id, at + 1000, turn(at + 1000))
    return { ok: true, back: true }
  }
}

test('Claude Code leaves HOAI out after a slow start and the note cannot be taken away: no restart into it, none of the three tries written down, and the restart is made at the first look after', async () => {
  const w: World = world(['912'], { screen: pointerMoved, restart: restartAsTheAuthority(() => w) })
  const slowStartAt = w.now() - MIN
  leftOut(w.fs, slowStartAt, true)
  while (w.now() < slowStartAt + CONNECT_FAILURE_KEEP_MS) {
    const out = await w.pass()
    assert.equal(out['912'].outcome, 'restart_due', `${iso(w.now())}: a later look makes it`)
    assert.match(out['912'].held, /^after a slow start, Claude Code leaves HOAI out for about \d+ more minutes?, so a restart now would not help\. If it is still stopped after that, tap Restart\.$/)
    assert.deepEqual(w.restarts, [], `${iso(w.now())}: nothing is handed to the restart`)
    assert.equal(w.watch('912')?.limitRestart, undefined, `${iso(w.now())}: no try is spent`)
    assert.equal(w.entered['912'], undefined, 'and no key')
    assert.equal(w.notice('912'), null, 'the owner is not asked to tap Restart for a restart the Helper makes itself')
    w.set(w.now() + 4 * MIN)
  }
  assert.ok(w.logs.some((line) => /limit-watch 912: .*Claude Code leaves HOAI out until 2026-12-21T07:16:00\.000Z after a slow start; not restarted now, and no try is written$/.test(line)), w.logs.join('\n'))
  // The first look after the 15 minutes: no half hour to wait, and it is the first of its three.
  const out = await w.pass()
  assert.equal(out['912'].outcome, 'restarted')
  assert.deepEqual(w.restarts.map((r) => [r.id, r.record.limitRestart.tries]), [['912', 1]])
  assert.match(said(w, '912'), /restarted it on the new login at 2026-12-21 07:18 UTC, and it is back/)
})

test('a note that can be taken away is taken away before the try is written: the restart is made in that look, and nothing else in that file changes', async () => {
  const w: World = world(['912'], { screen: pointerMoved, restart: restartAsTheAuthority(() => w) })
  leftOut(w.fs, w.now() - MIN, false)
  // Whichever call puts the try on disk: what the note says at that moment.
  const order: string[] = []
  for (const name of ['writeFile', 'rename'] as const) {
    const real = w.fs[name] as (...args: any[]) => unknown
    ;(w.fs as any)[name] = (...args: any[]) => {
      const out = real(...args)
      if (order.length === 0 && w.fs.readFile(WATCH)?.includes('"limitRestart"')) order.push(`try written, note: ${w.fs.readFile(LEFT_OUT)}`)
      return out
    }
  }
  assert.equal((await w.pass())['912'].outcome, 'restarted')
  assert.deepEqual(order, ['try written, note: {"another:server":{"timestamp":1,"id":"aa"}}'])
  assert.equal(w.restarts.length, 1)
})

test('the same limit answers the Enter while Claude Code leaves HOAI out: the login proof is not written off for a restart that only waits, and the restart is made at the first look after', async () => {
  const w: World = world(['912'], { screen: () => limitScreen('week-picker-near'), restart: restartAsTheAuthority(() => w) })
  const slowStartAt = w.now() - MIN
  leftOut(w.fs, slowStartAt, true)
  let refused = false
  w.onSleep.push((nowMs) => {
    if (w.entered['912'] === 1 && !refused) {
      refused = true
      write(w.fs, '912', nowMs, limitRecord(nowMs))
    }
  })
  const first = (await w.pass())['912']
  assert.equal(first.outcome, 'restart_due')
  assert.match(first.held, /Claude Code leaves HOAI out for about 1\d more minutes/)
  assert.equal(typeof first.pressedAtMs, 'number', 'the Enter of this look is reported')
  // Quiet for long enough from here on: at every look only Claude Code's note is in the way.
  let wait = 6 * MIN
  while (w.now() < slowStartAt + CONNECT_FAILURE_KEEP_MS) {
    assert.equal(w.watch('912').loginProofOff, undefined, `${iso(w.now())}: the login proof is not written off`)
    assert.equal(w.watch('912').limitRestart, undefined, `${iso(w.now())}: no try is spent`)
    assert.deepEqual(w.restarts, [])
    assert.equal(w.notice('912'), null, 'the owner is not told that only the reset counts now')
    w.set(w.now() + wait)
    wait = 4 * MIN
    if (w.now() >= slowStartAt + CONNECT_FAILURE_KEEP_MS) break
    const out = (await w.pass())['912']
    assert.equal(out.outcome, 'restart_due', iso(w.now()))
    assert.match(out.held, /Claude Code leaves HOAI out/, `${iso(w.now())}: held, and not taken for a session at work`)
    assert.equal(out.pressedAtMs, undefined, 'the Enter was not of this look')
  }
  assert.equal((await w.pass())['912'].outcome, 'restarted')
  assert.equal(w.restarts.length, 1)
  assert.equal(w.entered['912'], 1, 'one Enter in all')
  assert.match(said(w, '912'), /restarted it on the new login .*, and it is back/)
})

test('the same limit is seen to have answered the Enter only at a later look, while Claude Code leaves HOAI out: nothing is written off, and the restart is made at the first look after', async () => {
  const w: World = world(['912'], { screen: (_id, entered) => limitScreen(entered ? 'week-resumed' : 'week-picker-far'), restart: restartAsTheAuthority(() => w) })
  assert.equal((await w.pass())['912'].outcome, 'closed')
  const told = said(w, '912')
  const refusedAt = w.now() + MIN
  write(w.fs, '912', refusedAt, limitRecord(refusedAt))
  leftOut(w.fs, refusedAt, true)
  // Quiet for long enough: only Claude Code's note is in the way.
  w.set(refusedAt + 6 * MIN)
  while (w.now() < refusedAt + CONNECT_FAILURE_KEEP_MS) {
    const out = (await w.pass())['912']
    assert.equal(out.outcome, 'restart_due', iso(w.now()))
    assert.match(out.held, /Claude Code leaves HOAI out/)
    assert.equal(w.watch('912').loginProofOff, undefined, `${iso(w.now())}: the login proof is not written off`)
    assert.deepEqual(w.restarts, [])
    assert.equal(said(w, '912'), told, 'the owner is not told that only the reset counts now')
    w.set(w.now() + 4 * MIN)
  }
  assert.equal((await w.pass())['912'].outcome, 'restarted')
  assert.equal(w.restarts.length, 1)
  assert.equal(w.entered['912'], 1, 'one Enter in all')
})

test('a turn got through between the Enter and the refusal, while Claude Code leaves HOAI out: that refusal is written down with the Enter, so the restart is put off like any other and made later; where it cannot be written down no later look would know it, and the owner is told', async () => {
  for (const written of [true, false]) {
  const w: World = world(['912'], { screen: () => limitScreen('week-picker-near'), restart: restartAsTheAuthority(() => w) })
  leftOut(w.fs, w.now() - MIN, true)
  let refused = false
  w.onSleep.push((nowMs) => {
    if (w.entered['912'] === 1 && !refused) {
      refused = true
      write(w.fs, '912', nowMs, turn(nowMs - 1000), limitRecord(nowMs))
    }
  })
  if (written) {
    assert.match((await w.pass())['912'].held, /Claude Code leaves HOAI out/)
    assert.deepEqual([w.restarts.length, w.watch('912').loginProofOff, w.watch('912').limitRestart], [0, undefined, undefined], 'nothing written off, no try spent')
    assert.equal(w.notice('912'), null)
    w.set(w.now() + 20 * MIN)
    assert.equal((await w.pass())['912'].outcome, 'restarted')
    assert.deepEqual([w.restarts.length, w.entered['912']], [1, 1], 'one restart, one Enter in all')
    continue
  }
  const rename = w.fs.rename
  w.fs.rename = (from: string, to: string) => {
    if (to === WATCH && JSON.parse(w.fs.readFile(from)!).agents['912']?.lastEnterRefusedAt) throw new Error('busy')
    rename(from, to)
  }
  assert.equal((await w.pass())['912'].outcome, 'still_limited')
  assert.deepEqual(w.restarts, [])
  assert.equal(typeof w.watch('912').loginProofOff?.since, 'string', 'the login proof is written off, as without the wait')
  assert.equal(w.watch('912').limitRestart, undefined, 'and no try is spent on a restart that is not made')
  assert.match(said(w, '912'), /still refuses .* waits for the limit to reset at 2026-12-27 10:10 UTC/)
  // The Helper's log says what was decided here, not that nothing is spent or that a restart follows.
  const heldLines = w.logs.filter((line) => /Claude Code leaves HOAI out until/.test(line))
  assert.ok(heldLines.length > 0, w.logs.join('\n'))
  for (const line of heldLines) assert.match(line, /; that restart is not made: the login proof is written off, so only the reset counts$/)
  for (const later of [5 * MIN, 20 * MIN, 45 * MIN]) {
    w.set(SWAP_AT + later)
    assert.equal((await w.pass())['912'].outcome, 'limited')
  }
  assert.equal(w.entered['912'], 1, 'one Enter in all')
  }
})

test('a check up that meets the held restart says why in the words of its restart step, and nothing counts as failed', async () => {
  const w: World = world(['912'], { screen: pointerMoved, restart: restartAsTheAuthority(() => w) })
  leftOut(w.fs, w.now() - MIN, true)
  const out = await freeLimitFor(rowOf(w, '912'), w.ctx, { asked: true })
  assert.equal(out.outcome, 'restart_due')
  const said = freeLimitResult(out)
  assert.deepEqual([said.step, said.outcome, said.held], ['skip', 'not_fixed', 'plugin_skipped'])
  // Not "try again": after a refused Enter a second Fix plans no limit step, and Restart always reaches the restart.
  assert.equal(said.detail, 'Not fixed yet: after a slow start, Claude Code leaves HOAI out for about 14 more minutes, so a restart now would not help. If it is still stopped after that, tap Restart.')
  // With an Enter of that look in it: the report still says the Enter was pressed, and no more than that.
  assert.match(freeLimitResult({ ...out, pressedAtMs: w.now() }).detail, /^Not fixed yet: The Helper pressed Enter once, and after a slow start, .* tap Restart\.$/)
  // The session at work is another case, with its own words.
  assert.equal(freeLimitResult({ outcome: 'restart_due', reason: 'x' }).held, undefined)
})

// -- a restart that was put off is made only on what is still so (checker round 9) ---------------------------------

/** What Claude Code's note looks like while the restart itself looks at the agent: it came up after the Helper asked. */
function noteComesUpDuringTheRestart(w: () => World) {
  const authority = restartAsTheAuthority(w)
  let written = false
  return (id: string, at: number, fs: MemoryFs) => {
    if (!written) leftOut(fs, at, true)
    written = true
    return authority(id, at, fs)
  }
}

/**
 * The picker takes the Enter and the very same limit answers it, `afterMs` after the look began. `note`: Claude Code
 * leaves HOAI out since a minute before that look, and nobody can take the note away.
 */
function sameLimitAnswers(o: { afterMs?: number; note?: boolean; restart?: (w: () => World) => NonNullable<NonNullable<Parameters<typeof world>[1]>['restart']> } = {}) {
  const w: World = world(['912'], { screen: () => limitScreen('week-picker-near'), restart: (o.restart ?? restartAsTheAuthority)(() => w) })
  const beganAt = w.now()
  if (o.note !== false) leftOut(w.fs, beganAt - MIN, true)
  let refused = false
  w.onSleep.push((nowMs) => {
    if (w.entered['912'] === 1 && !refused && nowMs >= beganAt + (o.afterMs ?? 0)) {
      refused = true
      write(w.fs, '912', nowMs, limitRecord(nowMs))
    }
  })
  return w
}

/** The Helper's reads around that refusal: B was signed in before it and at the first read after it; `login()` is signed in now (null: nobody). */
function readsAfterTheRefusal(w: World, login: () => string | null) {
  w.ctx.readAccount = Object.assign(() => (login() === null ? { ok: false, why: 'signed_out' } : { ok: true, token: seatToken(login()!), readAt: w.now() }), {
    before: (_input: unknown, atMs: number) => ({ readAt: atMs - MIN, account: seatToken('B') }),
    after: (_input: unknown, atMs: number) => ({ readAt: atMs + 30_000, account: seatToken('B') }),
  })
}

test('the restart was put off, and by the time it can be made the other login is not signed in any more: the Helper reads the login again, restarts nothing and writes nothing off, and makes the restart once the other login is back', async () => {
  const cases: Array<[string, string | null]> = [['back on the login that is at its limit', 'A'], ['signed out', null]]
  for (const [name, then] of cases) {
    const w = sameLimitAnswers()
    assert.match((await w.pass())['912'].held, /Claude Code leaves HOAI out/, name)
    // While the note stands the other login, B, is still signed in: the look after the refusal reads it at that refusal too.
    let login: string | null = 'B'
    readsAfterTheRefusal(w, () => login)
    w.set(w.now() + 6 * MIN)
    assert.match((await w.pass())['912'].held, /Claude Code leaves HOAI out/, name)
    assert.equal(w.watch('912').limitAccount.token, seatToken('B'), `${name}: the login read at that refusal is B, which says nothing about the stop the Enter was pressed for`)
    // The note is over. Only now could the restart go out, a quarter of an hour after the proof it was put off on.
    login = then
    w.set(w.now() + 12 * MIN)
    assert.equal((await w.pass())['912'].outcome, 'limited', name)
    assert.deepEqual(w.restarts, [], `${name}: no restart on a login nothing proves now`)
    assert.equal(w.watch('912').loginProofOff, undefined, `${name}: nothing is written off, the other login may be signed in again`)
    assert.equal(w.watch('912').limitRestart, undefined, `${name}: no try is spent`)
    assert.equal(w.notice('912'), null, `${name}: the owner is told nothing`)
    assert.ok(w.logs.some((line) => /limit-watch 912: the same limit answered its Enter, and no other login is read now \((the_same_login|signed_out)\); not restarted, and nothing is written off$/.test(line)), w.logs.join('\n'))
    // The other login is signed in again: the restart that was put off is made.
    login = 'B'
    w.set(w.now() + 5 * MIN)
    assert.equal((await w.pass())['912'].outcome, 'restarted', name)
    assert.equal(w.restarts.length, 1, name)
    assert.equal(w.entered['912'], 1, `${name}: one Enter in all`)
  }
})

test('somebody else restarted the agent a moment before the put off restart can be made: the Helper adds none on top, and makes its own only if the agent is still stopped three minutes later', async () => {
  for (const stamp of ['lastRestartAt', 'lastUpdateRestartAt']) {
    const w = sameLimitAnswers()
    assert.match((await w.pass())['912'].held, /Claude Code leaves HOAI out/, stamp)
    w.set(w.now() + 18 * MIN)
    // The owner's Restart (or an update's) went out four seconds ago: watcher/keepalive-state.json has its time.
    w.fs.writeFile(`${HOME}/.bgos-agent/watcher/keepalive-state.json`, JSON.stringify({ schemaVersion: 1, enabled: true, agents: { 912: { state: 'restarted', reason: 'owner_restart', [stamp]: iso(w.now() - 4000) } } }))
    const out = (await w.pass())['912']
    assert.equal(out.outcome, 'restart_due', stamp)
    assert.equal(out.held, undefined, `${stamp}: it waits for the session that was just started, not for Claude Code`)
    assert.deepEqual(w.restarts, [], `${stamp}: no second restart on top`)
    assert.equal(w.watch('912').loginProofOff, undefined, `${stamp}: nothing is written off`)
    assert.equal(w.watch('912').limitRestart, undefined, `${stamp}: no try is spent`)
    w.set(w.now() + 3 * MIN)
    assert.equal((await w.pass())['912'].outcome, 'restarted', stamp)
    assert.equal(w.restarts.length, 1, stamp)
  }
})

test('the Helper pressed on the agent daemon\'s word because its own read of the login failed, and it fails still: that word stands, and the put off restart is made as before', async () => {
  // `seen`: whether the Helper knows which login was at the limit. Its own reads fail either way, so the change is the daemon's word.
  for (const seen of [false, true]) {
    const w: World = world(['912'], { seen, screen: () => limitScreen('week-picker-near'), restart: restartAsTheAuthority(() => w) })
    w.ctx.readAccount = () => ({ ok: false, why: 'failed' })
    w.fs.writeFile(`${HOME}/.claude.json`, account(2))
    daemonSaw(w, '912', 1, LIMIT_AT + 20_000)
    leftOut(w.fs, w.now() - MIN, true)
    let refused = false
    w.onSleep.push((nowMs) => {
      if (w.entered['912'] === 1 && !refused) {
        refused = true
        write(w.fs, '912', nowMs, limitRecord(nowMs))
      }
    })
    assert.match((await w.pass())['912'].held, /Claude Code leaves HOAI out/, `seen ${seen}`)
    assert.equal(w.watch('912').lastEnterOwnRead, false, `seen ${seen}: that Enter was not pressed on a read of the Helper's own`)
    assert.equal(w.watch('912').lastEnterAccount ?? null, seen ? seatToken('A') : null, `seen ${seen}: the login at that stop, where the Helper knows it`)
    w.set(w.now() + 18 * MIN)
    assert.equal((await w.pass())['912'].outcome, 'restarted', `seen ${seen}`)
    assert.equal(w.restarts.length, 1, `seen ${seen}`)
  }
})

test('Claude Code\'s note comes up after the Helper asked and before the agent is restarted: its restart authority refuses, the try that was written is taken back, the owner is told nothing, and the restart is made at the first look after', async () => {
  const w: World = world(['912'], { screen: pointerMoved, restart: noteComesUpDuringTheRestart(() => w) })
  const beganAt = w.now()
  const out = (await w.pass())['912']
  assert.equal(out.outcome, 'restart_due')
  assert.equal(out.held, 'after a slow start, Claude Code leaves HOAI out for about 15 more minutes, so a restart now would not help. If it is still stopped after that, tap Restart.')
  assert.equal(w.restarts.length, 1, 'handed to the restart once, which refused it')
  assert.equal(w.watch('912').limitRestart, undefined, 'the try is taken back: none of the three is spent')
  assert.equal(w.notice('912'), null, 'no "Tap Restart now" for a restart the Helper makes itself')
  assert.ok(w.logs.some((line) => /limit-watch 912: that restart was refused because Claude Code leaves HOAI out until 2026-12-21T07:17:00\.000Z after a slow start; its try is not counted$/.test(line)), w.logs.join('\n'))
  // While the note stands the Helper asks before it writes anything, as at any other look.
  w.set(beganAt + 8 * MIN)
  assert.match((await w.pass())['912'].held, /Claude Code leaves HOAI out for about 7 more minutes/)
  assert.equal(w.restarts.length, 1, 'not handed to the restart again')
  w.set(beganAt + 16 * MIN)
  assert.equal((await w.pass())['912'].outcome, 'restarted')
  assert.deepEqual(w.restarts.map((r) => r.record.limitRestart.tries), [1, 1], 'the restart that is made is the first of its three')
})

test('the same refusal after an Enter the same limit answered: the try and the login proof are both as they were, so the restart is still due, also with a turn in between', async () => {
  const quiet = sameLimitAnswers({ note: false, restart: noteComesUpDuringTheRestart })
  const out = (await quiet.pass())['912']
  assert.equal(out.outcome, 'restart_due')
  assert.match(out.held, /Claude Code leaves HOAI out for about 15 more minutes/)
  assert.equal(typeof out.pressedAtMs, 'number', 'the Enter of this look is reported')
  assert.equal(quiet.watch('912').limitRestart, undefined, 'the try is taken back')
  assert.equal(quiet.watch('912').loginProofOff, undefined, 'and the login proof is not written off for a restart that only waits')
  assert.equal(quiet.notice('912'), null)
  quiet.set(quiet.now() + 18 * MIN)
  assert.equal((await quiet.pass())['912'].outcome, 'restarted')
  assert.equal(quiet.restarts.length, 2, 'the one that was refused, and the one that was made')
  assert.equal(quiet.entered['912'], 1, 'one Enter in all')

  // A turn got through between the Enter and the refusal: that refusal is written down with the Enter, so it is the same.
  const busy: World = world(['912'], { screen: () => limitScreen('week-picker-near'), restart: noteComesUpDuringTheRestart(() => busy) })
  let refused = false
  busy.onSleep.push((nowMs) => {
    if (busy.entered['912'] === 1 && !refused) {
      refused = true
      write(busy.fs, '912', nowMs, turn(nowMs - 1000), limitRecord(nowMs))
    }
  })
  assert.match((await busy.pass())['912'].held, /Claude Code leaves HOAI out for about 15 more minutes/)
  assert.deepEqual([busy.watch('912').limitRestart, busy.watch('912').loginProofOff], [undefined, undefined], 'the try and the login proof are as they were')
  assert.equal(busy.notice('912'), null)
  busy.set(busy.now() + 18 * MIN)
  assert.equal((await busy.pass())['912'].outcome, 'restarted')
  assert.deepEqual([busy.restarts.length, busy.entered['912']], [2, 1], 'the one that was refused and the one that was made; one Enter in all')
})

test('a check up with too little time left for a restart when the same limit answers its Enter: nothing is written off, the check up says so, and the next look makes the restart', async () => {
  for (const note of [false, true]) {
    const name = note ? 'while Claude Code leaves HOAI out' : 'with nothing else in the way'
    const w = sameLimitAnswers({ afterMs: 45_000, note })
    const beganAt = w.now()
    // A check up has 75 s, less 3 s for its report (lib/watcher-core.mjs): the refusal comes with 27 s of that left.
    const out = await freeLimitFor(rowOf(w, '912'), w.ctx, { asked: true, deadlineAt: beganAt + 72_000 })
    assert.deepEqual([out.outcome, out.late, typeof out.pressedAtMs], ['restart_due', note ? undefined : true, 'number'], name)
    const words = freeLimitResult(out)
    // While Claude Code leaves HOAI out a Restart would be refused too: the words name that wait, not the button.
    assert.deepEqual([words.step, words.outcome, words.held], ['skip', 'not_fixed', note ? 'plugin_skipped' : 'pass_deadline'], name)
    assert.equal(
      words.detail,
      note
        ? 'Not fixed yet: The Helper pressed Enter once, and after a slow start, Claude Code leaves HOAI out for about 14 more minutes, so a restart now would not help. If it is still stopped after that, tap Restart.'
        : 'Not fixed yet: The Helper pressed Enter once. Claude still showed the limit. This check up had no time left to restart it on the new login. Tap Restart, or wait a few minutes if the Helper keeps this agent running: it then restarts it by itself.',
      name,
    )
    assert.equal(w.watch('912').loginProofOff, undefined, `${name}: the login proof is not written off`)
    assert.equal(w.watch('912').limitRestart, undefined, `${name}: no try is spent`)
    assert.deepEqual(w.restarts, [], name)
    assert.equal(w.notice('912'), null, `${name}: the owner is not told that only the reset counts now`)
    const said = note ? /limit-watch 912: the login changed and the same limit answered its Enter, but Claude Code leaves HOAI out until .* after a slow start; not restarted now, and no try is written$/ : /limit-watch 912: the login changed and the same limit answered its Enter, but this check up has no time left for a restart; nothing is written off, and the next look makes it$/
    assert.ok(w.logs.some((line) => said.test(line)), w.logs.join('\n'))
    // The sweep's look, once the session is quiet (and the note over).
    w.set(beganAt + (note ? 16 : 6) * MIN)
    assert.equal((await w.pass())['912'].outcome, 'restarted', name)
    assert.equal(w.restarts.length, 1, name)
    assert.equal(w.entered['912'], 1, `${name}: one Enter in all`)
  }
  // Five seconds earlier there are 32 s left, which is enough: the restart is made in the check up itself.
  const w = sameLimitAnswers({ afterMs: 40_000, note: false })
  const out = await freeLimitFor(rowOf(w, '912'), w.ctx, { asked: true, deadlineAt: w.now() + 72_000 })
  assert.deepEqual([out.outcome, out.late], ['restarted', undefined])
  assert.equal(w.restarts.length, 1)
})

test('a restart for this limit was made five minutes ago and the same limit answers the Enter while Claude Code leaves HOAI out: no restart is due, so nothing is said to wait for one', async () => {
  const w = sameLimitAnswers()
  const madeAt = iso(w.now() - 5 * MIN)
  const stop = { at: iso(LIMIT_AT), account: seatToken('A') }
  w.fs.writeFile(WATCH, JSON.stringify({ schemaVersion: 1, agents: { 912: { limitAccount: { limitAt: iso(LIMIT_AT), token: seatToken('A') }, limitRestart: { limitAt: iso(LIMIT_AT), resetsAt: iso(RESETS_AT), at: madeAt, tries: 1, why: 'x', stop, recent: [madeAt], back: false } } } }))
  const out = (await w.pass())['912']
  assert.equal(out.outcome, 'still_limited')
  assert.equal(out.held, undefined)
  assert.deepEqual(w.restarts, [])
  assert.equal(typeof w.watch('912').loginProofOff?.since, 'string', 'the login proof is written off, as without the note')
  assert.match(said(w, '912'), /still refuses .* waits for the limit to reset at 2026-12-27 10:10 UTC/)
})

// No check up plans the limit step in this state today (after the refusal usage does not count as back, so the step
// is not planned, and the sweep gives no deadline). The rule is kept for whoever calls with a deadline.
test('a later look with no time left for the put off restart (a check up at its end) keeps it due as well: nothing is written off, and the next look makes it', async () => {
  const w = sameLimitAnswers()
  assert.match((await w.pass())['912'].held, /Claude Code leaves HOAI out/)
  // The note is over and the session quiet. A check up looks, with 20 s of its time left.
  w.set(w.now() + 18 * MIN)
  const out = await freeLimitFor(rowOf(w, '912'), w.ctx, { asked: true, deadlineAt: w.now() + 20_000 })
  assert.deepEqual([out.outcome, out.late, out.pressedAtMs], ['restart_due', true, undefined], 'the Enter was an earlier look\'s')
  assert.equal(w.watch('912').loginProofOff, undefined, 'the login proof is not written off')
  assert.equal(w.watch('912').limitRestart, undefined, 'no try is spent')
  assert.deepEqual(w.restarts, [])
  assert.equal(w.notice('912'), null, 'the owner is not told that only the reset counts now')
  w.set(w.now() + MIN)
  assert.equal((await w.pass())['912'].outcome, 'restarted')
  assert.equal(w.restarts.length, 1)
  assert.equal(w.entered['912'], 1, 'one Enter in all')
})

test('Claude Code\'s note comes up during a put off restart that a later look makes: the try and the login proof are put back, and the restart stays due', async () => {
  // Put off by a check up that had no time for it. Nothing is in the way at the sweep's look, until the restart itself looks.
  const w = sameLimitAnswers({ afterMs: 45_000, note: false, restart: noteComesUpDuringTheRestart })
  const beganAt = w.now()
  assert.equal((await freeLimitFor(rowOf(w, '912'), w.ctx, { asked: true, deadlineAt: beganAt + 72_000 })).late, true)
  w.set(beganAt + 6 * MIN)
  const out = (await w.pass())['912']
  assert.equal(out.outcome, 'restart_due')
  assert.match(out.held, /Claude Code leaves HOAI out for about 15 more minutes/)
  assert.equal(out.pressedAtMs, undefined, 'the Enter was an earlier look\'s')
  assert.equal(w.restarts.length, 1, 'handed to the restart once, which refused it')
  assert.equal(w.watch('912').limitRestart, undefined, 'the try is taken back')
  assert.equal(w.watch('912').loginProofOff, undefined, 'and the login proof is put back')
  assert.equal(w.notice('912'), null)
  assert.ok(w.logs.some((line) => /its try is not counted, and the login proof is as it was$/.test(line)), w.logs.join('\n'))
  w.set(w.now() + 16 * MIN)
  assert.equal((await w.pass())['912'].outcome, 'restarted')
  assert.equal(w.restarts.length, 2, 'the one that was refused, and the one that was made')
  assert.equal(w.entered['912'], 1, 'one Enter in all')
})

test('the Helper pressed on the agent daemon\'s word, and by the time the put off restart can be made its own read of the login works: back on the login at the limit or signed out restarts nothing, another login is restarted', async () => {
  const cases: Array<[string, string | null, string]> = [['back on the login that was at its limit', 'A', 'limited'], ['signed out', null, 'limited'], ['another login', 'B', 'restarted']]
  for (const [name, then, outcome] of cases) {
    const w: World = world(['912'], { screen: () => limitScreen('week-picker-near'), restart: restartAsTheAuthority(() => w) })
    w.ctx.readAccount = () => ({ ok: false, why: 'failed' })
    w.fs.writeFile(`${HOME}/.claude.json`, account(2))
    daemonSaw(w, '912', 1, LIMIT_AT + 20_000)
    leftOut(w.fs, w.now() - MIN, true)
    let refused = false
    w.onSleep.push((nowMs) => {
      if (w.entered['912'] === 1 && !refused) {
        refused = true
        write(w.fs, '912', nowMs, limitRecord(nowMs))
      }
    })
    assert.match((await w.pass())['912'].held, /Claude Code leaves HOAI out/, name)
    // The note is over, and the Helper can read the login again.
    readsAfterTheRefusal(w, () => then)
    w.set(w.now() + 18 * MIN)
    assert.equal((await w.pass())['912'].outcome, outcome, name)
    assert.equal(w.restarts.length, outcome === 'restarted' ? 1 : 0, name)
    if (outcome === 'limited') {
      assert.equal(w.watch('912').loginProofOff, undefined, `${name}: nothing is written off`)
      assert.equal(w.watch('912').limitRestart, undefined, `${name}: no try is spent`)
    }
  }
})

test('the first look after the refusal has only a read of the login from before it: the Helper waits for a read of its own time, writes nothing, and makes the put off restart at the look that has one', async () => {
  const w = sameLimitAnswers()
  const beganAt = w.now()
  assert.match((await w.pass())['912'].held, /Claude Code leaves HOAI out/)
  // As the real reader answers a look: with its last read, here one that began before the refusal.
  let readAt = beganAt - MIN
  w.ctx.readAccount = Object.assign(() => ({ ok: true, token: seatToken('B'), readAt }), {
    before: (_input: unknown, atMs: number) => ({ readAt: atMs - MIN, account: seatToken('B') }),
    after: (_input: unknown, atMs: number) => ({ readAt: atMs + 30_000, account: seatToken('B') }),
  })
  w.set(beganAt + 18 * MIN)
  assert.equal((await w.pass())['912'].outcome, 'limited')
  assert.deepEqual(w.restarts, [], 'a read from before the refusal says nothing of now')
  assert.equal(w.watch('912').loginProofOff, undefined, 'nothing is written off')
  assert.equal(w.watch('912').limitRestart, undefined, 'no try is spent')
  assert.ok(w.logs.some((line) => /no other login is read now \(before_limit\); not restarted, and nothing is written off$/.test(line)), w.logs.join('\n'))
  w.set(w.now() + MIN)
  readAt = w.now()
  assert.equal((await w.pass())['912'].outcome, 'restarted')
  assert.equal(w.restarts.length, 1)
})

test('the owner stays on the login that was at its limit: the Helper says once why it does not restart, not at every look until the reset, and a switch to another login later is still restarted', async () => {
  const w = sameLimitAnswers()
  assert.match((await w.pass())['912'].held, /Claude Code leaves HOAI out/)
  // What an earlier Enter left behind, in the same words, says nothing of this one.
  const file = JSON.parse(w.fs.readFile(WATCH)!)
  file.agents['912'].lastEnterNoRestart = { at: new Date(LIMIT_AT - 60 * MIN).toISOString(), why: 'the_same_login' }
  w.fs.writeFile(WATCH, JSON.stringify(file))
  readsAfterTheRefusal(w, () => 'A')
  w.set(w.now() + 18 * MIN)
  for (let look = 0; look < 4; look++) {
    assert.equal((await w.pass())['912'].outcome, 'limited', `look ${look}`)
    w.set(w.now() + MIN)
  }
  const said = w.logs.filter((line) => /no other login is read now \(the_same_login\)/.test(line))
  assert.equal(said.length, 1, `said once in four looks:\n${w.logs.join('\n')}`)
  assert.deepEqual(w.restarts, [])
  assert.equal(w.watch('912').loginProofOff, undefined, 'nothing is written off')
  assert.equal(w.watch('912').limitRestart, undefined, 'no try is spent')
  readsAfterTheRefusal(w, () => 'B')
  assert.equal((await w.pass())['912'].outcome, 'restarted')
  assert.equal(w.restarts.length, 1)
})

test('the Helper read the login change itself, and by the time the put off restart can be made its read of the login fails: nothing is restarted on a read that fails, nothing is written off, and the restart is made once another login is read', async () => {
  const w = sameLimitAnswers()
  assert.match((await w.pass())['912'].held, /Claude Code leaves HOAI out/)
  assert.equal(w.watch('912').lastEnterOwnRead, true, 'that Enter was pressed on reads of the Helper\'s own')
  const works = w.ctx.readAccount
  w.ctx.readAccount = Object.assign(() => ({ ok: false, why: 'failed' }), { before: works.before, after: works.after })
  w.set(w.now() + 18 * MIN)
  assert.equal((await w.pass())['912'].outcome, 'limited')
  assert.deepEqual(w.restarts, [], 'a read that fails proves no other login')
  assert.equal(w.watch('912').loginProofOff, undefined, 'nothing is written off')
  assert.equal(w.watch('912').limitRestart, undefined, 'no try is spent')
  assert.ok(w.logs.some((line) => /no other login is read now \(failed\); not restarted, and nothing is written off$/.test(line)), w.logs.join('\n'))
  readsAfterTheRefusal(w, () => 'B')
  w.set(w.now() + MIN)
  assert.equal((await w.pass())['912'].outcome, 'restarted')
  assert.equal(w.restarts.length, 1)
})

// -- a restart that was put off, checked once more (checker round 10) ----------------------------------------------

const KEEPALIVE = `${HOME}/.bgos-agent/watcher/keepalive-state.json`
const LIVE_MARKER = `${HOME}/.bgos-plugin-state/912/channel-live.json`
/** The Enter goes out on the agent daemon's word (the Helper's own read fails), the same limit answers it, and Claude Code's note holds the restart. */
async function heldOnTheDaemonsWord(seen: boolean, reads: () => { ok: false; why: string } = () => ({ ok: false, why: 'failed' })) {
  const w: World = world(['912'], { seen, screen: () => limitScreen('week-picker-near'), restart: restartAsTheAuthority(() => w) })
  w.ctx.readAccount = reads
  w.fs.writeFile(`${HOME}/.claude.json`, account(2))
  daemonSaw(w, '912', 1, LIMIT_AT + 20_000)
  leftOut(w.fs, w.now() - MIN, true)
  let refused = false
  w.onSleep.push((nowMs) => {
    if (w.entered['912'] === 1 && !refused) {
      refused = true
      write(w.fs, '912', nowMs, limitRecord(nowMs))
    }
  })
  assert.match((await w.pass())['912'].held, /Claude Code leaves HOAI out/)
  assert.equal(w.watch('912').lastEnterOwnRead, false)
  return w
}

test('the Enter went out on the agent daemon\'s word and its restart was put off: it is made only while the account file names another login than the one the daemon saw at the stop, also where the Helper never knew that login', async () => {
  const cases: Array<[string, string, number]> = [['the other login is still signed in', account(2), 1], ['a third login is signed in', account(3), 1], ['back on the login at its limit', account(1), 0], ['signed out', '{}', 0], ['the account file is being written', '{"oauthAcc', 0]]
  for (const seen of [false, true]) {
    for (const [then, file, restarts] of cases) {
      const name = `${seen ? 'the Helper knew the login at the limit' : 'the Helper never knew the login at the limit'}, ${then}`
      const w = await heldOnTheDaemonsWord(seen)
      // The daemon may write its record again after a later refusal, for the login in use by then: what it said at the stop is kept with the Enter.
      daemonSaw(w, '912', 2, w.now())
      w.set(w.now() + 18 * MIN)
      w.fs.writeFile(`${HOME}/.claude.json`, file)
      const out = (await w.pass())['912']
      assert.equal(w.restarts.length, restarts, name)
      if (restarts === 1) {
        assert.equal(out.outcome, 'restarted', name)
        continue
      }
      assert.equal(out.outcome, 'limited', name)
      assert.equal(w.watch('912').loginProofOff, undefined, `${name}: nothing is written off`)
      assert.equal(w.watch('912').limitRestart, undefined, `${name}: no try is spent`)
      assert.equal(w.notice('912'), null, `${name}: the owner is told nothing`)
      // The other login is signed in again: the restart that was put off is made.
      w.fs.writeFile(`${HOME}/.claude.json`, account(2))
      w.set(w.now() + 4 * MIN)
      assert.equal((await w.pass())['912'].outcome, 'restarted', name)
      assert.equal(w.restarts.length, 1, name)
      assert.equal(w.entered['912'], 1, `${name}: one Enter in all`)
    }
  }
})

test('what is kept of the daemon\'s word with an Enter is a one way name of its own, kept with that Enter only, and it goes when the agent works again', async () => {
  const w = await heldOnTheDaemonsWord(false)
  assert.match(w.watch('912').lastEnterLogin, /^stop:[0-9a-f]{32}$/)
  assert.ok(!w.fs.readFile(WATCH)!.includes(loginTokenOf(account(1))!.split(':')[1]!), 'not the daemon\'s own name of that login')
  assert.equal(w.watch('912').lastEnterAccount ?? null, null, 'and no login of the Helper\'s own: it never knew one')
  // An Enter on the Helper's own reads keeps the login it read at the stop, and nothing of the daemon's, also not from an Enter before it.
  const own = sameLimitAnswers()
  const earlier = JSON.parse(own.fs.readFile(WATCH)!)
  earlier.agents['912'].lastEnterLogin = `stop:${'0'.repeat(32)}`
  own.fs.writeFile(WATCH, JSON.stringify(earlier))
  await own.pass()
  assert.deepEqual([own.watch('912').lastEnterAccount, own.watch('912').lastEnterLogin ?? null], [seatToken('A'), null])
  // The Enter frees the agent: nothing of it is kept.
  const freed = world(['912'], { seen: false, screen: () => limitScreen('week-picker-near') })
  freed.ctx.readAccount = () => ({ ok: false, why: 'failed' })
  freed.fs.writeFile(`${HOME}/.claude.json`, account(2))
  daemonSaw(freed, '912', 1, LIMIT_AT + 20_000)
  freed.onSleep.push((nowMs) => void (freed.entered['912'] === 1 && write(freed.fs, '912', nowMs, turn(nowMs))))
  assert.equal((await freed.pass())['912'].outcome, 'freed')
  assert.deepEqual([freed.watch('912').lastEnterLogin ?? null, freed.watch('912').lastEnterAccount ?? null], [null, null])
})

test('the Helper\'s reader gives the answer of the look before while a new read runs: a restart that was put off waits for a read begun at this very look, and is not made back on the login at its limit or signed out', async () => {
  const cases: Array<[string, string | null, number]> = [['the other login is still signed in', 'B', 1], ['back on the login at its limit', 'A', 0], ['signed out', null, 0]]
  for (const [name, then, restarts] of cases) {
    const w = sameLimitAnswers()
    const beganAt = w.now()
    assert.match((await w.pass())['912'].held, /Claude Code leaves HOAI out/, name)
    // From here on the Helper's own reader, over a status read that says who is signed in at the moment it runs.
    let login: string | null = 'B'
    let reads = 0
    const reader = createStatusReader({
      now: w.now,
      read: async () => {
        reads += 1
        return { read: true, signedIn: login !== null, account: login === null ? null : seatToken(login) }
      },
    })
    w.ctx.readAccount = peekAccount(reader)
    const look = async (atMs: number) => {
      w.set(atMs)
      const out = (await w.pass())['912']
      for (let i = 0; i < 3; i++) await new Promise((done) => setImmediate(done))
      return out
    }
    assert.match((await look(beganAt + 12 * MIN + 20_000)).held, /Claude Code leaves HOAI out/, `${name}: the first read has not answered yet, which is no answer either way: the note is asked first, and it stands`)
    assert.match((await look(beganAt + 13 * MIN + 30_000)).held, /Claude Code leaves HOAI out/, `${name}: B is read, and the note still stands`)
    // The owner changes the login 20 s later. The note ends at 14 min; the next look comes 65 s after the last one, so
    // the reader starts a new read and has only the one from the look before to give at once.
    login = then
    const readsBefore = reads
    const out = await look(beganAt + 14 * MIN + 35_000)
    assert.equal(reads, readsBefore + 1, `${name}: one read begun at this look`)
    assert.equal(w.restarts.length, restarts, name)
    if (restarts === 1) {
      assert.equal(out.outcome, 'restarted', name)
      continue
    }
    assert.equal(out.outcome, 'limited', name)
    assert.equal(w.watch('912').loginProofOff, undefined, `${name}: nothing is written off`)
    assert.equal(w.watch('912').limitRestart, undefined, `${name}: no try is spent`)
    assert.ok(w.logs.some((line) => new RegExp(`no other login is read now \\(${then === null ? 'signed_out' : 'the_same_login'}\\); not restarted, and nothing is written off$`).test(line)), w.logs.join('\n'))
    // The other login again: read at the look after, and the restart is made.
    login = 'B'
    await look(w.now() + 75_000)
    await look(w.now() + 75_000)
    assert.equal(w.restarts.length, 1, name)
    assert.equal(w.entered['912'], 1, `${name}: one Enter in all`)
  }
})

test('a Claude Code too old to say who is signed in reads as signed out at every look: where the Helper never knew a login its reader has no say after an Enter on the daemon\'s word, and the account file decides', async () => {
  const cases: Array<[string, string, string, number]> = [
    ['the other login is still signed in', 'signed_out', account(2), 1],
    ['the other login is still signed in, and the read has no answer yet', 'pending', account(2), 1],
    ['the other login is still signed in, and the read names no account', 'no_account', account(2), 1],
    ['back on the login at its limit', 'signed_out', account(1), 0],
    ['signed out, by the account file too', 'signed_out', '{}', 0],
  ]
  for (const [name, why, file, restarts] of cases) {
    // lib/helper-account-watcher.mjs signedIn: a version too old for a safe status read answers "signed out", whoever is signed in.
    const w = await heldOnTheDaemonsWord(false, () => ({ ok: false, why }))
    assert.equal(w.watch('912').lastEnterAccount ?? null, null, `${name}: the Helper never knew a login`)
    w.set(w.now() + 18 * MIN)
    w.fs.writeFile(`${HOME}/.claude.json`, file)
    const out = (await w.pass())['912']
    assert.equal(w.restarts.length, restarts, name)
    assert.equal(out.outcome, restarts === 1 ? 'restarted' : 'limited', name)
    assert.equal(w.entered['912'], 1, `${name}: one Enter in all`)
  }
})

test('the daemon writes its record again while the Helper looks: the login kept with the Enter is the one that Enter was decided on, so its put off restart is still made', async () => {
  const w: World = world(['912'], { seen: false, screen: () => limitScreen('week-picker-near'), restart: restartAsTheAuthority(() => w) })
  w.ctx.readAccount = () => ({ ok: false, why: 'failed' })
  w.fs.writeFile(`${HOME}/.claude.json`, account(2))
  daemonSaw(w, '912', 1, LIMIT_AT + 20_000)
  leftOut(w.fs, w.now() - MIN, true)
  // Right after the Helper's first read of that record the daemon writes it again, for the login in use by then.
  const wake = `${dir('912')}/limit-wake/limit-wake.json`
  const readFile = w.fs.readFile.bind(w.fs)
  let reads = 0
  w.fs.readFile = (path: string) => {
    const text = readFile(path)
    if (path === wake && text !== null && ++reads === 1) daemonSaw(w, '912', 2, w.now())
    return text
  }
  let refused = false
  w.onSleep.push((nowMs) => {
    if (w.entered['912'] === 1 && !refused) {
      refused = true
      write(w.fs, '912', nowMs, limitRecord(nowMs))
    }
  })
  assert.match((await w.pass())['912'].held, /Claude Code leaves HOAI out/)
  assert.ok(reads >= 1, 'the record was read')
  w.set(w.now() + 18 * MIN)
  assert.equal((await w.pass())['912'].outcome, 'restarted', 'the other login is still signed in')
  assert.equal(w.restarts.length, 1)
  assert.equal(w.entered['912'], 1, 'one Enter in all')
})

test('a message reaches the agent while the Helper waits for its read of the login: what was asked before that read is asked again, and nothing is restarted over a turn', async () => {
  const w = sameLimitAnswers()
  const beganAt = w.now()
  assert.match((await w.pass())['912'].held, /Claude Code leaves HOAI out/)
  let turnBegins = false
  const reader = createStatusReader({
    now: w.now,
    read: async () => {
      // The read takes its seconds, and a turn begins in them: after everything this look asked before it waits.
      await new Promise((done) => setImmediate(done))
      if (turnBegins) daemonSays(w, '912', { turnInFlight: true, lastActivityAt: iso(w.now()) })
      return { read: true, signedIn: true, account: seatToken('B') }
    },
  })
  w.ctx.readAccount = peekAccount(reader)
  const look = async (atMs: number) => {
    w.set(atMs)
    const out = (await w.pass())['912']
    for (let i = 0; i < 3; i++) await new Promise((done) => setImmediate(done))
    return out
  }
  assert.match((await look(beganAt + 12 * MIN + 20_000)).held, /Claude Code leaves HOAI out/, 'the first read has not answered yet, which is no answer either way: the note is asked first, and it stands')
  assert.match((await look(beganAt + 13 * MIN + 30_000)).held, /Claude Code leaves HOAI out/, 'B is read, and the note still stands')
  turnBegins = true
  const out = await look(beganAt + 14 * MIN + 35_000)
  assert.equal(out.outcome, 'restart_due')
  assert.deepEqual(w.restarts, [], 'no restart over a turn that began during the read')
  assert.equal(w.watch('912').loginProofOff, undefined, 'nothing is written off')
  assert.equal(w.watch('912').limitRestart, undefined, 'no try is spent')
  // That turn was refused in its turn or came to nothing, and the session is quiet again: the restart is made.
  turnBegins = false
  daemonSays(w, '912')
  await look(w.now() + 75_000)
  await look(w.now() + 75_000)
  assert.equal(w.restarts.length, 1)
  assert.equal(w.entered['912'], 1, 'one Enter in all')
})

test('an update restarted the agent after that refusal and its new connector is live: the refusal is retired as after the owner\'s Restart', async () => {
  const w = await heldRestart('refused')
  w.set(w.now() + 20 * MIN)
  restartedByItsOwner(w, w.now() - 4 * MIN, 'new', 'lastUpdateRestartAt')
  assert.deepEqual([(await w.pass())['912'].outcome, w.restarts.length], ['none', 0])
})

/** The agent was restarted at `restartedAt` by its owner; `live`: its new connector booted after that and has answered since. */
function restartedByItsOwner(w: World, restartedAt: number, live: 'new' | 'old' | 'none', stamp: 'lastRestartAt' | 'lastUpdateRestartAt' = 'lastRestartAt') {
  w.fs.writeFile(KEEPALIVE, JSON.stringify({ schemaVersion: 1, enabled: true, agents: { 912: { state: 'restarted', reason: 'owner_restart', [stamp]: iso(restartedAt) } } }))
  daemonSays(w, '912')
  if (live === 'new') w.fs.writeFile(LIVE_MARKER, JSON.stringify({ firstLiveAt: iso(restartedAt + 500), lastLiveAt: iso(w.now() - 1000), bootedAt: iso(restartedAt) }))
  // The old session's connector may still answer while it is taken down: its boot time is from before the restart.
  if (live === 'old') w.fs.writeFile(LIVE_MARKER, JSON.stringify({ firstLiveAt: iso(restartedAt - 60 * MIN), lastLiveAt: iso(restartedAt + 500), bootedAt: iso(restartedAt - 60 * MIN) }))
}
/** A restart on the new login that Claude Code's note holds: after an Enter the same limit answered, or with the pointer off the safe choice. */
async function heldRestart(path: 'refused' | 'picker') {
  const w: World = path === 'refused' ? sameLimitAnswers() : world(['912'], { screen: pointerMoved, restart: restartAsTheAuthority(() => w) })
  if (path === 'picker') leftOut(w.fs, w.now() - MIN, true)
  assert.match((await w.pass())['912'].held, /Claude Code leaves HOAI out/, path)
  return w
}

test('the agent was restarted after that refusal and its new connector is live: the refusal was the old session\'s, so the Helper presses and restarts nothing for it, a moment after that restart or an hour', async () => {
  for (const path of ['refused', 'picker'] as const) {
    for (const since of [4000, 4 * MIN]) {
      const name = `${path}, restarted ${since / 1000} s ago`
      const w = await heldRestart(path)
      assert.equal(rowOf(w, '912').liveMarkerPath, LIVE_MARKER)
      w.set(w.now() + 20 * MIN)
      restartedByItsOwner(w, w.now() - since, 'new')
      const out = (await w.pass())['912']
      assert.deepEqual([out.outcome, out.reason], ['none', 'restarted_since'], name)
      // A check up that planned the limit step says so in plain words.
      assert.deepEqual(freeLimitResult(out), { step: 'skip', outcome: 'skipped', detail: 'Nothing pressed: it was restarted after Claude last refused it, and it is connected again. Send it a message to see it work.' }, name)
      assert.deepEqual([w.watch('912').loginProofOff, w.watch('912').limitRestart], [undefined, undefined], `${name}: nothing written off, no try spent`)
      const record = JSON.stringify(w.watch('912'))
      for (let look = 0; look < 48; look++) {
        w.set(w.now() + 75_000)
        daemonSays(w, '912')
        assert.equal((await w.pass())['912'].outcome, 'none', `${name}, look ${look}`)
      }
      assert.deepEqual(w.restarts, [], `${name}: no restart of a session that is up`)
      assert.equal(w.entered['912'] ?? 0, path === 'refused' ? 1 : 0, `${name}: no key`)
      assert.equal(JSON.stringify(w.watch('912')), record, `${name}: the record stays as it is`)
      assert.equal(w.notice('912'), null, `${name}: the owner is told nothing`)
      assert.equal(w.logs.filter((line) => /it was restarted since that refusal and its connector is live/.test(line)).length, 1, `${name}: said once:\n${w.logs.join('\n')}`)
      // The new session is refused in its turn: that is a refusal of its own, and the Helper's rules hold for it again.
      w.set(w.now() + MIN)
      write(w.fs, '912', w.now(), limitRecord(w.now()))
      w.set(w.now() + 10 * MIN)
      daemonSays(w, '912')
      assert.notEqual((await w.pass())['912'].outcome, 'none', `${name}: a refusal after that restart is looked at`)
    }
  }
})

test('a restart nobody proved: with no connector live since it, or only the old session\'s, the refusal stands, and the Helper restarts the agent once the three minutes of that start are over', async () => {
  for (const path of ['refused', 'picker'] as const) {
    for (const live of ['none', 'old'] as const) {
      const name = `${path}, ${live === 'none' ? 'no connector answered' : 'only the old connector answered'}`
      const w = await heldRestart(path)
      w.set(w.now() + 20 * MIN)
      restartedByItsOwner(w, w.now() - 4000, live)
      const out = (await w.pass())['912']
      assert.equal(out.outcome, 'restart_due', name)
      assert.equal(out.held, undefined, `${name}: it waits for the session that was just started`)
      assert.match(freeLimitResult(out).detail, /^The login changed, but it was restarted a moment ago and may still be starting \(.+\); nothing was restarted on top of that\.$/, name)
      assert.deepEqual(w.restarts, [], `${name}: none on top of a restart made four seconds ago`)
      assert.equal(w.watch('912').limitRestart, undefined, `${name}: no try is spent`)
      assert.equal(w.notice('912'), null, `${name}: the owner is told nothing`)
      w.set(w.now() + 3 * MIN)
      daemonSays(w, '912')
      assert.equal((await w.pass())['912'].outcome, 'restarted', name)
      assert.equal(w.restarts.length, 1, name)
    }
  }
})

test('Claude Code\'s note comes up, or a check up runs out of time, right after the try of a restart was written down, with the login proof written off for it: both are taken back, no try is spent, the owner is not told to wait for the reset, and a later look makes the restart', async () => {
  for (const mode of ['the note comes up at the look of the Enter', 'the note comes up at a later look', 'the check up runs out of time'] as const) {
    const later = mode === 'the note comes up at a later look'
    const outOfTime = mode === 'the check up runs out of time'
    const w = sameLimitAnswers({ afterMs: outOfTime ? 40_000 : 1000, note: later })
    if (later) {
      assert.match((await w.pass())['912'].held, /Claude Code leaves HOAI out/, mode)
      w.set(w.now() + 16 * MIN)
    }
    const beganAt = w.now()
    // The moment the try is on disk, with the login proof it writes off.
    let came = false
    const rename = w.fs.rename
    w.fs.rename = (from: string, to: string) => {
      rename(from, to)
      if (came || to !== WATCH || !w.watch('912')?.loginProofOff) return
      came = true
      if (outOfTime) w.set(beganAt + 42_500)
      else leftOut(w.fs, w.now(), true)
    }
    // A check up has 75 s, less 3 s for its report: the refusal comes with 32 s of that left, and the write takes it under 30.
    const out = outOfTime ? await freeLimitFor(rowOf(w, '912'), w.ctx, { asked: true, deadlineAt: beganAt + 72_000 }) : (await w.pass())['912']
    assert.ok(came, mode)
    assert.equal(out.outcome, 'restart_due', mode)
    if (outOfTime) assert.equal(out.late, true, mode)
    else assert.match(out.held, /Claude Code leaves HOAI out for about 15 more minutes/, mode)
    assert.equal(typeof out.pressedAtMs, later ? 'undefined' : 'number', `${mode}: an Enter of this look is named, one of an earlier look is not`)
    assert.equal(w.watch('912').loginProofOff, undefined, `${mode}: the login proof is put back`)
    assert.equal(w.watch('912').limitRestart, undefined, `${mode}: no try is spent`)
    assert.deepEqual(w.restarts, [], mode)
    assert.equal(w.notice('912'), null, `${mode}: the owner is not told that only the reset counts now`)
    assert.ok(w.logs.some((line) => /limit-watch 912: the login changed and the same limit answered its Enter, but .*; not restarted now, and its try is taken back$/.test(line)), w.logs.join('\n'))
    w.set(w.now() + 17 * MIN)
    assert.equal((await w.pass())['912'].outcome, 'restarted', mode)
    assert.equal(w.restarts.length, 1, mode)
    assert.equal(w.entered['912'], 1, `${mode}: one Enter in all`)
  }
})

test('the record cannot be written back when the note comes up after the try was written down: nothing goes out and that one try counts, but the login proof does not go with it, so the two tries left are made', async () => {
  // Claude's clock is a second ahead of the Helper's: by its times the refusal came after the try that was made for it.
  for (const connector of [false, true]) {
    const w = sameLimitAnswers({ afterMs: 1000, note: false })
    let off = false
    let later = Number.POSITIVE_INFINITY
    const rename = w.fs.rename
    w.fs.rename = (from: string, to: string) => {
      if (off && w.now() < later && to === WATCH) throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
      rename(from, to)
      if (off || to !== WATCH || !w.watch('912')?.loginProofOff) return
      off = true
      leftOut(w.fs, w.now(), true)
    }
    const out = (await w.pass())['912']
    assert.equal(out.outcome, 'restart_due')
    assert.match(out.held, /Claude Code leaves HOAI out/)
    assert.deepEqual([w.watch('912').limitRestart.tries, w.watch('912').loginProofOff.afterTry], [1, w.watch('912').limitRestart.at], 'the try stands, and the proof is off only once it is known to have gone out')
    assert.deepEqual([w.restarts, w.notice('912')], [[], null])
    later = w.now()
    w.set(w.now() + 31 * MIN)
    // One came up since, and nothing was refused since: that refusal is not its answer.
    if (connector) w.fs.writeFile(`${rowOf(w, '912').credentialsPath}.lock`, JSON.stringify({ pid: 78, heartbeatAt: w.now(), bootedAt: w.now() - 20 * MIN }))
    assert.equal((await w.pass())['912'].outcome, 'restarted')
    assert.deepEqual([w.restarts.length, w.watch('912').limitRestart.tries, w.entered['912']], [1, 2, 1])
  }
})

// -- the check up ----------------------------------------------------------------------------------------------

test('the check up is told a restart can free this agent when the login changed, and only then', async () => {
  const rowOf = (w: World) => listAgents({ home: HOME, env: {}, platform: 'linux', fs: w.fs, pidAlive: w.ctx.pidAlive, execSync: w.ctx.execSync, now: w.now(), uid: 501 }).find((a: any) => a.assistantId === '912')!
  const w = world(['912'], { over: { tmuxPath: null } })
  assert.equal((limitFreeObservation(rowOf(w), w.ctx) as any).canRestart, true)
  assert.equal((limitFreeObservation(rowOf(w), { ...w.ctx, restart: undefined }) as any).canRestart, false)
  w.set(RESETS_AT + 2 * MIN)
  assert.equal((limitFreeObservation(rowOf(w), w.ctx) as any).canRestart, false)
})

// -- round 12 (checker A on 637a201f70) --------------------------------------------------------------------------------

type Then = 'B' | 'A' | 'C' | 'signed_out' | 'failed'
/** Who is signed in when a restart is asked for, how many restarts that makes, and the owner's words where it makes none. */
const THEN: Array<[string, Then, number, string]> = [
  ['the other login is still signed in', 'B', 1, ''],
  ['back on the login at its limit', 'A', 0, 'The Claude login that hit the limit is the one signed in right now, so it was not restarted. Sign in to another Claude login and tap Restart, or wait for the limit to reset.'],
  ['signed out', 'signed_out', 0, 'Nobody is signed in to Claude on this computer right now, so it was not restarted. Sign in and tap Restart.'],
  ['the status read fails', 'failed', 0, 'The Helper could not read which Claude login is signed in right now, so it did not restart it. Tap Restart if it is still stopped in a few minutes.'],
]
/** The Helper's own reader, over a status read that says who is signed in at the moment it runs. */
function readerOver(w: World, login: () => Then) {
  let reads = 0
  const reader = createStatusReader({
    now: w.now,
    read: async () => {
      reads += 1
      const who = login()
      return { read: who !== 'failed', signedIn: who !== 'signed_out', account: who === 'failed' || who === 'signed_out' ? null : seatToken(who) }
    },
  })
  w.ctx.readAccount = peekAccount(reader)
  return { reads: () => reads }
}
/** One look, and time for a read it started to answer before the next one. */
async function lookAt(w: World, atMs: number) {
  w.set(atMs)
  const out = (await w.pass())['912']
  for (let i = 0; i < 3; i++) await new Promise((done) => setImmediate(done))
  return out
}

test('round 12: a restart held with the pointer off the safe choice, or with a screen that cannot be read, is made on a read of the login begun at that very look: the reader\'s last answer is a minute old by then, and back on the limited login, signed out or with no answer nothing is restarted and no try is spent', async () => {
  for (const path of ['picker', 'blank'] as const) {
    for (const [then, login, restarts] of THEN) {
      const name = `${path}, ${then}`
      const w: World = world(['912'], { screen: path === 'picker' ? pointerMoved : () => ({ code: 1 }), restart: restartAsTheAuthority(() => w) })
      const beganAt = w.now()
      leftOut(w.fs, beganAt, true)
      if (path === 'blank') {
        // A screen that cannot be read may belong to a session that comes back by itself: its three minutes first.
        assert.equal((await w.pass())['912'].outcome, 'restart_due', name)
        w.set(beganAt + 6 * MIN)
      }
      assert.match((await w.pass())['912'].held, /Claude Code leaves HOAI out/, name)
      let signedIn: Then = 'B'
      const reader = readerOver(w, () => signedIn)
      assert.equal((await lookAt(w, beganAt + 13 * MIN + 30_000)).outcome, 'limited', `${name}: the first read has not answered yet`)
      assert.match((await lookAt(w, beganAt + 14 * MIN + 30_000)).held, /Claude Code leaves HOAI out/, `${name}: B is read, and the note still stands`)
      // The owner changes the login 20 s later. The note ends at 15 min; the next look comes 65 s after the last one, so
      // the reader starts a new read and has only the answer of the look before to give at once.
      signedIn = login
      const readsBefore = reader.reads()
      const out = await lookAt(w, beganAt + 15 * MIN + 35_000)
      assert.equal(reader.reads(), readsBefore + 1, `${name}: one read begun at this look`)
      assert.equal(w.restarts.length, restarts, name)
      if (restarts === 1) {
        assert.equal(out.outcome, 'restarted', name)
        continue
      }
      assert.equal(out.outcome, 'limited', name)
      assert.equal(w.watch('912').limitRestart, undefined, `${name}: no try is spent`)
      assert.equal(w.watch('912').loginProofOff, undefined, `${name}: nothing is written off`)
      assert.equal(w.notice('912'), null, `${name}: the owner is told nothing`)
      // The other login again: the restart is made, once.
      signedIn = 'B'
      for (let i = 0; i < 4; i++) await lookAt(w, w.now() + 75_000)
      assert.equal(w.restarts.length, 1, `${name}: made once B is signed in again`)
    }
  }
})

test('round 12: somebody restarts the agent, or a message reaches it, while the Helper waits for that read: what was asked before the read is asked again, and nothing is restarted on top', async () => {
  for (const path of ['picker', 'blank'] as const) {
    const w: World = world(['912'], { screen: path === 'picker' ? pointerMoved : () => ({ code: 1 }), restart: restartAsTheAuthority(() => w) })
    const beganAt = w.now()
    leftOut(w.fs, beganAt, true)
    if (path === 'blank') {
      await w.pass()
      w.set(beganAt + 6 * MIN)
    }
    assert.match((await w.pass())['912'].held, /Claude Code leaves HOAI out/, path)
    let meanwhile = false
    const reader = createStatusReader({
      now: w.now,
      read: async () => {
        // The read takes its seconds: after everything this look asked before it waits.
        await new Promise((done) => setImmediate(done))
        if (meanwhile && path === 'picker') w.fs.writeFile(KEEPALIVE, JSON.stringify({ schemaVersion: 1, enabled: true, agents: { 912: { state: 'restarted', reason: 'owner_restart', lastRestartAt: iso(w.now()) } } }))
        if (meanwhile && path === 'blank') daemonSays(w, '912', { turnInFlight: true, lastActivityAt: iso(w.now()) })
        return { read: true, signedIn: true, account: seatToken('B') }
      },
    })
    w.ctx.readAccount = peekAccount(reader)
    await lookAt(w, beganAt + 13 * MIN + 30_000)
    assert.match((await lookAt(w, beganAt + 14 * MIN + 30_000)).held, /Claude Code leaves HOAI out/, path)
    meanwhile = true
    const out = await lookAt(w, beganAt + 15 * MIN + 35_000)
    assert.equal(out.outcome, 'restart_due', path)
    assert.equal(out.starting, path === 'picker' ? true : undefined, path)
    assert.deepEqual(w.restarts, [], `${path}: no restart on top of what began during the read`)
    assert.equal(w.watch('912').limitRestart, undefined, `${path}: no try is spent`)
    // Still stopped once that is over: the restart is made.
    meanwhile = false
    daemonSays(w, '912')
    for (let i = 0; i < 4; i++) await lookAt(w, w.now() + 75_000)
    assert.equal(w.restarts.length, 1, path)
  }
})

test('round 12: the restart right after an Enter is made on a read of the login begun since that Enter: the Enter went out on the reader\'s last answer, and back on the limited login, signed out or with no answer nothing is restarted, no try is spent and the login proof is not written off', async () => {
  for (const mode of ['the same limit answers the Enter', 'the screen does not close'] as const) {
    for (const [then, login, restarts, words] of THEN) {
      const name = `${mode}, ${then}`
      const same = mode === 'the same limit answers the Enter'
      const w: World = same ? sameLimitAnswers({ note: false }) : world(['912'], { restart: restartAsTheAuthority(() => w) })
      const beganAt = w.now()
      let signedIn: Then = 'B'
      const reader = readerOver(w, () => signedIn)
      assert.equal((await lookAt(w, beganAt)).outcome, 'limited', `${name}: the first read has not answered yet`)
      // The owner changes the login a minute later, right before the next look: the reader gives that look B, its last answer.
      signedIn = login
      const out = await lookAt(w, beganAt + 65_000)
      assert.equal(w.entered['912'], 1, `${name}: the Enter went out on the last answer`)
      assert.ok(reader.reads() >= 2, `${name}: a read begun since the Enter`)
      assert.equal(w.restarts.length, restarts, name)
      if (restarts === 1) {
        assert.equal(out.outcome, 'restarted', name)
        continue
      }
      assert.equal(w.watch('912').limitRestart, undefined, `${name}: no try is spent`)
      assert.equal(w.watch('912').loginProofOff, undefined, `${name}: the login proof is not written off`)
      if (same) {
        assert.deepEqual([out.outcome, typeof out.pressedAtMs, typeof out.noLogin], ['restart_due', 'number', 'string'], name)
        assert.deepEqual(freeLimitResult(out), { step: 'skip', outcome: 'not_fixed', held: 'no_other_login', detail: `Not fixed yet: The Helper pressed Enter once. Claude still showed the limit. ${words}` }, name)
        assert.equal(w.notice('912'), null, `${name}: the owner is not told to wait for the reset`)
      } else {
        assert.equal(out.outcome, 'not_taken', name)
      }
      // The other login again: the restart is made, once, and no second Enter goes out.
      signedIn = 'B'
      for (let i = 0; i < 8; i++) await lookAt(w, w.now() + 75_000)
      assert.equal(w.restarts.length, 1, `${name}: made once B is signed in again`)
      assert.equal(w.entered['912'], 1, `${name}: one Enter in all`)
    }
  }
})

test('round 12: the Helper looks more than two minutes apart, so its reader never has an answer ready: a restart that was put off waits for the read begun at that look, and is made', async () => {
  for (const proof of ['the Helper\'s own reads', 'the daemon\'s word'] as const) {
    for (const everyMs of [75_000, 125_000]) {
      const name = `${proof}, a look every ${everyMs / 1000} s`
      const w = proof === 'the daemon\'s word' ? await heldOnTheDaemonsWord(true) : sameLimitAnswers()
      if (proof !== 'the daemon\'s word') assert.match((await w.pass())['912'].held, /Claude Code leaves HOAI out/, name)
      const reader = readerOver(w, () => 'B')
      w.set(w.now() + 16 * MIN)
      for (let i = 0; i < 4; i++) await lookAt(w, w.now() + everyMs)
      assert.equal(w.restarts.length, 1, name)
      assert.ok(reader.reads() >= 1, name)
      assert.equal(w.entered['912'], 1, `${name}: one Enter in all`)
    }
  }
})

test('round 12: the first try of a restart cannot be written down right after the login proof was written off: the proof is put back, nothing is restarted or told, and the next look makes the restart', async () => {
  for (const when of ['at a later look', 'at the look of the Enter'] as const) {
    const later = when === 'at a later look'
    const w = sameLimitAnswers({ note: later })
    if (later) {
      assert.match((await w.pass())['912'].held, /Claude Code leaves HOAI out/, when)
      w.set(w.now() + 18 * MIN)
    }
    const rename = w.fs.rename
    let refused = 0
    w.fs.rename = (from: string, to: string) => {
      if (refused === 0 && to === WATCH && JSON.parse(w.fs.readFile(from)!).agents['912']?.limitRestart) {
        refused += 1
        throw new Error('busy')
      }
      rename(from, to)
    }
    const out = (await w.pass())['912']
    assert.equal(refused, 1, when)
    assert.deepEqual(w.restarts, [], `${when}: no restart without its record`)
    assert.deepEqual([out.outcome, out.unsaved, typeof out.pressedAtMs], ['restart_due', true, later ? 'undefined' : 'number'], when)
    assert.equal(w.watch('912').loginProofOff, undefined, `${when}: the login proof is put back`)
    assert.equal(w.watch('912').limitRestart, undefined, `${when}: no try is spent`)
    assert.equal(w.notice('912'), null, `${when}: the owner is not told to wait for the reset`)
    assert.equal(
      freeLimitResult(out).detail,
      `Not fixed yet: ${later ? '' : 'The Helper pressed Enter once. Claude still showed the limit. '}The Helper could not save the restart request, so it was not restarted. Tap Restart, or wait a few minutes if the Helper keeps this agent running: it then restarts it by itself.`,
      when,
    )
    // A later look makes it, once the session is quiet: a message after that refusal may be running.
    let last: any = null
    for (let i = 0; i < 4 && w.restarts.length === 0; i++) {
      w.set(w.now() + 75_000)
      last = (await w.pass())['912']
    }
    assert.equal(last.outcome, 'restarted', when)
    assert.equal(w.restarts.length, 1, when)
    assert.equal(w.entered['912'], 1, `${when}: one Enter in all`)
  }
})

test('round 12: a connector that wrote its marker by itself at boot has not answered: a pairing from before the marker, or a marker that was lost, gets one silently, so the refusal stands until a reply is written after it', async () => {
  for (const path of ['refused', 'picker'] as const) {
    const w = await heldRestart(path)
    w.set(w.now() + 20 * MIN)
    const restartedAt = w.now() - 4 * MIN
    w.fs.writeFile(KEEPALIVE, JSON.stringify({ schemaVersion: 1, enabled: true, agents: { 912: { state: 'restarted', reason: 'owner_restart', lastRestartAt: iso(restartedAt) } } }))
    daemonSays(w, '912')
    // The connector's own boot write, with no marker there before (lib/boot-hello.ts, server.ts): both times are that moment's.
    const booted = iso(restartedAt + 1000)
    const backfill = nextLiveMarker(null, iso(restartedAt + 2000), booted)
    assert.equal(backfill.firstLiveAt, backfill.lastLiveAt)
    w.fs.writeFile(LIVE_MARKER, JSON.stringify(backfill))
    const out = (await w.pass())['912']
    assert.notEqual(out.reason, 'restarted_since', `${path}: nobody answered`)
    assert.equal(out.outcome, 'restarted', `${path}: the session is still stopped four minutes after that restart, so the Helper restarts it`)
    assert.equal(w.restarts.length, 1, path)
  }
  // A reply after that boot write is the session's own (a tool call), and it is written on top: the refusal is retired.
  const w = await heldRestart('picker')
  w.set(w.now() + 20 * MIN)
  const restartedAt = w.now() - 4 * MIN
  w.fs.writeFile(KEEPALIVE, JSON.stringify({ schemaVersion: 1, enabled: true, agents: { 912: { state: 'restarted', reason: 'owner_restart', lastRestartAt: iso(restartedAt) } } }))
  daemonSays(w, '912')
  const booted = iso(restartedAt + 1000)
  w.fs.writeFile(LIVE_MARKER, JSON.stringify(nextLiveMarker(nextLiveMarker(null, iso(restartedAt + 2000), booted), iso(restartedAt + 9000), booted)))
  const out = (await w.pass())['912']
  assert.deepEqual([out.outcome, out.reason], ['none', 'restarted_since'])
  assert.deepEqual(w.restarts, [])
})

/** Restarts as the keep-alive record holds them, and a connector of the agent that booted at `bootedAt` and answered since. */
function restartsOnRecord(w: World, record: Record<string, unknown>, bootedAt: number) {
  w.fs.writeFile(KEEPALIVE, JSON.stringify({ schemaVersion: 1, enabled: true, agents: { 912: record } }))
  daemonSays(w, '912')
  w.fs.writeFile(LIVE_MARKER, JSON.stringify({ firstLiveAt: iso(bootedAt + 500), lastLiveAt: iso(bootedAt + 15_000), bootedAt: iso(bootedAt) }))
}

test('round 12: a restart that failed moved no session: the old one is still at its limit screen, also when another connector of that agent answered since, so it is freed on the new login and at the reset', async () => {
  for (const [stamp, mark] of [['lastRestartAt', 'restartNotSentAt'], ['lastUpdateRestartAt', 'updateRestartNotSentAt']] as const) {
    for (const proof of ['the login change', 'the reset'] as const) {
      const name = `${stamp}, ${proof}`
      const w = world(['912'], { screen: () => limitScreen('week-picker-near') })
      if (proof === 'the reset') w.ctx.readAccount = () => ({ ok: true, token: seatToken('A'), readAt: w.now() })
      const failedAt = LIMIT_AT + 5 * MIN
      // The sweep has looked again since: the record's state has moved on, and the mark of the failure stays.
      restartsOnRecord(w, { state: 'waiting_idle', reason: 'busy', [stamp]: iso(failedAt), [mark]: iso(failedAt) }, failedAt + 5000)
      if (proof === 'the reset') w.set(RESETS_AT + 30 * MIN)
      const out = (await w.pass())['912']
      assert.notEqual(out.reason, 'restarted_since', name)
      assert.equal(w.entered['912'], 1, name)
    }
  }
  // A record from a Helper of before that mark: its state still says that the last restart failed.
  for (const reason of ['restart_failed:kickstart refused', 'reinstall_failed:x']) {
    const w = world(['912'], { screen: () => limitScreen('week-picker-near') })
    restartsOnRecord(w, { state: 'failed', reason, lastUpdateRestartAt: iso(LIMIT_AT + 5 * MIN) }, LIMIT_AT + 5 * MIN + 5000)
    await w.pass()
    assert.equal(w.entered['912'], 1, reason)
  }
  // One restart failed and one before it, also since that refusal, went out: that one's session is the one that answered.
  const w = world(['912'], { screen: () => limitScreen('week-picker-near') })
  const wentOut = LIMIT_AT + 5 * MIN
  restartsOnRecord(w, { state: 'failed', reason: 'restart_failed:x', lastRestartAt: iso(wentOut), lastUpdateRestartAt: iso(wentOut + 10 * MIN), updateRestartNotSentAt: iso(wentOut + 10 * MIN) }, wentOut + 5000)
  const out = (await w.pass())['912']
  assert.deepEqual([out.outcome, out.reason, w.entered['912'] ?? 0], ['none', 'restarted_since', 0])
})

test('round 12: the clock ran ahead at the last restart and was set back: times later than now prove nothing, so the agent is freed and no look waits two hours for a session that "just started"', async () => {
  const pressed = world(['912'], { screen: () => limitScreen('week-picker-near') })
  const ahead = pressed.now() + 2 * HOUR
  restartsOnRecord(pressed, { state: 'restarted', reason: 'owner_restart', lastRestartAt: iso(ahead) }, ahead + 5000)
  await pressed.pass()
  assert.equal(pressed.entered['912'], 1, 'the Enter goes out')

  // The restart's own time is right, only the connector's are ahead.
  const marker = world(['912'], { screen: () => limitScreen('week-picker-near') })
  restartsOnRecord(marker, { state: 'restarted', reason: 'owner_restart', lastRestartAt: iso(LIMIT_AT + MIN) }, marker.now() + 2 * HOUR)
  await marker.pass()
  assert.equal(marker.entered['912'], 1, 'a connector that answered later than now is no proof either')

  const w: World = world(['912'], { screen: pointerMoved, restart: restartAsTheAuthority(() => w) })
  restartsOnRecord(w, { state: 'restarted', reason: 'owner_restart', lastRestartAt: iso(w.now() + 2 * HOUR) }, w.now() + 2 * HOUR + 5000)
  assert.equal((await w.pass())['912'].outcome, 'restarted', 'the pointer is off the safe choice: restarted at once, not in two hours')
  assert.equal(w.restarts.length, 1)
})

test('round 12: looks less than a minute apart: the read of the look before still stands, and it is not enough for a restart that was held, which waits for one begun at this look', async () => {
  const w = sameLimitAnswers()
  assert.match((await w.pass())['912'].held, /Claude Code leaves HOAI out/)
  let signedIn: Then = 'B'
  const reader = readerOver(w, () => signedIn)
  leftOut(w.fs, w.now() + 5 * MIN, true)
  const last = w.now() + 20 * MIN
  assert.match((await lookAt(w, last - 50_000 - 2 * MIN)).held, /Claude Code leaves HOAI out/)
  assert.match((await lookAt(w, last - 50_000 - MIN)).held, /Claude Code leaves HOAI out/)
  leftOut(w.fs, last - 50_000 - 14 * MIN, true)
  assert.match((await lookAt(w, last - 50_000)).held, /Claude Code leaves HOAI out/)
  const readsBefore = reader.reads()
  signedIn = 'A'
  w.fs.rm(LEFT_OUT)
  await lookAt(w, last)
  assert.equal(reader.reads(), readsBefore + 1, 'a read begun at this look, though the last one is 50 s old')
  assert.deepEqual(w.restarts, [], 'the owner went back to the limited login in those 50 s')
})

// -- round 12, after the independent review --------------------------------------------------------------------------

/** The Helper's reader as it is, with something happening in the seconds each read takes, from `when` on. */
function readerWhile(w: World, happens: () => void) {
  let on = false
  const reader = createStatusReader({
    now: w.now,
    read: async () => {
      await new Promise((done) => setImmediate(done))
      if (on) happens()
      return { read: true, signedIn: true, account: seatToken('B') }
    },
  })
  w.ctx.readAccount = peekAccount(reader)
  return { from: () => void (on = true), stop: () => void (on = false) }
}

test('round 12: the session goes to work in the seconds the read of the login takes: with the pointer off the safe choice, a screen that did not close and a refusal of the Enter alike nothing is restarted over that turn, and no try is spent', async () => {
  for (const mode of ['unsafe picker', 'not closed', 'same limit'] as const) {
    const w: World = mode === 'same limit' ? sameLimitAnswers({ note: false }) : world(['912'], { screen: mode === 'unsafe picker' ? pointerMoved : () => limitScreen('week-picker-far'), restart: restartAsTheAuthority(() => w) })
    const beganAt = w.now()
    // Somebody answers the screen by hand, and a message that waited is taken up: Claude Code writes it down at once.
    const read = readerWhile(w, () => {
      const at = w.now()
      w.fs.writeFile(transcriptOf('912'), `${w.fs.readFile(transcriptOf('912'))!.trimEnd()}\n${prompt(at)}\n`)
      w.fs.touch(transcriptOf('912'), at + 1)
    })
    await lookAt(w, beganAt)
    read.from()
    const out = await lookAt(w, beganAt + 65_000)
    assert.equal(out.outcome, 'restart_due', mode)
    assert.deepEqual(w.restarts, [], `${mode}: no restart over a turn that began during the read`)
    assert.deepEqual([w.watch('912').limitRestart, w.watch('912').loginProofOff], [undefined, undefined], `${mode}: nothing spent`)
    if (mode === 'unsafe picker') continue
    assert.equal(freeLimitResult(out).detail, 'Pressed Enter once on its usage limit screen (usage is back); something happened in its window right after that and it may be at work now, so nothing was restarted.', mode)
  }
})

test('round 12: Claude Code\'s note comes up, or the check up runs out of time, in the seconds the read of the login takes: nothing is restarted, written off or spent, and the words name the wait', async () => {
  for (const mode of ['unsafe picker', 'same limit'] as const) {
    for (const what of ['the note', 'the time'] as const) {
      const name = `${mode}, ${what}`
      const w: World = mode === 'same limit' ? sameLimitAnswers({ note: false }) : world(['912'], { screen: pointerMoved, restart: restartAsTheAuthority(() => w) })
      const read = readerWhile(w, () => (what === 'the note' ? leftOut(w.fs, w.now(), true) : w.set(w.now() + 200_000)))
      await lookAt(w, w.now())
      read.from()
      w.set(w.now() + 65_000)
      const out = await freeLimitFor(rowOf(w, '912'), w.ctx, { asked: true, deadlineAt: w.now() + 180_000 })
      assert.deepEqual(w.restarts, [], name)
      assert.deepEqual([w.watch('912').limitRestart, w.watch('912').loginProofOff], [undefined, undefined], `${name}: nothing spent`)
      if (what === 'the note') assert.match(out.held ?? '', /Claude Code leaves HOAI out/, name)
      else if (mode === 'same limit') assert.equal(out.late, true, name)
    }
  }
})

test('round 12: the clock ran ahead at an update\'s restart and was set back, and its owner restarts the agent now: that restart counts as one made a moment ago, whatever the other time says', async () => {
  const w: World = world(['912'], { screen: pointerMoved, restart: restartAsTheAuthority(() => w) })
  w.fs.writeFile(KEEPALIVE, JSON.stringify({ schemaVersion: 1, enabled: true, agents: { 912: { state: 'restarted', reason: 'owner_restart', lastRestartAt: iso(w.now() - MIN), lastUpdateRestartAt: iso(w.now() + 2 * HOUR) } } }))
  const out = (await w.pass())['912']
  assert.deepEqual([out.outcome, out.starting], ['restart_due', true])
  assert.deepEqual(w.restarts, [], 'not on top of the owner\'s restart of a minute ago')
})

test('round 12: two restarts failed, an update\'s and a recovery\'s: each is marked by itself, so neither counts as one that brought a new session', async () => {
  const first = LIMIT_AT + 5 * MIN
  const w = world(['912'], { screen: () => limitScreen('week-picker-near') })
  restartsOnRecord(w, { state: 'failed', reason: 'restart_failed:x', lastUpdateRestartAt: iso(first), updateRestartNotSentAt: iso(first), lastRestartAt: iso(first + 10 * MIN), restartNotSentAt: iso(first + 10 * MIN) }, first + 5000)
  assert.notEqual((await w.pass())['912'].reason, 'restarted_since')
  assert.equal(w.entered['912'], 1)
})

test('round 12: a turn got through before the same limit answered the Enter: that refusal is written down with the Enter, so the restart waits for a login like any other and is made once it is there', async () => {
  for (const [then, login] of [['back on the login at its limit', 'A'], ['signed out', 'signed_out'], ['the status read fails', 'failed']] as Array<[string, Then]>) {
    const w: World = world(['912'], { screen: () => limitScreen('week-picker-near'), restart: restartAsTheAuthority(() => w) })
    let refused = false
    w.onSleep.push((nowMs) => {
      if (w.entered['912'] === 1 && !refused) {
        refused = true
        write(w.fs, '912', nowMs, turn(nowMs - 1000), limitRecord(nowMs))
      }
    })
    let signedIn: Then = 'B'
    readerOver(w, () => signedIn)
    const beganAt = w.now()
    await lookAt(w, beganAt)
    signedIn = login
    const out = await lookAt(w, beganAt + 65_000)
    assert.deepEqual([out.outcome, typeof out.noLogin, w.restarts.length], ['restart_due', 'string', 0], then)
    assert.deepEqual([w.watch('912').loginProofOff, w.watch('912').limitRestart], [undefined, undefined], `${then}: nothing written off, no try spent`)
    assert.equal(w.notice('912'), null, `${then}: the owner is not told to wait for the reset`)
    signedIn = 'B'
    for (let i = 0; i < 6; i++) await lookAt(w, w.now() + 75_000)
    assert.equal(w.restarts.length, 1, `${then}: made once B is signed in again`)
    assert.equal(w.entered['912'], 1, `${then}: one Enter in all`)
    // The episode over, nothing of that refusal stays for a later one.
    assert.equal(w.watch('912').loginProofOff === undefined ? w.watch('912').lastEnterRefusedAt : undefined, undefined, then)
  }
})

test('round 12: a check up with no Enter in it that finds no other login says which one it found and what helps, and counts it as not fixed yet; the log says it once', async () => {
  for (const [then, login, restarts, words] of THEN) {
    if (restarts) continue
    const w: World = world(['912'], { screen: pointerMoved, restart: restartAsTheAuthority(() => w) })
    let signedIn: Then = 'B'
    readerOver(w, () => signedIn)
    const beganAt = w.now()
    await lookAt(w, beganAt)
    signedIn = login
    w.set(beganAt + 65_000)
    const out = await freeLimitFor(rowOf(w, '912'), w.ctx, { asked: true })
    assert.equal(out.outcome, 'limited', then)
    assert.deepEqual(freeLimitResult(out), { step: 'skip', outcome: 'not_fixed', held: 'no_other_login', detail: `Not fixed yet: ${words}` }, then)
  }
  // On the daemon's word the same answer can stand at every look: one line for it, not one a minute.
  const w: World = world(['912'], { screen: pointerMoved, restart: restartAsTheAuthority(() => w) })
  w.ctx.readAccount = Object.assign(() => ({ ok: false, why: 'failed' }), { fresh: async () => ({ ok: false, why: 'signed_out' }) })
  w.fs.writeFile(`${HOME}/.claude.json`, account(2))
  daemonSaw(w, '912', 1, LIMIT_AT + 20_000)
  for (let i = 0; i < 6; i++) await lookAt(w, w.now() + 75_000)
  assert.deepEqual(w.restarts, [])
  assert.equal(w.logs.filter((line) => /no other login is read at this moment \(signed_out\)/.test(line)).length, 1, w.logs.join('\n'))
})

test('round 12: a read of the login begun during the two minutes after the Enter is not enough for the restart that follows it: the owner went back since', async () => {
  const w: World = world(['912'], { restart: restartAsTheAuthority(() => w) })
  const beganAt = w.now()
  let signedIn: Then = 'B'
  const reader = readerOver(w, () => signedIn)
  await lookAt(w, beganAt)
  // Another part of the Helper reads the login 90 s after the Enter, and the owner goes back to the limited login after that.
  const input = { env: w.ctx.env, home: HOME, configDir: null, platform: 'linux' }
  let asked = 0
  w.onSleep.push((nowMs) => {
    if (w.entered['912'] !== 1) return
    if (asked === 0 && nowMs >= beganAt + 65_000 + 90_000) {
      asked = nowMs
      void w.ctx.readAccount(input)
    } else if (asked > 0 && nowMs > asked) signedIn = 'A'
  })
  const out = await lookAt(w, beganAt + 65_000)
  assert.ok(asked > 0 && reader.reads() >= 3, `${reader.reads()} reads`)
  assert.equal(out.outcome, 'not_taken')
  assert.deepEqual(w.restarts, [], 'back on the login at its limit')
})

test('round 12: looks more than two minutes apart from the start: the change of login is seen without an answer at hand, so the Enter goes out and the agent is freed', async () => {
  for (const everyMs of [75_000, 125_000, 300_000]) {
    const name = `a look every ${everyMs / 1000} s`
    const w: World = world(['912'], { restart: restartAsTheAuthority(() => w) })
    const reader = readerOver(w, () => 'B')
    for (let i = 0; i < 4; i++) await lookAt(w, w.now() + everyMs)
    assert.equal(w.entered['912'], 1, name)
    assert.equal(w.restarts.length, 1, name)
    assert.ok(reader.reads() <= 12, `${name}: ${reader.reads()} reads`)
  }
  // The first look of all starts its read and waits for nothing: a look a minute is never held up by the CLI.
  const w: World = world(['912'], { restart: restartAsTheAuthority(() => w) })
  let answers: () => void = () => {}
  const reader = createStatusReader({ now: w.now, read: () => new Promise((done) => void (answers = () => done({ read: true, signedIn: true, account: seatToken('B') }))) })
  w.ctx.readAccount = peekAccount(reader)
  assert.equal((await w.pass())['912'].outcome, 'limited', 'answered at once, with that read still running')
  answers()
})

test('round 12: a turn got through before the same limit answered the Enter, the restart has to wait, and one more message is refused at that same reset: that is the same stop still, so the restart is made once another login is there', async () => {
  for (const when of ['a minute later', 'while the login is read']) {
    const w: World = world(['912'], { screen: () => limitScreen('week-picker-near'), restart: restartAsTheAuthority(() => w) })
    let refused = false
    w.onSleep.push((nowMs) => {
      if (w.entered['912'] === 1 && !refused) {
        refused = true
        write(w.fs, '912', nowMs, turn(nowMs - 1000), limitRecord(nowMs))
      }
    })
    const again = () => write(w.fs, '912', w.now() + 1, prompt(w.now()), limitRecord(w.now() + 1))
    let read: ReturnType<typeof readerWhile> | null = null
    let signedIn: Then = 'B'
    if (when === 'while the login is read') {
      read = readerWhile(w, () => {
        if (!refused) return
        read?.stop()
        w.set(w.now() + 1000)
        again()
      })
    } else readerOver(w, () => signedIn)
    const beganAt = w.now()
    await lookAt(w, beganAt)
    read?.from()
    if (!read) signedIn = 'A'
    const out = await lookAt(w, beganAt + 65_000)
    assert.deepEqual([out.outcome, w.restarts.length, w.watch('912').loginProofOff], ['restart_due', 0, undefined], when)
    if (!read) {
      w.set(w.now() + MIN)
      again()
    }
    signedIn = 'B'
    for (let i = 0; i < 12; i++) await lookAt(w, w.now() + 75_000)
    assert.equal(w.restarts.length, 1, `${when}: made`)
    assert.equal(w.entered['912'], 1, `${when}: one Enter in all`)
  }
})

test('round 12: the session begins to move while the login is read, and the refusal before that could not be written down: no restart over that turn, and the owner is told, since no later look would make it', async () => {
  const w: World = world(['912'], { screen: () => limitScreen('week-picker-near'), restart: restartAsTheAuthority(() => w) })
  let refused = false
  w.onSleep.push((nowMs) => {
    if (w.entered['912'] === 1 && !refused) {
      refused = true
      write(w.fs, '912', nowMs, turn(nowMs - 1000), limitRecord(nowMs))
    }
  })
  const rename = w.fs.rename
  w.fs.rename = (from: string, to: string) => {
    if (to === WATCH && JSON.parse(w.fs.readFile(from)!).agents['912']?.lastEnterRefusedAt) throw new Error('busy')
    rename(from, to)
  }
  const read = readerWhile(w, () => {
    if (refused) write(w.fs, '912', w.now() + 1, prompt(w.now()))
  })
  const beganAt = w.now()
  await lookAt(w, beganAt)
  read.from()
  const out = await lookAt(w, beganAt + 65_000)
  assert.deepEqual([out.outcome, w.restarts.length], ['still_limited', 0])
  assert.match(said(w, '912'), /still refuses/)
  assert.equal(w.logs.filter((line) => /the next look asks again/.test(line)).length, 0, w.logs.join('\n'))
})

test('round 12: after a refusal that was written down with the Enter its owner starts the agent again on the other login, and that login meets a limit of its own at another reset: that is a new stop, so a third login is used for it', async () => {
  const w: World = world(['912'], { screen: () => limitScreen('week-picker-near'), restart: restartAsTheAuthority(() => w) })
  let refused = false
  w.onSleep.push((nowMs) => {
    if (w.entered['912'] === 1 && !refused) {
      refused = true
      write(w.fs, '912', nowMs, turn(nowMs - 1000), limitRecord(nowMs))
    }
  })
  let signedIn: Then = 'B'
  readerOver(w, () => signedIn)
  const beganAt = w.now()
  await lookAt(w, beganAt)
  signedIn = 'failed'
  assert.equal((await lookAt(w, beganAt + 65_000)).outcome, 'restart_due')
  assert.equal(typeof w.watch('912').lastEnterRefusedAt, 'string')
  // By hand, so with no restart on record. The login in use now is refused at a reset of its own.
  signedIn = 'B'
  w.set(w.now() + 20_000)
  write(w.fs, '912', w.now(), prompt(w.now() - 1000), limitRecord(w.now(), RESETS_AT + 30 * HOUR))
  for (let i = 0; i < 4; i++) await lookAt(w, w.now() + 75_000)
  assert.deepEqual([w.restarts.length, w.watch('912').loginProofOff], [0, undefined], 'a new stop, on the login in use: nothing is written off for it')
  signedIn = 'C'
  for (let i = 0; i < 60; i++) await lookAt(w, w.now() + 75_000)
  assert.equal(w.restarts.length, 1, 'restarted once the third login is there')
})

test('round 12: one restart time on record is ahead of the clock, and a real restart since that refusal came back: the refusal is still the old session\'s, so no key and no restart hit the new one', async () => {
  for (const [ahead, real] of [['lastUpdateRestartAt', 'lastRestartAt'], ['lastRestartAt', 'lastUpdateRestartAt']] as const) {
    const w: World = world(['912'], { screen: () => limitScreen('week-picker-near'), restart: restartAsTheAuthority(() => w) })
    const wentOut = LIMIT_AT + 5 * MIN
    restartsOnRecord(w, { state: 'restarted', reason: 'owner_restart', [real]: iso(wentOut), [ahead]: iso(w.now() + 2 * HOUR) }, wentOut + 5000)
    assert.deepEqual([(await w.pass())['912'].reason, w.entered['912'] ?? 0, w.restarts.length], ['restarted_since', 0, 0], ahead)
  }
})

test('round 12: back on the login at its limit while Claude Code leaves HOAI out: a check up names the login, which is what the owner can change, and not the wait, which would not help', async () => {
  const w = sameLimitAnswers()
  let signedIn: Then = 'B'
  readerOver(w, () => signedIn)
  await lookAt(w, w.now())
  assert.match((await lookAt(w, w.now() + 65_000)).held, /Claude Code leaves HOAI out/)
  signedIn = 'A'
  for (let i = 0; i < 3; i++) await lookAt(w, w.now() + 75_000)
  const out = await freeLimitFor(rowOf(w, '912'), w.ctx, { asked: true })
  assert.deepEqual([out.outcome, out.noLogin, out.held], ['limited', 'the_same_login', undefined])
  assert.match(freeLimitResult(out).detail, /The Claude login that hit the limit is the one signed in right now/)
  assert.deepEqual([w.restarts.length, w.watch('912').loginProofOff], [0, undefined])
})

// -- round 13 (checker A on 12ac1c292d) --------------------------------------------------------------------------------

test('round 13: the connector\'s own times must fit together, restart, start, answer, now, with a first time before the answer: a clock that was set back in between proves no answer, so the stuck limit screen is not hidden', async () => {
  const cases: Array<[string, (restartedAt: number, now: number) => { first: unknown; boot: number; last: number }, boolean]> = [
    ['a marker as a session writes it', (at) => ({ first: iso(at - 9 * HOUR), boot: at + 1000, last: at + 9000 }), true],
    ['the answer in the very moment of the start', (at) => ({ first: iso(at - 9 * HOUR), boot: at + 2000, last: at + 2000 }), true],
    ['the start two hours ahead of the clock, the answer two seconds after the restart', (at) => ({ first: iso(at - 9 * HOUR), boot: at + 2 * HOUR, last: at + 2000 }), false],
    ['an answer from before the start', (at) => ({ first: iso(at - 9 * HOUR), boot: at + 9000, last: at + 2000 }), false],
    ['a first time ahead of the clock', (at, now) => ({ first: iso(now + 2 * HOUR), boot: at + 1000, last: at + 9000 }), false],
    ['a first time after the answer', (at) => ({ first: iso(at + 20_000), boot: at + 1000, last: at + 9000 }), false],
    // Every connector writes a first time (round 14, checker A on a8087e247b): a marker with none that can be read is no proof.
    ['a first time that is none', (at) => ({ first: 'soon', boot: at + 1000, last: at + 9000 }), false],
    ['no first time at all', (at) => ({ first: undefined, boot: at + 1000, last: at + 9000 }), false],
  ]
  for (const [name, times, live] of cases) {
    const w: World = world(['912'], { screen: pointerMoved, restart: restartAsTheAuthority(() => w) })
    const restartedAt = w.now() - 5 * MIN
    w.fs.writeFile(KEEPALIVE, JSON.stringify({ schemaVersion: 1, enabled: true, agents: { 912: { state: 'restarted', reason: 'owner_restart', lastRestartAt: iso(restartedAt) } } }))
    daemonSays(w, '912')
    const { first, boot, last } = times(restartedAt, w.now())
    w.fs.writeFile(LIVE_MARKER, JSON.stringify({ firstLiveAt: first, lastLiveAt: iso(last), bootedAt: iso(boot) }))
    const out = (await w.pass())['912']
    assert.deepEqual([out.outcome, out.reason === 'restarted_since', w.restarts.length], live ? ['none', true, 0] : ['restarted', false, 1], name)
  }
})

test('round 13: a restart that is known to have failed ten seconds ago started nothing: a check up and the Helper\'s own look restart the agent now, and nobody is told that it was restarted a moment ago', async () => {
  const failedAt = SWAP_AT + MIN - 10_000
  const cases: Array<[string, Record<string, unknown>, boolean]> = []
  for (const [stamp, mark] of [['lastRestartAt', 'restartNotSentAt'], ['lastUpdateRestartAt', 'updateRestartNotSentAt']] as const) {
    const marked = { [stamp]: iso(failedAt), [mark]: iso(failedAt) }
    cases.push(
      [`${stamp}: it failed`, { state: 'failed', reason: 'restart_failed:launcher refused', ...marked }, false],
      [`${stamp}: it failed, and the sweep has looked again since`, { state: 'waiting_idle', reason: 'busy', ...marked }, false],
      [`${stamp}: it failed, by a Helper of before those marks`, { state: 'failed', reason: 'restart_failed:launcher refused', [stamp]: iso(failedAt) }, false],
      [`${stamp}: it went out`, { state: 'restarted', reason: 'owner_restart', [stamp]: iso(failedAt) }, true],
      // Cut off with the Helper in the middle of it: it may have gone out.
      [`${stamp}: nobody knows yet`, { state: 'restarted', reason: 'checkup_restarting', ...marked }, true],
      [`${stamp}: nobody knows yet, by the sweep`, { state: 'restart_pending', reason: 'restarting', ...marked }, true],
    )
  }
  cases.push(
    ['an update\'s failed, and the owner\'s went out before it', { state: 'failed', reason: 'restart_failed:x', lastRestartAt: iso(failedAt - MIN), lastUpdateRestartAt: iso(failedAt), updateRestartNotSentAt: iso(failedAt) }, true],
    ['both failed', { state: 'failed', reason: 'restart_failed:x', lastRestartAt: iso(failedAt - MIN), restartNotSentAt: iso(failedAt - MIN), lastUpdateRestartAt: iso(failedAt), updateRestartNotSentAt: iso(failedAt) }, false],
  )
  for (const [name, record, starting] of cases) for (const asked of [true, false]) {
    const w: World = world(['912'], { screen: pointerMoved, restart: restartAsTheAuthority(() => w) })
    w.fs.writeFile(KEEPALIVE, JSON.stringify({ schemaVersion: 1, enabled: true, agents: { 912: record } }))
    const out = asked ? await freeLimitFor(rowOf(w, '912'), w.ctx, { asked: true, deadlineAt: w.now() + 72_000 }) : (await w.pass())['912']
    const which = `${name}, ${asked ? 'a check up' : 'the sweep'}`
    assert.deepEqual([out.outcome, out.starting, w.restarts.length], starting ? ['restart_due', true, 0] : ['restarted', undefined, 1], which)
    assert.equal(/restarted a moment ago/.test(freeLimitResult(out).detail), starting, which)
  }
})

test('round 13: the account file is half written or cannot be read when a restart asks who is signed in: the check up says that it could not read that, and "nobody is signed in" only where the file says so', async () => {
  const notRead = THEN.find(([, login]) => login === 'failed')![3]
  const nobody = THEN.find(([, login]) => login === 'signed_out')![3]
  const file = `${HOME}/.claude.json`
  const cases: Array<[string, (w: World) => void, string]> = [
    ['half written', (w) => w.fs.writeFile(file, '{"oauthAc'), notRead],
    ['empty, about to be written', (w) => w.fs.writeFile(file, ''), notRead],
    ['held by another program', (w) => {
      const read = w.fs.readFile
      w.fs.readFile = (path: string) => (path === file ? null : read(path))
    }, notRead],
    ['with no login in it', (w) => w.fs.writeFile(file, '{}'), nobody],
    ['gone', (w) => w.fs.rm(file), nobody],
  ]
  for (const [name, change, words] of cases) for (const pressed of [true, false]) {
    // On the daemon's word: the Helper's own read fails.
    const w: World = world(['912'], { seen: false, screen: pressed ? () => limitScreen('week-picker-near') : pointerMoved, restart: restartAsTheAuthority(() => w) })
    w.ctx.readAccount = () => ({ ok: false, why: 'failed' })
    w.fs.writeFile(file, account(2))
    daemonSaw(w, '912', 1, LIMIT_AT + 20_000)
    let refused = false
    w.onSleep.push((nowMs) => {
      if (w.entered['912'] !== 1 || refused) return
      refused = true
      write(w.fs, '912', nowMs, limitRecord(nowMs))
      change(w)
    })
    // With no Enter in it: the file changes while the screen is read.
    const exec = w.ctx.exec
    if (!pressed) w.ctx.exec = async (program: string, args: string[]) => {
      const answer = await exec(program, args)
      change(w)
      return answer
    }
    const out = await freeLimitFor(rowOf(w, '912'), w.ctx, { asked: true })
    const which = `${name}, ${pressed ? 'after an Enter' : 'with no Enter'}`
    assert.deepEqual([w.entered['912'] ?? 0, w.restarts.length], [pressed ? 1 : 0, 0], which)
    assert.equal(freeLimitResult(out).detail, `Not fixed yet: ${pressed ? 'The Helper pressed Enter once. Claude still showed the limit. ' : ''}${words}`, which)
  }
})

test('round 13: what a check up says of a restart it did not make promises only what happens: where the restart request could not be saved, the Helper tries again by itself only for an agent it keeps running, and Restart always helps', () => {
  const again = 'Tap Restart, or wait a few minutes if the Helper keeps this agent running: it then restarts it by itself.'
  const pressed = 'The Helper pressed Enter once. Claude still showed the limit. '
  const detail = (over: Record<string, unknown>) => freeLimitResult({ outcome: 'restart_due', reason: 'x', ...over }).detail
  assert.equal(detail({ unsaved: true, pressedAtMs: 1 }), `Not fixed yet: ${pressed}The Helper could not save the restart request, so it was not restarted. ${again}`)
  assert.equal(detail({ unsaved: true }), `Not fixed yet: The Helper could not save the restart request, so it was not restarted. ${again}`)
  assert.equal(detail({ late: true, pressedAtMs: 1 }), `Not fixed yet: ${pressed}This check up had no time left to restart it on the new login. ${again}`)
  for (const noLogin of ['the_same_login', 'signed_out', 'failed', 'account_file_unreadable']) {
    assert.ok(detail({ noLogin, pressedAtMs: 1 }).startsWith(`Not fixed yet: ${pressed}`), noLogin)
    assert.ok(detail({ noLogin, pressedAtMs: 1 }).length <= 400, `${noLogin}: not cut off`)
  }
  assert.ok(detail({ unsaved: true, pressedAtMs: 1 }).length <= 400, 'not cut off')
})

test('round 13: "restarted since that refusal" ends at the reset: a restart that did not replace the session, or times of a clock that ran ahead and has caught up, hide a stuck limit screen no longer than that', async () => {
  const caughtUp = RESETS_AT - 30 * MIN
  const cases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
    // The old session still stands at its limit, and another claude of that agent answered.
    ['the restart went out and the session was not replaced', { lastRestartAt: iso(LIMIT_AT + 5 * MIN) }, { firstLiveAt: iso(LIMIT_AT - HOUR), bootedAt: iso(LIMIT_AT + 6 * MIN), lastLiveAt: iso(LIMIT_AT + 7 * MIN) }],
    ['the clock ran days ahead, was set back, and has caught up', { lastRestartAt: iso(caughtUp) }, { firstLiveAt: iso(LIMIT_AT - HOUR), bootedAt: iso(caughtUp + 1000), lastLiveAt: iso(caughtUp + 9000) }],
  ]
  for (const [name, restart, marker] of cases) {
    const w = world(['912'], { screen: () => limitScreen('week-picker-near') })
    w.ctx.readAccount = () => ({ ok: true, token: seatToken('A'), readAt: w.now() })
    w.fs.writeFile(KEEPALIVE, JSON.stringify({ schemaVersion: 1, enabled: true, agents: { 912: { state: 'restarted', reason: 'owner_restart', ...restart } } }))
    w.fs.writeFile(LIVE_MARKER, JSON.stringify(marker))
    w.set(RESETS_AT - MIN)
    daemonSays(w, '912')
    assert.equal((await w.pass())['912'].reason, 'restarted_since', `${name}: before the reset`)
    w.set(RESETS_AT + 2 * MIN)
    daemonSays(w, '912')
    await w.pass()
    assert.equal(w.entered['912'], 1, `${name}: the reset passed, and its limit screen is up`)
    assert.deepEqual(w.restarts, [], `${name}: no restart on the reset`)
  }
  // On a computer where no key can be pressed, or with a screen that cannot be read, nothing says that the old session still
  // stands: its owner is not asked to restart an agent that is connected.
  for (const [name, o] of [['no tmux', { over: { tmuxPath: null } }], ['a screen that cannot be read', { screen: () => ({ code: 1 }) }]] as Array<[string, any]>) {
    const w = world(['912'], o)
    restartsOnRecord(w, { state: 'restarted', reason: 'owner_restart', lastRestartAt: iso(LIMIT_AT + 5 * MIN) }, LIMIT_AT + 6 * MIN)
    w.set(RESETS_AT + 2 * MIN)
    const out = (await w.pass())['912']
    assert.deepEqual([out.outcome, out.reason, w.restarts.length, w.notice('912')], ['none', 'restarted_since', 0, null], name)
    const fix = await freeLimitFor(rowOf(w, '912'), w.ctx, { asked: true })
    assert.deepEqual([fix.outcome, fix.reason], ['none', 'restarted_since'], name)
    assert.match(freeLimitResult(fix).detail, /connected again/, name)
  }
  // The limit screen is up with the pointer elsewhere: that is the old session, and only its owner can help.
  const stands = world(['912'], { screen: pointerMoved })
  restartsOnRecord(stands, { state: 'restarted', reason: 'owner_restart', lastRestartAt: iso(LIMIT_AT + 5 * MIN) }, LIMIT_AT + 6 * MIN)
  stands.set(RESETS_AT + 2 * MIN)
  assert.equal((await stands.pass())['912'].outcome, 'cannot_press')
  assert.ok(stands.notice('912'))
  // A session that is up shows no limit screen: nothing is pressed or restarted after the reset either.
  const up = world(['912'], { screen: () => limitScreen('week-resumed') })
  restartsOnRecord(up, { state: 'restarted', reason: 'owner_restart', lastRestartAt: iso(LIMIT_AT + 5 * MIN) }, LIMIT_AT + 6 * MIN)
  up.set(RESETS_AT + 2 * MIN)
  await up.pass()
  assert.deepEqual([up.entered['912'] ?? 0, up.restarts.length, up.notice('912')], [0, 0, null])
  const upFix = await freeLimitFor(rowOf(up, '912'), up.ctx, { asked: true })
  assert.match(freeLimitResult(upFix).detail, /connected again/, 'a check up says so, and names no reason of the code')
})

test('round 13: an agent with a Claude folder of its own has a login of its own: where no other login is there for it, the check up says "for this agent", since signing in on the computer does not help it', async () => {
  const own = `${HOME}/.claude-ava`
  const words: Array<[Then, string]> = [
    ['A', 'The Claude login that hit the limit is the one signed in for this agent right now, so it was not restarted. Sign in to another Claude login for this agent and tap Restart, or wait for the limit to reset.'],
    ['signed_out', 'Nobody is signed in to Claude for this agent right now, so it was not restarted. Sign in for this agent and tap Restart.'],
    ['failed', 'The Helper could not read which Claude login is signed in for this agent right now, so it did not restart it. Tap Restart if it is still stopped in a few minutes.'],
  ]
  for (const folder of ['its own', 'the computer\'s', 'the computer\'s, named', 'the computer\'s, with a slash'] as const) for (const pressed of [true, false]) for (const [login, forAgent] of words) {
    const name = `${folder}, ${login}, ${pressed ? 'after an Enter' : 'with no Enter'}`
    const w: World = world(['912'], { screen: pressed ? () => limitScreen('week-picker-near') : pointerMoved, restart: restartAsTheAuthority(() => w) })
    // Every agent of a computer whose Helper runs with that folder has the computer's login.
    if (folder === 'the computer\'s' || folder === 'the computer\'s, with a slash') w.ctx.env = { ...w.ctx.env, CLAUDE_CONFIG_DIR: own }
    const dirOf = folder === 'the computer\'s, named' ? `${HOME}/.claude` : own
    const recipe = JSON.parse(w.fs.readFile(`${dir('912')}/launch.json`)!)
    w.fs.writeFile(`${dir('912')}/launch.json`, JSON.stringify({ ...recipe, claudeConfigDir: folder === 'the computer\'s, with a slash' ? `${dirOf}/` : dirOf }))
    const transcript = transcriptOf('912').replace(`${HOME}/.claude/`, `${dirOf}/`)
    const copy = (atMs: number) => (w.fs.writeFile(transcript, w.fs.readFile(transcriptOf('912'))!), w.fs.touch(transcript, atMs))
    copy(LIMIT_AT)
    let signedIn: Then = 'B'
    readerOver(w, () => signedIn)
    assert.equal((await lookAt(w, w.now())).outcome, 'limited', `${name}: its read answers before the next look`)
    let refused = false
    w.onSleep.push((nowMs) => {
      if (w.entered['912'] !== 1 || refused) return
      refused = true
      write(w.fs, '912', nowMs, limitRecord(nowMs))
      copy(nowMs)
      signedIn = login
    })
    if (!pressed) signedIn = login
    w.set(w.now() + 61_000)
    const out = await freeLimitFor(rowOf(w, '912'), w.ctx, { asked: true })
    assert.deepEqual([w.entered['912'] ?? 0, w.restarts.length], [pressed ? 1 : 0, 0], name)
    const said = folder === 'its own' ? forAgent : THEN.find(([, who]) => who === login)![3]
    assert.ok(freeLimitResult(out).detail.endsWith(said), `${name}: ${freeLimitResult(out).detail}`)
  }
})

test('round 13: in the seconds the read of the login takes the agent\'s daemon names a turn, with nothing in the transcript yet: no restart over that turn', async () => {
  const w: World = world(['912'], { screen: pointerMoved, restart: restartAsTheAuthority(() => w) })
  daemonSays(w, '912')
  w.ctx.readAccount = Object.assign(() => ({ ok: true, token: seatToken('B'), readAt: w.now() }), {
    before: (_input: unknown, atMs: number) => ({ readAt: atMs - MIN, account: seatToken('A') }),
    fresh: async () => {
      w.set(w.now() + 4000)
      daemonSays(w, '912', { turnInFlight: true })
      return { ok: true, token: seatToken('B'), readAt: w.now() }
    },
  })
  const out = (await w.pass())['912']
  assert.deepEqual([out.outcome, w.restarts.length, w.watch('912').limitRestart], ['restart_due', 0, undefined])
})

test('round 16: the first look at a second stop, and nothing says yet whose it is: its owner is not told that a restart on another login failed', async () => {
  for (const [screen, o] of NO_CHOICES) {
    const w = world(['912'], { ...o, seen: false, restart: () => ({ ok: false, back: false, message: 'launchctl timed out' }) })
    w.ctx.readAccount = () => ({ ok: false, why: 'failed' })
    w.fs.writeFile(`${HOME}/.claude.json`, account(2))
    daemonSaw(w, '912', 1, LIMIT_AT + 20_000)
    const look = async (atMs: number) => (w.set(Math.max(w.now(), atMs)), (await w.pass())['912'])
    const start = w.now()
    for (let at = 0; w.restarts.length < 3 && at < 3 * HOUR; at += 5 * MIN) await look(start + at)
    assert.equal(w.restarts.length, 3, screen)
    write(w.fs, '912', w.now() + 2 * MIN, turn(w.now() + 2 * MIN))
    assert.equal((await look(w.now() + 3 * MIN)).outcome, 'none', screen)
    // Login A again, and its limit: the agent's daemon has not written that down yet.
    w.fs.writeFile(`${HOME}/.claude.json`, account(1))
    w.fs.rm(`${dir('912')}/${LIMIT_NOTICE_FILE_NAME}`)
    const stopAt = w.now() + 2 * MIN
    write(w.fs, '912', stopAt, limitRecord(stopAt))
    assert.equal((await look(stopAt + 20_000)).outcome, 'limited', screen)
    assert.equal(w.notice('912'), null, screen)
  }
})

// -- The account question is its owner's (data_plugin_accountscreen) -----------------------------------
// A login change proves that usage is back, and it is also what brings up "This session belongs to another account". A restart then
// would end the session the card in the chat asks about, and ask again on a second card.

const stopOf = (id: string) => `${dir(id)}/account-stop.json`
const ASKING = { schemaVersion: 1, key: 'a'.repeat(32), claudePid: 4242, login: `login:${'b'.repeat(32)}`, source: null, actionable: true, sessionId: sidOf('912'), sessionGeneration: 'c'.repeat(32), frame: 'd'.repeat(64), validFrom: SWAP_AT }

test('the login changed and the account question stands: no Enter, no restart, no try spent and no second notice, in a pass, in a check up and with the limit picker under it; the stop keeps its key', async () => {
  for (const [name, stop] of [['a stop that was read', JSON.stringify(ASKING)], ['a stop nobody can read', '{']] as const) {
    for (const screen of [() => limitScreen('week-picker-far'), pointerMoved, () => limitScreen('week-resumed'), () => ({ code: 1 })]) {
      const w = world(['912'], { screen })
      daemonSays(w, '912', { claudePid: 4242 })
      w.fs.writeFile(stopOf('912'), stop)
      for (const look of [() => w.pass().then((out) => out['912']), () => freeLimitFor(rowOf(w, '912'), w.ctx, { asked: true })]) {
        const out = await look()
        assert.deepEqual([out.outcome, out.reason], ['not_pressed', 'account_pending'], name)
        w.set(w.now() + 10 * MIN)
        daemonSays(w, '912', { claudePid: 4242 })
      }
      assert.deepEqual([w.entered['912'], w.restarts.length, w.notice('912')], [undefined, 0, null], name)
      assert.equal(w.watch('912').limitRestart, undefined, `${name}: no try is spent`)
      assert.equal(w.fs.readFile(stopOf('912')), stop, `${name}: the same stop, so the same card`)
    }
  }
  assert.match(freeLimitResult({ outcome: 'not_pressed', reason: 'account_pending' } as any).detail, /only you can answer that\. Its card is in the agent's chat\.$/)
})

test('the question an agent started on counts before its stop is written down, and the question on the pane before anybody wrote anything', async () => {
  const started = world(['912'], { screen: pointerMoved })
  daemonSays(started, '912', { claudePid: 4242 })
  started.fs.writeFile(`${dir('912')}/launch-status`, '2026-12-21 07:00:00 outcome=gate-refused:account answered=[] compact=on\n')
  assert.equal((await started.pass())['912'].reason, 'account_pending')
  for (const question of [accountScreen(), confirmScreen(), accountScreen().split('\n').slice(0, -6).join('\n')]) {
    const w = world(['912'], { screen: () => question })
    daemonSays(w, '912', { claudePid: 4242 })
    await w.pass()
    w.set(w.now() + 10 * MIN)
    daemonSays(w, '912', { claudePid: 4242 })
    assert.equal((await w.pass())['912'].reason, 'account_pending', question)
    assert.deepEqual([w.entered['912'], w.restarts.length], [undefined, 0])
  }
})

test('the question comes up while a restart is being got ready: it is not made, and its try is taken back', async () => {
  const w = world(['912'], { screen: pointerMoved })
  w.ctx.restart = async (_row: any, opts: any) => {
    w.fs.writeFile(stopOf('912'), JSON.stringify(ASKING))
    return { ok: false, back: false, how: 'none', message: 'x', restartedAtMs: w.now(), moved: opts.loginMoved() }
  }
  assert.equal((await w.pass())['912'].reason, 'account_pending')
  assert.equal(w.watch('912').limitRestart, undefined)
  assert.equal(w.notice('912'), null)
})

test('the question was answered and the next login is at its limit too: one look ends the stop, and then one Enter or one restart goes out as if it had never stood', async () => {
  for (const [name, screen, over] of [
    ['a menu that can be pressed', () => limitScreen('week-picker-far'), 1], ['the marker elsewhere', pointerMoved, 1], ['a limit that ends by itself', () => limitScreen('five-auto'), 1],
    // an empty window says nothing at one look: some minutes of them do
    ['an empty window', () => '', 6],
  ] as const) {
    const run = async (stop: boolean) => {
      const w = world(['912'], { screen: (_id, entered) => (entered ? '' : screen()) })
      const row = { assistantId: '912', stateDir: dir('912') }
      daemonSays(w, '912', { claudePid: 4242 })
      if (stop) w.fs.writeFile(stopOf('912'), JSON.stringify(ASKING))
      for (let look = 0; look < over; look++) {
        if (stop) {
          assert.equal((await w.pass())['912'].reason, 'account_pending', name)
          assert.deepEqual([w.entered['912'], w.restarts.length], [undefined, 0])
        }
        await tendAccountStop(row, { ...w.ctx, claude: () => 4242 })
        w.set(w.now() + MIN)
        daemonSays(w, '912', { claudePid: 4242 })
      }
      assert.equal(w.fs.exists(stopOf('912')), false, name)
      const said = []
      for (let look = 0; look < 3; look++) {
        said.push((await w.pass())['912'].outcome)
        w.set(w.now() + 10 * MIN)
        daemonSays(w, '912', { claudePid: 4242 })
      }
      return [...said, w.entered['912'] ?? 0, w.restarts.length]
    }
    const plain = await run(false)
    assert.ok(plain.at(-2) === 1 || plain.at(-1) === 1, `${name}: something goes out on main's own way (${plain})`)
    assert.deepEqual(await run(true), plain, name)
  }
})

test('the question comes up right before the Enter for a limit: no key, and that Enter is given back, so it goes out at the next look after the answer', async () => {
  const w = world(['912'])
  daemonSays(w, '912', { claudePid: 4242 })
  const exec = w.ctx.exec
  let asked = false
  w.ctx.exec = async (file: string, args: string[], opts: any) => {
    const out = await exec(file, args, opts)
    if (!asked && args.at(-1) === '#{cursor_x} #{cursor_y}') {
      asked = true
      w.fs.writeFile(stopOf('912'), JSON.stringify(ASKING))
    }
    return out
  }
  assert.equal((await w.pass())['912'].reason, 'account_pending')
  assert.ok(asked)
  assert.deepEqual([w.entered['912'], w.watch('912').lastEnterAt, w.fs.readFile(`${dir('912')}/limit-enter.json`)], [undefined, undefined, null], 'nothing is spent')
  // Answered a minute later: main's own Enter, and not an hour later.
  w.fs.rm(stopOf('912'))
  w.set(w.now() + MIN)
  daemonSays(w, '912', { claudePid: 4242 })
  await w.pass()
  assert.equal(w.entered['912'], 1)
})

test('a stop of a claude that ended holds nobody back: the agent is restarted as ever', async () => {
  const w = world(['912'], { screen: pointerMoved })
  w.fs.writeFile(stopOf('912'), JSON.stringify({ ...ASKING, claudePid: 999 }))
  assert.equal((await w.pass())['912'].outcome, 'restarted')
  assert.equal(w.fs.exists(stopOf('912')), false)
})

test('a restart that comes up on the account question is made once and never called an answer: the question has its own card, and no notice says "it is back"', async () => {
  const w = world(['912'], { screen: pointerMoved, restart: () => ({ ok: true, back: true, asksOwner: true }) as any })
  const out = (await w.pass())['912']
  assert.equal(out.outcome, 'restarted')
  assert.equal(w.notice('912'), null)
  assert.match(freeLimitResult(out).detail, /; it is up, and asks you in its chat which Claude account to go on with\.$/)
  w.set(w.now() + 45 * MIN)
  await w.pass()
  assert.equal(w.restarts.length, 1, 'not made again')
})

test('a start held closed on the account question, where no card can be shown, is not started three times more and then called a failure', async () => {
  const w = world(['912'], { over: { tmuxPath: null } })
  w.fs.writeFile(`${dir('912')}/launch-status`, '2026-12-21 07:00:00 outcome=gate-held:account why=gate-refused:account answered=[] tries=3 killed=1 compact=on\n')
  for (let look = 0; look < 6; look++) {
    assert.equal((await w.pass())['912'].reason, 'account_held')
    w.set(w.now() + 40 * MIN)
  }
  assert.deepEqual([w.restarts.length, w.notice('912')], [0, null])
  assert.match(freeLimitResult({ outcome: 'not_pressed', reason: 'account_held' } as any).detail, /only you can answer that\. In a terminal, open the agent's folder, run hoai and choose\.$/)
  // Its owner started it by hand: that line is over, whatever it still says.
  daemonSays(w, '912')
  await w.pass()
  w.set(w.now() + 10 * MIN)
  daemonSays(w, '912')
  assert.equal((await w.pass())['912'].outcome, 'restarted')
})

test('the question stood already at the first look at the limit: once it is answered, main\'s own recovery goes on as if nothing had been missed', async () => {
  const w = world(['912'], { seen: false, screen: pointerMoved })
  daemonSays(w, '912', { claudePid: 4242 })
  w.fs.writeFile(stopOf('912'), JSON.stringify(ASKING))
  assert.equal((await w.pass())['912'].reason, 'account_pending')
  const plain = world(['912'], { seen: false, screen: pointerMoved })
  const want = (await plain.pass())['912'].outcome
  w.fs.rm(stopOf('912'))
  w.set(w.now() + MIN)
  daemonSays(w, '912', { claudePid: 4242 })
  assert.equal((await w.pass())['912'].outcome, want)
})
