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

import { HANDOFF_LOCK_FILE_NAME, HANDOFF_LOCK_STALE_MS, endOldSession, launcherKeepsAlive, ownEnvOf, restartNotCarriedOut } from '../lib/launcher-takeover.mjs'
import { agentTaskSpec } from '../lib/agent-task-win32.mjs'
import { readVbsString, vbsString } from '../lib/win32-script-text.mjs'
import * as markerTakeover from '../lib/marker-takeover.mjs'
import { isProvenHoaiLauncher, isSupervisorWriter, parseSupervisorRecord } from '../lib/agent-inventory.mjs'
import { liveAgentDaemonPid, planStoppedStart } from '../lib/agent-restart.mjs'
import { supervisorFileBody } from '../bin/hoai-core.mjs'
import { memoryFs } from './helpers/memory-fs.ts'
import { fakeAgentTasks } from './helpers/fake-agent-tasks.ts'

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
function world(over: { procs?: Proc[]; files?: Record<string, string>; deaf?: number[]; onTerm?: (procs: Map<number, Proc>) => void; listed?: boolean } = {}) {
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
  const run = (claudes: Array<{ pid: number; command: string; startedAtMs: number | null }> = []) =>
    endOldSession({
      row: ROW,
      claudes,
      platform: 'darwin',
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

test('launcherKeepsAlive: only a proven launcher started with --keep-alive brings its claude back by itself', () => {
  const files = { [`${STATE}/supervisor.json`]: supervisorFileBody(10, new Date(T0 - 60 * MIN).toISOString()) }
  const ask = (command: string, over: { ranMs?: number; alive?: boolean; files?: Record<string, string> } = {}) =>
    launcherKeepsAlive({
      row: ROW,
      platform: 'darwin',
      fs: memoryFs(over.files ?? files),
      execSync: () => ({ code: 0, stdout: ` 10 ${etime(over.ranMs ?? 61 * MIN)} ${command}\n` }),
      now: T0,
      pidAlive: () => over.alive !== false,
    })
  assert.equal(ask(`${CORE} --keep-alive`), true)
  assert.equal(ask(`${CORE} --new --keep-alive`), true)
  for (const [name, got] of [
    ['typed by hand', ask(CORE)],
    ['a longer word', ask(`${CORE} --keep-alive-not`)],
    ['another program', ask('node /x/other.mjs --keep-alive')],
    ['a later process on its number', ask(`${CORE} --keep-alive`, { ranMs: 10 * MIN })],
    ['dead', ask(`${CORE} --keep-alive`, { alive: false })],
    ['no record', ask(`${CORE} --keep-alive`, { files: {} })],
  ] as const) assert.equal(got, false, name)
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

test('planStoppedStart: what starts the agent again without its launcher, or why nothing can', async () => {
  const root = '/home/kc/plugin'
  const recipe = { cwd: '/home/kc/agents/ava', pluginRoot: root, node: 'node' }
  const fs = memoryFs({ [`${root}/bin/hoai-core.mjs`]: 'x' })
  const asked: string[] = []
  const deps = { platform: 'linux', fs, exec: async (file: string, args: readonly string[]) => (asked.push(`${file} ${args.join(' ')}`), answer(1)), uid: 501, pluginRoot: root, nodePath: 'node', hasTmux: true, hasScript: false }
  const agent = { assistantId: '912', home: '/home/kc', stateDir: STATE, supervisor: 'launcher-live', launcherLive: true, service: null, keepalive: null, cwd: recipe.cwd, recipe }
  assert.deepEqual(await planStoppedStart(agent, deps), { via: 'recipe', why: null })
  const why = async (a: any, d: any) => {
    const plan = await planStoppedStart(a, d)
    assert.equal(plan.via, null)
    return String(plan.why)
  }
  assert.match(await why({ ...agent, recipe: null }, deps), /no record of how to start it/)
  assert.match(await why(agent, { ...deps, pluginRoot: '/gone' }), /not on disk/)
  assert.match(await why(agent, { ...deps, hasTmux: false }), /without a window/)
  assert.match(await why({ ...agent, keepalive: { pid: 5, claudePid: 6 } }, deps), /keep-alive script/)
  assert.deepEqual(asked, [], 'no service, nothing to read back')
})

/** The head of a run.sh, quoted as bin/bgos-agent write_run_sh does it. */
const runSh = (over: Record<string, string> = {}) =>
  ['#!/bin/bash', ...Object.entries({ sd: STATE, id: '912', node_bin: '/usr/bin/node', topology: 'clone', plugin_key: '', clone_root: '', ...over }).map(([name, value]) => `${name}=${value || "''"}`), ''].join('\n')

const CANONICAL = (platform: string) => (platform === 'darwin' ? { kind: 'launchd', handle: 'ai.bgos.agent.912', via: 'canonical-file', file: 'x' } : { kind: 'systemd', handle: 'bgos-agent-912', via: 'canonical-file', file: 'x' })

/** What `launchctl print` or `systemctl --user show` says of this HOME's loaded service, with this in its environment. */
function loadedService(platform: string, env: Record<string, string>) {
  const pairs = Object.entries({ HOME: '/home/kc', ...env })
  if (platform === 'darwin') {
    return ['gui/501/ai.bgos.agent.912 = {', '\tpath = /home/kc/Library/LaunchAgents/ai.bgos.agent.912.plist', '\targuments = {', '\t\t/bin/bash', `\t\t${STATE}/run.sh`, '\t}', '', '\tinherited environment = {', '\t\tPATH => /inherited/bin', '\t}', '', '\tenvironment = {', ...pairs.map(([k, v]) => `\t\t${k} => ${v}`), '\t}', '}', ''].join('\n')
  }
  const quoted = pairs.map(([k, v]) => (/\s/.test(v) ? `"${k}=${v}"` : `${k}=${v}`)).join(' ')
  return `LoadState=loaded\nActiveState=active\nFragmentPath=/home/kc/.config/systemd/user/bgos-agent-912.service\nEnvironment=${quoted}\n`
}

test('RESTARTFIX4 finding 2: a service is a way back only when the node and the plugin its run.sh would look for are there now', async () => {
  const plugin = '/home/kc/My Plugins/hoai/1'
  const core = { [`${plugin}/bin/hoai-core.mjs`]: 'x' }
  const node = { '/usr/bin/node': 'x' }
  const record = (dir: string, keys: Record<string, unknown>) => ({ [`${dir}/plugins/installed_plugins.json`]: JSON.stringify({ version: 2, plugins: keys }) })
  const installed = { 'hoai@hoai': [{ scope: 'project', installPath: '/gone' }, { scope: 'user', installPath: plugin }] }
  const market = runSh({ topology: 'marketplace', plugin_key: 'hoai@hoai' })
  const clone = runSh({ clone_root: "/home/kc/My\\ Plugins/hoai/1" })
  type Row = [string, Record<string, string>, Record<string, string>, RegExp | null]
  const rows: Row[] = [
    ['marketplace', { ...core, ...node, ...record('/home/kc/.claude', installed), [`${STATE}/run.sh`]: market }, {}, null],
    ['marketplace, recorded in its own Claude folder', { ...core, ...node, ...record('/home/kc/acc b', installed), [`${STATE}/run.sh`]: market }, { CLAUDE_CONFIG_DIR: '/home/kc/acc b' }, null],
    ["another folder's record is not its own", { ...core, ...node, ...record('/home/kc/.claude', installed), [`${STATE}/run.sh`]: market }, { CLAUDE_CONFIG_DIR: '/home/kc/acc b' }, /plugin its own service starts from is not on disk/],
    ['the recorded plugin was removed', { ...node, ...record('/home/kc/.claude', installed), [`${STATE}/run.sh`]: market }, {}, /plugin its own service starts from/],
    ['not recorded any more', { ...core, ...node, ...record('/home/kc/.claude', {}), [`${STATE}/run.sh`]: market }, {}, /plugin its own service starts from/],
    ['a record that cannot be read', { ...core, ...node, '/home/kc/.claude/plugins/installed_plugins.json': '{', [`${STATE}/run.sh`]: market }, {}, /plugin its own service starts from/],
    ['clone', { ...core, ...node, [`${STATE}/run.sh`]: clone }, {}, null],
    ['a clone that moved, with one plugin installed', { ...core, ...node, ...record('/home/kc/.claude', installed), [`${STATE}/run.sh`]: runSh({ clone_root: '/moved' }) }, {}, null],
    ['a clone that moved, with two', { ...core, ...node, ...record('/home/kc/.claude', { ...installed, 'hoai@other': installed['hoai@hoai'] }), [`${STATE}/run.sh`]: runSh({ clone_root: '/moved' }) }, {}, /plugin its own service starts from/],
    ['its node was upgraded, another is on its PATH', { ...core, '/opt/n/node': 'x', [`${STATE}/run.sh`]: clone }, { PATH: '/usr/bin:/opt/n' }, null],
    ['its node is gone', { ...core, '/inherited/bin/node': 'x', [`${STATE}/run.sh`]: clone }, { PATH: '/usr/bin' }, /node its own service runs on is not on disk/],
    ['its script is gone', { ...core, ...node }, {}, /script its own service starts is not on disk/],
    ['a script too old to name either is not asked', { [`${STATE}/run.sh`]: '#!/bin/bash\nexec hoai\n' }, {}, null],
  ]
  for (const platform of ['darwin', 'linux']) {
    for (const [name, files, env, reason] of rows) {
      const exec = async () => answer(0, loadedService(platform, env))
      const agent = { assistantId: '912', home: '/home/kc', stateDir: STATE, supervisor: 'service', launcherLive: false, service: CANONICAL(platform), keepalive: null, recipe: null }
      const plan = await planStoppedStart(agent, { platform, fs: memoryFs(files), exec, uid: 501 })
      assert.equal(plan.via, reason ? null : 'service', `${platform}, ${name}: ${plan.why}`)
      if (reason) assert.match(String(plan.why), reason, `${platform}, ${name}`)
    }
  }
})

test('RESTARTFIX4 finding 2: a path is read back from run.sh as bash itself quotes it', { skip: process.platform === 'win32' }, async () => {
  for (const root of ['/home/kc/plain', "/home/kc/It's a (test) & $more", '/home/kc/a"b','/home/kc/Müller/日本', '/home/kc/tab\there']) {
    for (const LC_ALL of ['C', 'en_US.UTF-8']) {
      const quoted = execFileSync('bash', ['-c', "printf '%q' \"$1\"", '-', root], { encoding: 'utf8', env: { PATH: process.env.PATH, LC_ALL } })
      const files = { [`${root}/bin/hoai-core.mjs`]: 'x', '/usr/bin/node': 'x', [`${STATE}/run.sh`]: runSh({ clone_root: quoted }) }
      const agent = { assistantId: '912', home: '/home/kc', stateDir: STATE, supervisor: 'service', launcherLive: false, service: CANONICAL('linux'), keepalive: null, recipe: null }
      const plan = await planStoppedStart(agent, { platform: 'linux', fs: memoryFs(files), exec: async () => answer(0, loadedService('linux', {})), uid: 501 })
      assert.equal(plan.via, 'service', `${LC_ALL} ${quoted}: ${plan.why}`)
    }
  }
})

test('RESTARTFIX4 finding 2: a Windows task is a way back only when the node and the plugin its launcher names are there now', async () => {
  const home = 'C:\\Users\\Jürgen "J"'
  const root = `${home}\\plugin`
  const nodePath = 'C:\\Program Files\\nodejs\\node.exe'
  const spec = agentTaskSpec({ assistantId: '912', home: 'C:\\Users\\Jürgen', nodePath, pluginRoot: 'C:\\Users\\Jürgen\\plugin', cwd: 'C:\\a' })
  const core = 'C:\\Users\\Jürgen\\plugin\\bin\\hoai-core.mjs'
  assert.equal(readVbsString(vbsString(`"${nodePath}" "${root}"`)), `"${nodePath}" "${root}"`, 'both ways')
  assert.equal(readVbsString('shell'), null)
  const all = { ...Object.fromEntries(spec.files.map((f) => [f.path, f.content])), [core]: 'x', [nodePath]: 'x' }
  const without = (path: string) => Object.fromEntries(Object.entries(all).filter(([p]) => p !== path))
  const rows: Array<[string, Record<string, string>, RegExp | null]> = [
    ['all there', all, null],
    ['the plugin is gone', without(core), /plugin its own Windows task starts from is not on disk/],
    ['the node is gone', without(nodePath), /node its own Windows task runs on is not on disk/],
    ['its script is gone', without(spec.launcherPath), /script its own Windows task starts is not on disk/],
    ['its script is not the one we write', { ...all, [spec.launcherPath]: 'WScript.Quit 0' }, /could not be read/],
  ]
  for (const [name, files, reason] of rows) {
    const fs = memoryFs(files)
    const tasks = fakeAgentTasks({ fs })
    tasks.seed.task(spec.taskName, spec.launcherPath, { description: 'HOAI agent 912, installed from home=C:\\Users\\Jürgen' })
    const agent = { assistantId: '912', home: 'C:\\Users\\Jürgen', stateDir: spec.stateDir, supervisor: 'service', launcherLive: false, service: { kind: 'schtasks', handle: spec.taskName, via: 'canonical-file', file: null }, keepalive: null, recipe: null }
    const plan = await planStoppedStart(agent, { platform: 'win32', fs, exec: tasks.exec as any, uid: null })
    assert.equal(plan.via, reason ? null : 'task', `${name}: ${plan.why}`)
    if (reason) assert.match(String(plan.why), reason, name)
  }
})

test('RESTARTFIX4 finding 2: a launch record is a way back only when its node and Claude Code can be found', async () => {
  const root = '/home/kc/plugin'
  const agent = { assistantId: '912', home: '/home/kc', stateDir: STATE, supervisor: 'launcher-live', launcherLive: true, service: null, keepalive: null, cwd: '/a', recipe: { cwd: '/a', pluginRoot: root, node: '/old/node' } }
  const core = { [`${root}/bin/hoai-core.mjs`]: 'x' }
  const ask = async (files: Record<string, string>, over: any = {}) =>
    (await planStoppedStart(agent, { platform: 'linux', fs: memoryFs({ ...core, ...files }), exec: async () => answer(1), uid: 501, pluginRoot: root, nodePath: '/new/node', hasTmux: true, hasScript: false, env: {}, ...over })).why
  assert.equal(await ask({ '/new/node': 'x' }), null)
  assert.equal(await ask({ '/old/node': 'x' }), null, "the record's own node, when the Helper's was upgraded away")
  assert.match(String(await ask({})), /node it would run on is not on disk/)
  const node = { '/new/node': 'x' }
  assert.match(String(await ask(node, { env: { PATH: '/usr/bin:/b' } })), /Claude Code could not be found/)
  assert.equal(await ask({ ...node, '/b/claude': 'x' }, { env: { PATH: '/usr/bin:/b' } }), null)
  assert.equal(await ask(node, { env: { PATH: '/usr/bin' }, ownEnv: { PATH: '/own' } }), null, 'it runs with that environment now')
})

test("ownEnvOf: the environment of the agent's proven launcher, and never anyone else's", () => {
  const CLAIM = { [`${STATE}/supervisor.json`]: supervisorFileBody(10, new Date(T0 - MIN).toISOString()) }
  const row = { ...ROW, home: '/home/kc' }
  type Over = { command?: string; env?: string; home?: string; claudes?: Array<{ pid: number }>; files?: Record<string, string>; full?: string }
  const ask = (platform: string, over: Over = {}) => {
    const command = over.command ?? CORE
    const env = over.env ?? `PATH=/a b:/c HOME=${over.home ?? '/home/kc'} ANTHROPIC_API_KEY=k=1 EMPTY= NOTE=one two\\012three NAME=MM-CM-<ller`
    const asked: string[] = []
    const execSync = (file: string, args: string[]) => {
      asked.push(`${file} ${args.join(' ')}`)
      if (args.some((a) => a.includes('etime='))) return { code: 0, stdout: ` 10 ${etime(MIN)} ${command}\n` }
      return { code: 0, stdout: args.includes('-E') ? (over.full ?? `${command} ${env}\n`) : `${command}\n` }
    }
    const nul = env.replace('\\012', '\n').split(/ (?=[A-Z_]+=)/).join('\0')
    const fs = memoryFs({ ...(over.files ?? CLAIM), '/proc/10/environ': nul, '/proc/20/environ': nul, '/proc/10/cmdline': command.split(' ').join('\0') })
    return { got: ownEnvOf({ row, claudes: over.claudes, platform, fs, execSync, now: T0, pidAlive: (pid: number) => pid === 10 || pid === 20 } as any), asked }
  }
  const expected = { PATH: '/a b:/c', HOME: '/home/kc', ANTHROPIC_API_KEY: 'k=1', EMPTY: '', NOTE: 'one two\nthree' }
  const mac = ask('darwin')
  assert.deepEqual(mac.got, expected, `what ps mangled is left out; ${mac.asked}`)
  for (const platform of ['darwin', 'linux']) {
    assert.equal(ask(platform).got?.ANTHROPIC_API_KEY, 'k=1', platform)
    assert.equal(ask(platform, { home: '/home/other' }).got, null, `${platform}: another home`)
    assert.equal(ask(platform, { files: {} }).got, null, `${platform}: no launcher, no claude`)
    assert.equal(ask(platform, { files: {}, claudes: [{ pid: 20 }] }).got?.ANTHROPIC_API_KEY, 'k=1', `${platform}: its proven claude`)
    assert.equal(ask(platform, { command: 'vim notes.txt' }).got, null, `${platform}: the number was handed out again`)
  }
  assert.equal(ask('darwin', { full: 'something else HOME=/home/kc PATH=/x\n' }).got, null, 'another process between the two reads')
  assert.equal(ask('win32').got, null)
})

test('planStoppedStart: a service or task is read back first, and only one that can start the agent counts', async () => {
  const root = '/home/kc/plugin'
  const unit = 'bgos-agent-912'
  const canonical = { kind: 'systemd', handle: unit, via: 'canonical-file', file: 'x' }
  // A job some other tool installed, found by its folder: it records no HOME this reader knows.
  const found = { kind: 'systemd', handle: 'my-agent', via: 'working-directory', file: 'x' }
  const show = (load: string, home = '/home/kc') => answer(0, `LoadState=${load}\nActiveState=inactive\nFragmentPath=${home}/.config/systemd/user/${unit}.service\nEnvironment=HOME=${home}\n`)
  const bespoke = (load: string) => answer(0, `LoadState=${load}\nActiveState=active\nFragmentPath=/etc/x\n`)
  const rows: Array<[string, any, ReturnType<typeof answer>, RegExp | null]> = [
    ["this HOME's", canonical, show('loaded'), null],
    ['not loaded', canonical, show('not-found'), /not loaded/],
    ['a unit file systemd refuses', canonical, show('bad-setting'), /not loaded/],
    ["another HOME's", canonical, show('loaded', '/home/other'), /another home folder/],
    ['no answer', canonical, answer(1), /could not be read/],
    ['another tool\'s, loaded', found, bespoke('loaded'), null],
    ['another tool\'s, gone', found, bespoke('not-found'), /not loaded/],
    ['another tool\'s, no answer', found, answer(1), /could not be read/],
  ]
  for (const [name, service, read, reason] of rows) {
    const opts: any[] = []
    const deps = { platform: 'linux', fs: memoryFs({ [`${root}/bin/hoai-core.mjs`]: 'x', [`${STATE}/run.sh`]: runSh({ clone_root: root }), '/usr/bin/node': 'x' }), exec: async (_f: string, args: readonly string[], o: any) => (opts.push([args[1], o?.timeoutMs]), read), uid: 501, pluginRoot: root, hasTmux: true, hasScript: false }
    const agent = { assistantId: '912', home: '/home/kc', stateDir: STATE, supervisor: 'service', launcherLive: true, service, keepalive: null, recipe: { cwd: '/a', pluginRoot: root, node: 'node' } }
    const plan = await planStoppedStart(agent, deps)
    const without = await planStoppedStart({ ...agent, recipe: null }, deps)
    if (!reason) {
      assert.deepEqual([plan, without], [{ via: 'service', why: null }, { via: 'service', why: null }], name)
    } else {
      assert.equal(plan.via, 'recipe', name)
      assert.match(String(plan.why), reason, name)
      assert.equal(without.via, null, name)
      assert.match(String(without.why), reason, name)
      assert.match(String(without.why), /no record of how to start it/, name)
    }
    // Only read, and never waited for past the job's own time.
    assert.deepEqual(opts.map(([action]) => action), ['show', 'show'], name)
    assert.ok(opts.every(([, timeoutMs]) => timeoutMs > 0 && timeoutMs <= 30_000), name)
  }
})
