/**
 * lib/launcher-takeover.mjs (RESTARTFIX1): when an agent's own launcher did not carry out the owner's
 * Restart, and which processes may then be ended. The whole job is in test/watcher-checkup.test.ts and,
 * with real processes, test/owner-restart.real.test.ts; here the two rules on their own, over a fake
 * process table. Nothing is listed, signalled or started for real.
 *
 * Run: npx tsx --test test/launcher-takeover.test.ts
 */

import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { HANDOFF_LOCK_FILE_NAME, HANDOFF_LOCK_STALE_MS, askOwnClaudesToEnd, endOldSession, ownClaudesStillThere, readLauncher, restartNotCarriedOut } from '../lib/launcher-takeover.mjs'
import { ownClaudesBelow, ownClaudesInFolder } from '../lib/process-tree.mjs'
import * as agentRestart from '../lib/agent-restart.mjs'
import * as launcherTakeover from '../lib/launcher-takeover.mjs'
import { readVbsString, vbsString } from '../lib/win32-script-text.mjs'
import * as markerTakeover from '../lib/marker-takeover.mjs'
import { isProvenHoaiLauncher, isSupervisorWriter, parseSupervisorRecord } from '../lib/agent-inventory.mjs'
import { liveAgentDaemonPid } from '../lib/agent-restart.mjs'
import { supervisorFileBody } from '../bin/hoai-core.mjs'
import { memoryFs } from './helpers/memory-fs.ts'

const T0 = Date.parse('2026-12-15T20:00:00.000Z')
const MIN = 60_000
const STATE = '/home/kc/.bgos-agent/912'
const PLUGIN_STATE = '/home/kc/.bgos-plugin-state/912'
const ROW = { assistantId: '912', stateDir: STATE, pluginStateDir: PLUGIN_STATE, credentialsPath: '/home/kc/.bgos-agent/credentials-912.json', recipe: { installMethod: 'marketplace' } }
const INSTALL = { installMethod: 'marketplace', installedVersion: '0.92.30' }
const CORE = 'node /home/kc/plugin/bin/hoai-core.mjs'
const answer = (code: number, stdout = '') => ({ code, stdout, stderr: '', error: null, timedOut: false })

const stateBody = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ schemaVersion: 1, assistantId: '912', pid: 30, claudePid: 20, runningVersion: '0.92.30', pendingRestartVersion: null, turnInFlight: false, pendingMessages: 0, pendingPermissions: 0, activeOperations: 0, lastActivityAt: new Date(T0 - MIN).toISOString(), sessionId: null, updatedAt: new Date(T0 - 1_000).toISOString(), turnSignal: 'hooks', ...over })

/** `ps -o etime=` of a process that has run that long. */
function etime(ms: number) {
  const s = Math.floor(ms / 1000)
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((n) => String(n).padStart(2, '0')).join(':')
}

test('restartNotCarriedOut: an old version, or no answer with the marker or the old daemon still there', () => {
  const marker = { [`${STATE}/restart-requested.json`]: '{}' }
  const rows: Array<[string, Record<string, string>, { answered?: boolean; oldDaemonPid?: number | null; row?: any }, RegExp | null]> = [
    ['answered on the current version', { [`${PLUGIN_STATE}/agent-state.json`]: stateBody() }, { answered: true }, null],
    ['answered, a marker still there: it did restart', marker, { answered: true }, null],
    ['answered on an old version', { [`${PLUGIN_STATE}/agent-state.json`]: stateBody({ runningVersion: '0.91.32' }) }, { answered: true }, /still runs plugin 0\.91\.32, not 0\.92\.30/],
    ['silent on an old version', { [`${PLUGIN_STATE}/agent-state.json`]: stateBody({ runningVersion: '0.91.32' }) }, {}, /0\.91\.32/],
    ['an old version a dead daemon wrote long ago says nothing', { [`${PLUGIN_STATE}/agent-state.json`]: stateBody({ runningVersion: '0.91.32', updatedAt: new Date(T0 - 60 * MIN).toISOString() }) }, {}, null],
    ['a version that cannot be read says nothing', { [`${PLUGIN_STATE}/agent-state.json`]: stateBody({ runningVersion: 'dev' }) }, { answered: true }, null],
    ['an agent run from a clone is not compared with the marketplace copy', { [`${PLUGIN_STATE}/agent-state.json`]: stateBody({ runningVersion: '0.91.32' }) }, { answered: true, row: { ...ROW, recipe: { installMethod: 'clone' } } }, null],
    ['silent, the marker untouched', marker, {}, /did not act on the restart/],
    // The marker over the cap is deleted and then ignored: nothing on disk, the same daemon up.
    ['silent, the marker swallowed, the old daemon still up', { [`${PLUGIN_STATE}/agent-state.json`]: stateBody() }, { oldDaemonPid: 30 }, /old session still runs/],
    ['silent, a new daemon up', { [`${PLUGIN_STATE}/agent-state.json`]: stateBody() }, { oldDaemonPid: 29 }, null],
    ['silent, nothing up', {}, { oldDaemonPid: 30 }, null],
  ]
  for (const [name, files, over, expected] of rows) {
    const got = restartNotCarriedOut({ row: over.row ?? ROW, install: INSTALL, answered: over.answered ?? false, oldDaemonPid: over.oldDaemonPid ?? null, fs: memoryFs(files), now: T0, pidAlive: (pid: number) => pid === 30 })
    if (expected === null) assert.equal(got, null, name)
    else assert.match(String(got), expected, name)
  }
})

test('isProvenHoaiLauncher: everything read, running when the file was stamped, and hoai; the looser marker rule is not enough to end a process', () => {
  const record = parseSupervisorRecord(supervisorFileBody(10, new Date(T0 - 60 * MIN).toISOString()))!
  const proc = { command: CORE, startedAtMs: T0 - 61 * MIN }
  assert.equal(isProvenHoaiLauncher(record, proc), true)
  // The same second, as ps tells it.
  assert.equal(isProvenHoaiLauncher(record, { ...proc, startedAtMs: T0 - 60 * MIN + 1_000 }), true)
  const loose = { ...proc, startedAtMs: T0 - 60 * MIN + 20_000 }
  assert.equal(isSupervisorWriter(record, loose), true, 'control: the rule that picks the marker allows it')
  for (const [name, r, p] of [
    ['started 20 s after the stamp', record, loose],
    ['no start', record, { ...proc, startedAtMs: null }],
    ['no command line', record, { ...proc, command: null }],
    ['not in the process table', record, undefined],
    ['another program', record, { ...proc, command: '/usr/bin/vim notes.md' }],
    ['no stamp', parseSupervisorRecord(supervisorFileBody(10, 'x')), proc],
    ['another boot', { ...record, boot: { id: 'a', uptimeMs: 5 } }, { ...proc, boot: { id: 'b', startedUptimeMs: 1 } }],
    ["a daemon's own declared record", { ...record, declaredLauncher: true }, proc],
  ] as Array<[string, any, any]>) assert.equal(isProvenHoaiLauncher(r, p), false, name)
})

type Proc = { pid: number; ppid: number; command: string; startedAtMs: number | null }

/** The agent's session: launcher 10, claude 20 below an expect 15, daemon 30. Processes end at SIGTERM unless `deaf`. */
function world(over: { procs?: Proc[]; files?: Record<string, string>; deaf?: number[]; onTerm?: (procs: Map<number, Proc>) => void; listed?: boolean; platform?: string } = {}) {
  let now = T0
  const procs = new Map<number, Proc>(
    (over.procs ?? [
      { pid: 10, ppid: 1, command: CORE, startedAtMs: T0 - 61 * MIN },
      { pid: 15, ppid: 10, command: 'expect -c x', startedAtMs: T0 - 61 * MIN },
      { pid: 20, ppid: 15, command: 'claude --resume x', startedAtMs: T0 - 60 * MIN },
      { pid: 30, ppid: 20, command: 'bun server.ts', startedAtMs: T0 - 60 * MIN },
      // A job of the agent, and another agent's session.
      { pid: 40, ppid: 20, command: 'npm run dev', startedAtMs: T0 - 50 * MIN },
      { pid: 50, ppid: 1, command: 'node /other/bin/hoai-core.mjs', startedAtMs: T0 - 61 * MIN },
      { pid: 60, ppid: 50, command: 'claude --resume y', startedAtMs: T0 - 61 * MIN },
    ]).map((p) => [p.pid, p]),
  )
  const fs = memoryFs({
    [`${STATE}/supervisor.json`]: supervisorFileBody(10, new Date(T0 - 60 * MIN).toISOString()),
    [`${STATE}/restart-requested.json`]: '{"requestedBy":"owner"}',
    [`${PLUGIN_STATE}/agent-state.json`]: stateBody(),
    ...over.files,
  })
  const kills: string[] = []
  const run = (claudes: Array<{ pid: number; command: string; startedAtMs: number | null }> = [], ownBelow: Array<{ pid: number; command: string; startedAtMs: number | null }> = []) =>
    endOldSession({
      row: ROW,
      claudes,
      ownBelow,
      platform: over.platform ?? 'darwin',
      fs,
      relist: async () => (over.listed === false ? null : [...procs.values()].map((p) => ({ ...p }))),
      execSync: (_file: string, args: string[]) => {
        const p = procs.get(Number(args.at(-1)))
        if (!p || p.startedAtMs === null) return { code: 1, stdout: '' }
        return { code: 0, stdout: ` ${p.pid} ${etime(now - p.startedAtMs)} ${p.command}\n` }
      },
      kill: (pid: number, signal: string) => {
        if (signal === 'SIGCONT') return
        kills.push(`${signal} ${pid}`)
        if (signal === 'SIGKILL' || !over.deaf?.includes(pid)) procs.delete(pid)
        if (signal === 'SIGTERM') over.onTerm?.(procs)
      },
      pidAlive: (pid: number) => procs.has(pid),
      now: () => now,
      sleep: async (ms: number) => void (now += ms),
    })
  return { run, kills, fs, procs }
}

test('endOldSession: the launcher first, then its claude and daemon; nothing else, and the dead launcher leaves no marker', async () => {
  const w = world()
  // What it ended, and when: those numbers are nobody's any more (RESTARTFIX2 finding 2).
  assert.deepEqual(await w.run(), { ended: true, gone: { pids: [10, 20, 30], atMs: T0 } })
  assert.deepEqual(w.kills, ['SIGTERM 10', 'SIGTERM 20', 'SIGTERM 30'])
  assert.deepEqual([...w.procs.keys()], [15, 40, 50, 60], "the agent's job and the other agent's session are left alone")
  assert.equal(w.fs.files.has(`${STATE}/restart-requested.json`), false)
})

test('readLauncher: the live process its supervisor.json names, whether it is proven to be its launcher, and when it started', () => {
  const files = { [`${STATE}/supervisor.json`]: supervisorFileBody(10, new Date(T0 - 60 * MIN).toISOString()) }
  const ask = (command: string, over: { ranMs?: number; alive?: boolean; files?: Record<string, string> } = {}) =>
    readLauncher({
      row: ROW,
      platform: 'darwin',
      fs: memoryFs(over.files ?? files),
      execSync: () => ({ code: 0, stdout: ` 10 ${etime(over.ranMs ?? 61 * MIN)} ${command}\n` }),
      now: T0,
      pidAlive: () => over.alive !== false,
    })
  // What the start record's gate holds a record to (lib/start-record.mjs startRecordGate).
  assert.deepEqual(ask(`${CORE} --keep-alive`), { pid: 10, proven: true, command: `${CORE} --keep-alive`, startedAtMs: T0 - 61 * MIN })
  assert.equal(ask('node /x/other.mjs --keep-alive')?.proven, false, 'another program')
  assert.equal(ask(`${CORE} --keep-alive`, { ranMs: 10 * MIN })?.proven, false, 'a later process on its number')
  assert.equal(ask(`${CORE} --keep-alive`, { alive: false }), null, 'dead')
  assert.equal(ask(`${CORE} --keep-alive`, { files: {} }), null, 'no record')
})

test('endOldSession: a process that is not proven to be this agent\'s ends it before any signal', async () => {
  const base = [...world().procs.values()]
  const but = (pid: number, over: Partial<Proc>) => base.map((p) => (p.pid === pid ? { ...p, ...over } : p))
  const rows: Array<[string, Parameters<typeof world>[0], RegExp]> = [
    ["another agent's launcher on the launcher's number", { procs: but(10, { command: 'node /other/bin/hoai-core.mjs', startedAtMs: T0 - 59 * MIN }) }, /which program is its launcher/],
    ["another program on the launcher's number", { procs: but(10, { command: 'vim notes.md' }) }, /which program is its launcher/],
    ["a later process on the daemon's number", { procs: but(30, { command: 'npm start', startedAtMs: T0 }) }, /which program is its connector/],
    ['a process list that cannot be read', { listed: false }, /could not be read/],
    ['a Windows restart helper at work', { files: { [`${STATE}/restart-handoff.lock`]: JSON.stringify({ pid: 50, at: new Date(T0 - MIN).toISOString() }) } }, /another restart of it is still running/],
  ]
  for (const [name, over, why] of rows) {
    const w = world(over)
    const out: any = await w.run()
    assert.deepEqual([out.ended, out.signalled], [false, false], name)
    assert.match(out.why, why, name)
    assert.deepEqual(w.kills, [], name)
    assert.equal(w.fs.files.has(`${STATE}/restart-requested.json`), true, name)
  }
})

test('endOldSession: a child older than its parent is on a reused number, so its claude is not taken for the agent\'s', async () => {
  // Windows keeps a dead parent's number: claude 60 belongs to another agent and started before 10 did.
  const base = [...world().procs.values()]
  const w = world({ procs: base.map((p) => (p.pid === 60 ? { ...p, ppid: 10, startedAtMs: T0 - 120 * MIN } : p)) })
  assert.equal((await w.run()).ended, true)
  assert.equal(w.kills.some((k) => k.endsWith(' 60')), false, JSON.stringify(w.kills))
})

test('endOldSession: a claude proven earlier whose number has changed hands since is not signalled (RESTARTFIX2 finding 4)', async () => {
  // 60 is another agent's claude now. What the check up proved before the process list was read again was 912's.
  const theirs = world().procs.get(60)!
  for (const [name, proven] of [
    ['another command line', { ...theirs, command: 'claude --resume x' }],
    ['another start', { ...theirs, startedAtMs: T0 - 90 * MIN }],
    ['a start that could not be read', { ...theirs, startedAtMs: null }],
  ] as const) {
    const w = world()
    assert.equal((await w.run([proven])).ended, true, name)
    assert.deepEqual(w.kills, ['SIGTERM 10', 'SIGTERM 20', 'SIGTERM 30'], name)
  }
  const control = world()
  await control.run([{ ...theirs }])
  assert.equal(control.kills.includes('SIGTERM 60'), true, 'control: the same process is the one that was proven')
})

// -- RESTARTFIX7, the review's finding 4: a second claude the agent itself started ----------------------

const SECOND = { pid: 21, ppid: 20, command: "claude -p 'summarise the notes'", startedAtMs: T0 - 10 * MIN }
/** One more, started from a job of the agent's claude: below a shell, two levels down. */
const THIRD = { pid: 41, ppid: 40, command: '/usr/local/bin/claude --print x', startedAtMs: T0 - 5 * MIN }

/** Where each claude runs, as `lsof` says it; the rest of the question is nobody's here. */
const runsIn = (cwds: Record<number, string>, asked: string[] = []) => async (file: string, args: readonly string[]) => {
  asked.push(`${file} ${args.join(' ')}`)
  if (file === 'readlink') {
    const cwd = cwds[Number(/^\/proc\/(\d+)\/cwd$/.exec(args[0] ?? '')?.[1])]
    return answer(cwd ? 0 : 1, cwd ? `${cwd}\n` : '')
  }
  const pids = String(args[args.indexOf('-p') + 1]).split(',').map(Number).filter((pid) => cwds[pid])
  return answer(pids.length > 0 ? 0 : 1, pids.map((pid) => `p${pid}\nfcwd\nn${cwds[pid]}\n`).join(''))
}

test('RESTARTFIX8 finding 1: the old session ends with the claudes its caller names, and nothing else that runs below it', async () => {
  // Which of those a Restart may end takes a look at the folder each runs in (ownClaudesInFolder), so it
  // is the caller's to say. Round 7 ended every claude below: a lane, another agent.
  const w = world({ procs: [...world().procs.values(), SECOND, THIRD] })
  const noted = { pid: SECOND.pid, command: SECOND.command, startedAtMs: SECOND.startedAtMs }
  assert.deepEqual(await w.run([], [noted]), { ended: true, gone: { pids: [10, 20, 30, 21], atMs: T0 } })
  assert.deepEqual(w.kills, ['SIGTERM 10', 'SIGTERM 20', 'SIGTERM 30', 'SIGTERM 21'])
  assert.deepEqual([...w.procs.keys()], [15, 40, 50, 60, 41], "its job, the claude nobody named and the other agent's session are left alone")
  const none = world({ procs: [...world().procs.values(), SECOND, THIRD] })
  assert.equal((await none.run()).ended, true)
  assert.deepEqual(none.kills, ['SIGTERM 10', 'SIGTERM 20', 'SIGTERM 30'])
})

test("RESTARTFIX8 finding 1: ownClaudesInFolder names the agent's own claudes in its own folder, and no lane, no other agent, nothing elsewhere", async () => {
  const HERE = '/agents/ava'
  const at = (min: number) => T0 - min * MIN
  const procs: Proc[] = [
    ...world().procs.values(), SECOND, THIRD,
    // Started by its own claude, in another folder.
    { pid: 22, ppid: 20, command: 'claude -p notes', startedAtMs: at(9) },
    // A person's lane: the agent's connector starts its supervisor, that one starts their claude.
    { pid: 70, ppid: 30, command: 'node /home/kc/plugin/bin/hoai-lane.mjs run --assistant 912 --lane 7', startedAtMs: at(40) },
    { pid: 71, ppid: 70, command: 'expect -c y', startedAtMs: at(40) },
    { pid: 72, ppid: 71, command: 'claude --session-id z', startedAtMs: at(40) },
    // Another agent, started from its own claude's shell.
    { pid: 80, ppid: 40, command: '/opt/node/bin/node "/home/kc/plugin/bin/hoai-core.mjs" --keep-alive', startedAtMs: at(30) },
    { pid: 81, ppid: 80, command: 'claude --session-id w', startedAtMs: at(30) },
  ]
  const cwds: Record<number, string> = { 20: HERE, 21: HERE, 41: `${HERE}/`, 22: '/home/kc/notes', 60: HERE, 72: '/lanes/7/work', 81: '/agents/bea' }
  const roots = [10, 20, 30].map((pid) => ({ pid, startedAtMs: procs.find((p) => p.pid === pid)!.startedAtMs }))
  const ask = async (over: Record<string, unknown> = {}, list: Proc[] = procs, where = cwds, asked: string[] = []) =>
    (await ownClaudesInFolder({ processes: list, roots, cwd: HERE, platform: 'darwin', exec: runsIn(where, asked) as any, realpath: (p: string) => p, pidAlive: () => true, ...over }))?.map((p) => p.pid).sort((a, b) => a - b) ?? null
  const asked: string[] = []
  assert.deepEqual(await ask({}, procs, cwds, asked), [21, 41])
  assert.deepEqual(asked.map((line) => line.replace(/-p (\S+)/, (_, pids) => `-p ${pids.split(',').sort().join(',')}`)), ['lsof -a -d cwd -p 21,22,41 -Fn'], 'one question, about its own claudes alone')
  assert.deepEqual(await ask({ platform: 'linux' }), [21, 41])
  assert.deepEqual(await ownClaudesInFolder({ processes: procs, roots: [roots[1]!], cwd: HERE, platform: 'darwin', exec: runsIn({ 21: HERE, 22: '/home/kc/notes', 41: '/home/kc/notes' }) as any, pidAlive: () => true }), [{ pid: 21, command: SECOND.command, startedAtMs: SECOND.startedAtMs }])
  // The session of another supervisor is that supervisor's, also in this very folder.
  assert.deepEqual(await ask({}, procs, { ...cwds, 72: HERE, 81: HERE }), [21, 41])
  // Only a supervisor that RUNS one of the two scripts: a shell or a claude whose text names it is not.
  for (const command of ["/bin/zsh -c 'claude -p \"read bin/hoai-core.mjs\"'", 'bash -lc node /p/bin/hoai-lane.mjs', 'claude -p look at hoai-lane.mjs']) {
    const list = procs.map((p) => (p.pid === 40 ? { ...p, command } : p)).filter((p) => p.pid !== 80)
    assert.deepEqual(await ask({}, list, { ...cwds, 40: '/home/kc/notes' }), [21, 41], command)
  }
  // The folder through a link: by its real path too.
  assert.deepEqual(await ask({ cwd: '/link/ava', realpath: (p: string) => (p === '/link/ava' ? HERE : p) }), [21, 41])
  // RESTARTFIX9: a folder nobody tells, asked twice, is not known. It is no proof that the claude is
  // elsewhere, so the caller may not end the agent on it (round 8 answered "none of them" here).
  const failed = async () => ({ ...answer(1), code: null })
  for (const platform of ['darwin', 'linux']) {
    assert.equal(await ask({ platform }, procs, { 21: HERE }), null, `${platform}: two of three not told`)
    assert.equal(await ask({ platform, exec: failed as any }), null, `${platform}: no answer at all`)
    // One that has ended since runs nowhere, and holds up nothing.
    assert.deepEqual(await ask({ platform, pidAlive: (pid: number) => pid === 21 }, procs, { 21: HERE }), [21], `${platform}: the others have ended`)
    // One an earlier look was told of is not asked about again, unless its number was handed out since.
    const known = [22, 41].map((pid) => ({ pid, startedAtMs: procs.find((p) => p.pid === pid)!.startedAtMs! }))
    assert.deepEqual(await ask({ platform, known }, procs, { 21: HERE }), [21], `${platform}: the others are known`)
    assert.equal(await ask({ platform, known: known.map((k) => ({ ...k, startedAtMs: k.startedAtMs - 1 })) }, procs, { 21: HERE }), null, `${platform}: the number of another program`)
  }
  // The second question is only about the ones the first did not tell.
  asked.length = 0
  let first = true
  const halfThenAll = async (file: string, args: string[]) => {
    const where = first ? { 21: HERE, 22: cwds[22]! } : cwds
    first = false
    return (runsIn(where, asked) as any)(file, args)
  }
  assert.deepEqual(await ask({ exec: halfThenAll as any }), [21, 41])
  assert.equal(asked.length, 2)
  assert.equal(asked[1], 'lsof -a -d cwd -p 41 -Fn')
  // Windows says of no process where it runs, and no start there waits for another claude.
  asked.length = 0
  assert.deepEqual(await ask({ platform: 'win32' }, procs, cwds, asked), [])
  assert.deepEqual(asked, [])
  // Nothing below it, or no listing: nothing is asked.
  asked.length = 0
  assert.deepEqual(await ask({}, [...world().procs.values()], cwds, asked), [])
  assert.deepEqual(await ask({ processes: null }, procs, cwds, asked), [])
  assert.deepEqual(asked, [])
  // Not provably its own: a number handed out again (older than the claude it sits under), a start that
  // cannot be read, one under the computer's first process, one below another agent's claude.
  for (const [name, second] of [
    ['older than its parent', { ...SECOND, startedAtMs: T0 - 90 * MIN }],
    ['its start was not read', { ...SECOND, startedAtMs: null }],
    ["under the computer's first process", { ...SECOND, ppid: 1 }],
    ["below another agent's claude", { ...SECOND, ppid: 60 }],
  ] as Array<[string, Proc]>) assert.deepEqual(await ask({}, [...world().procs.values(), second]), [], name)
})

test('finding 4: a second claude noted at the first look is ended after its parent is gone, only while it is the same process', async () => {
  // The agent's claude went down when its launcher was asked: the second one sits under the first
  // process by now, and nothing in this listing ties it to the agent. What was noted before does.
  const after = [...world().procs.values()].filter((p) => p.pid === 50 || p.pid === 60)
  const noted = { pid: SECOND.pid, command: SECOND.command, startedAtMs: SECOND.startedAtMs }
  const w = world({ procs: [...after, { ...SECOND, ppid: 1 }] })
  assert.deepEqual(await w.run([], [noted]), { ended: true, gone: { pids: [21], atMs: T0 } })
  assert.deepEqual(w.kills, ['SIGTERM 21'])
  for (const [name, now] of [
    ['another command line on its number', { ...SECOND, ppid: 1, command: 'claude' }],
    ['another start on its number', { ...SECOND, ppid: 1, startedAtMs: T0 - MIN }],
    ['a start that cannot be read', { ...SECOND, ppid: 1, startedAtMs: null }],
  ] as Array<[string, Proc]>) {
    const other = world({ procs: [...after, now] })
    assert.equal((await other.run([], [noted])).ended, true, name)
    assert.deepEqual(other.kills, [], name)
  }
  // One that ignores SIGTERM is ended with SIGKILL, as the rest of the session is.
  const deaf = world({ procs: [...after, { ...SECOND, ppid: 1 }], deaf: [21] })
  assert.equal((await deaf.run([], [noted])).ended, true)
  assert.deepEqual(deaf.kills, ['SIGTERM 21', 'SIGKILL 21'])
})

test('finding 4: askOwnClaudesToEnd asks the noted ones that are the same process still, and no other', async () => {
  const procs: Proc[] = [{ ...SECOND, ppid: 1 }, { pid: 22, ppid: 1, command: 'claude -p other', startedAtMs: T0 - MIN }, { pid: 60, ppid: 50, command: 'claude --resume y', startedAtMs: T0 - 61 * MIN }]
  const kills: string[] = []
  const logs: string[] = []
  const ask = (recorded: unknown, listed: Proc[] | null = procs) =>
    askOwnClaudesToEnd({ recorded: recorded as any, relist: async () => listed, kill: (pid: number, signal: string) => void (signal === 'SIGCONT' || kills.push(`${signal} ${pid}`)), log: (line: string) => logs.push(line), id: '912', platform: 'darwin' })
  const noted = [{ pid: 21, command: SECOND.command, startedAtMs: SECOND.startedAtMs }, { pid: 22, command: 'claude -p other', startedAtMs: T0 - 2 * MIN }, { pid: 23, command: 'claude -p gone', startedAtMs: T0 - MIN }]
  assert.deepEqual(await ask(noted), [{ what: 'claude below its own', pid: 21, command: SECOND.command, startedAtMs: SECOND.startedAtMs }])
  assert.deepEqual(kills, ['SIGTERM 21'])
  assert.match(logs.join('\n'), /restart 912: SIGTERM to claude below its own 21/)
  // Nothing noted, or a listing that cannot be read: nothing is asked, and nothing is listed for nothing.
  kills.length = 0
  let listings = 0
  assert.deepEqual(await askOwnClaudesToEnd({ recorded: [], relist: async () => (listings += 1, procs), kill: () => {}, id: '912' }), [])
  assert.equal(listings, 0)
  assert.deepEqual(await ask(noted, null), [])
  assert.deepEqual(kills, [])
})

test('finding 4: ownClaudesStillThere names the noted ones that are the same process still, by pid, command and start', () => {
  const noted = [{ pid: 21, command: SECOND.command, startedAtMs: SECOND.startedAtMs }, { pid: 41, command: THIRD.command, startedAtMs: THIRD.startedAtMs }]
  const there = (list: unknown, recorded: unknown = noted) => ownClaudesStillThere(recorded as any, list as any).map((p: any) => p.pid)
  assert.deepEqual(there([{ ...SECOND, ppid: 1 }, THIRD]), [21, 41], 'whoever its parent is by now')
  assert.deepEqual(ownClaudesStillThere(noted, [{ ...SECOND, ppid: 1 }]), [{ pid: 21, command: SECOND.command, startedAtMs: SECOND.startedAtMs }])
  assert.deepEqual(there([{ ...SECOND, command: 'claude' }, { ...THIRD, startedAtMs: T0 }]), [], 'a number that changed hands')
  assert.deepEqual(there([{ ...SECOND, startedAtMs: null }]), [], 'a start that was not read')
  assert.deepEqual(there([]), [])
  // A listing that could not be read, or nothing noted: none, and nothing throws.
  assert.deepEqual(there(null), [])
  assert.deepEqual(there([SECOND], null), [])
  assert.deepEqual(there([SECOND], []), [])
  // Never the first process of the computer, and never the Helper itself.
  assert.deepEqual(there([{ pid: 1, command: 'claude', startedAtMs: 5 }, { pid: process.pid, command: 'claude', startedAtMs: 5 }], [{ pid: 1, command: 'claude', startedAtMs: 5 }, { pid: process.pid, command: 'claude', startedAtMs: 5 }]), [])
})

test('finding 4: on Windows nothing waits for another claude in the folder, so none below its own is ended there', async () => {
  const noted = [{ pid: 21, command: SECOND.command, startedAtMs: SECOND.startedAtMs }]
  const own = { pid: 20, command: 'claude --resume x', startedAtMs: T0 - 60 * MIN }
  // Its launcher gone, so that only its claude and its connector are named: the same listing on both.
  const noLauncher = [...world().procs.values()].filter((p) => p.pid !== 10 && p.pid !== 15).map((p) => (p.pid === 20 ? { ...p, ppid: 1 } : p))
  const win = world({ procs: [...noLauncher, SECOND], platform: 'win32' })
  const out = await win.run([own], noted)
  assert.equal(win.kills.some((k) => / 21$/.test(k)), false, `a claude below its own was signalled: ${win.kills.join(', ')}, ${JSON.stringify(out)}`)
  assert.equal(win.procs.has(21), true)
  // Control: the same on a Mac ends it with the session.
  const mac = world({ procs: [...noLauncher, SECOND] })
  await mac.run([own], noted)
  assert.equal(mac.kills.includes('SIGTERM 21'), true)
})

test('finding 4: ownClaudesBelow is every claude below a proven process, link by link, and never the proven ones themselves', () => {
  const procs = [...world().procs.values(), SECOND, THIRD, { pid: 42, ppid: 41, command: 'claude -p deeper', startedAtMs: T0 - 4 * MIN }]
  const root = (pid: number) => ({ pid, startedAtMs: procs.find((p) => p.pid === pid)!.startedAtMs })
  const pids = (roots: Array<{ pid: number; startedAtMs: number | null }>, list: unknown = procs) => ownClaudesBelow(list as any, roots).map((p: any) => p.pid).sort((a: number, b: number) => a - b)
  assert.deepEqual(pids([root(20)]), [21, 41, 42])
  assert.deepEqual(pids([root(10)]), [20, 21, 41, 42], 'below its launcher: its claude too, which the caller has named already')
  assert.deepEqual(pids([root(10), root(20), root(30)]), [21, 41, 42], 'a root is never in the answer, whichever other root it sits under')
  assert.deepEqual(pids([root(50)]), [60], "another agent's launcher has its own")
  // A root is its pid AND its start: another process on that number has no children here.
  assert.deepEqual(pids([{ pid: 20, startedAtMs: T0 }]), [])
  assert.deepEqual(pids([{ pid: 20, startedAtMs: null }]), [])
  assert.deepEqual(pids([]), [])
  assert.deepEqual(pids([root(20)], null), [])
  // A link whose start is older than its parent's, or unread, ends the walk there: 42 is not reached through it.
  assert.deepEqual(pids([root(20)], procs.map((p) => (p.pid === 41 ? { ...p, startedAtMs: T0 - 50 * MIN } : p))), [21, 41, 42], 'the same second as its parent is not older')
  assert.deepEqual(pids([root(20)], procs.map((p) => (p.pid === 41 ? { ...p, startedAtMs: T0 - 55 * MIN } : p))), [21], '41 is older than the job it sits under')
  assert.deepEqual(pids([root(20)], procs.map((p) => (p.pid === 40 ? { ...p, startedAtMs: null } : p))), [21])
})

test('liveAgentDaemonPid: a number the old session gave up is not its daemon, unless a record written since says so (RESTARTFIX2 finding 2)', () => {
  const gone = { pids: [30], atMs: T0 }
  const at = (over: { state?: number; lock?: number }) =>
    memoryFs({
      ...(over.state === undefined ? {} : { [`${PLUGIN_STATE}/agent-state.json`]: stateBody({ updatedAt: new Date(over.state).toISOString() }) }),
      ...(over.lock === undefined ? {} : { [`${ROW.credentialsPath}.lock`]: JSON.stringify({ pid: 30, heartbeatAt: over.lock }) }),
    })
  const ask = (files: { state?: number; lock?: number }, ended: typeof gone | null) => liveAgentDaemonPid(ROW, { fs: at(files), now: T0 + 5_000, pidAlive: () => true, gone: ended })
  for (const before of [{ state: T0 - 1_000 }, { lock: T0 - 1_000 }, { state: T0 - 1_000, lock: T0 - 1_000 }]) {
    assert.equal(ask(before, null), 30, 'control')
    assert.equal(ask(before, gone), null, JSON.stringify(before))
    assert.equal(ask(before, { ...gone, pids: [31] }), 30, 'a number that was not ended')
  }
  // The agent's new daemon can be handed the old one's number.
  assert.equal(ask({ state: T0 + 1_000 }, gone), 30)
  assert.equal(ask({ lock: T0 + 1_000 }, gone), 30)
})

test('endOldSession: what ignores SIGTERM gets SIGKILL, but never the process that took its number meanwhile', async () => {
  const deaf = world({ deaf: [10] })
  assert.equal((await deaf.run()).ended, true)
  assert.deepEqual(deaf.kills.slice(-1), ['SIGKILL 10'])
  // The launcher ended at SIGTERM and its number went to another agent's launcher within the grace.
  const reused = world({ onTerm: (procs) => procs.set(10, { pid: 10, ppid: 1, command: CORE, startedAtMs: T0 + 1_000 }) })
  assert.equal((await reused.run()).ended, true)
  assert.equal(reused.kills.some((k) => k.startsWith('SIGKILL')), false, JSON.stringify(reused.kills))
})

test('the Windows restart helper\'s lock is the one lib/marker-takeover.mjs writes', () => {
  assert.equal(HANDOFF_LOCK_FILE_NAME, markerTakeover.HANDOFF_LOCK_FILE_NAME)
  assert.equal(HANDOFF_LOCK_STALE_MS, markerTakeover.HANDOFF_LOCK_STALE_MS)
})

test('RESTARTFIX5: nothing is left that works out, from outside, how an agent was started', () => {
  // Rounds 1 to 4 read a service back, cut up what `ps -E` prints and judged a launch record, to plan a
  // start. The owner's Restart now works from the agent's own start record alone (lib/start-record.mjs).
  for (const name of ['planStoppedStart', 'recipeStartBlocker', 'recipeOnly', 'pluginBlocker', 'startEnvFor']) assert.equal(name in agentRestart, false, name)
  for (const name of ['ownEnvOf', 'launcherKeepsAlive']) assert.equal(name in launcherTakeover, false, name)
})

test('a text is read back from a .vbs string as it was written', () => {
  const line = '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\Jürgen "J"\\plugin"'
  assert.equal(readVbsString(vbsString(line)), line, 'both ways')
  assert.equal(readVbsString('shell'), null)
})
