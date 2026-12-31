/**
 * lib/deaf-relaunch.mjs: when hoai starts a claude again whose channel never came up.
 * Pure rules on a clock the test holds; the launcher that follows them is in hoai-core.backboot.test.ts.
 *
 * Run: npx tsx --test test/deaf-relaunch.test.ts
 */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { fileMtimeMs, sessionTranscriptPath } from '../bin/hoai-core.mjs'
import { namedSession, sessionActivityMs } from '../lib/claude-preseed.mjs'
import { CONNECT_LIMIT_MS, DEAF_RETRY_WAITS_MS, EARLY_LOOK_MS, HEARTBEAT_WAIT_MS, MAX_FREE_RELAUNCHES, QUIET_MS, UNGUARDED_TRIES, connectRanOut, decideDeafRelaunch, heartbeatWaitMs, launchedClaudePids, missingPluginFiles, pluginStillStarting } from '../lib/deaf-relaunch.mjs'
import { CHANNEL_CORE_FILES } from '../lib/keepalive-plan.mjs'
import { readChildProcesses } from '../lib/launcher-liveness.mjs'

const MIN = 60_000
const HOUR = 60 * MIN
const T0 = Date.UTC(2026, 10, 21, 18, 57, 0)
const look = (over: Record<string, unknown> = {}) =>
  decideDeafRelaunch({ now: T0, deafAtMs: T0, tries: 0, free: 0, skipped: false, budgetFreeAtMs: null, ...over } as never)

test('the connect limit is 2 minutes, and the first look comes after a slow start could still have connected', () => {
  assert.equal(CONNECT_LIMIT_MS, 2 * MIN)
  assert.equal(HEARTBEAT_WAIT_MS, 4 * MIN)
  assert.equal(heartbeatWaitMs({}), 4 * MIN)
  assert.equal(heartbeatWaitMs({ MCP_TIMEOUT: '120000' }), 4 * MIN)
  assert.equal(heartbeatWaitMs({ MCP_TIMEOUT: '5000' }), 4 * MIN, 'a shorter limit of the owner never hurries the look')
  assert.equal(heartbeatWaitMs({ MCP_TIMEOUT: '600000' }), 12 * MIN, 'a longer limit of the owner is waited out')
  assert.equal(heartbeatWaitMs({ MCP_TIMEOUT: '9999999999' }), 60 * MIN, 'never longer than an hour: a timer that long would fire at once')
  for (const junk of ['', 'soon', '-1', undefined]) assert.equal(heartbeatWaitMs({ MCP_TIMEOUT: junk }), 4 * MIN, String(junk))
})

test('a failure noted once this start could have run out of time is its own; one noted before is another session\'s', () => {
  assert.equal(EARLY_LOOK_MS, 60_000, 'the early look comes once claude\'s own connect must be over: up to a minute to reach the plugin, then the limit')
  const ranOut = (atMs: number | null, waitMs = HEARTBEAT_WAIT_MS) => connectRanOut({ failure: atMs === null ? null : { atMs }, startedAt: T0, waitMs })
  assert.equal(ranOut(T0 + CONNECT_LIMIT_MS), true)
  assert.equal(ranOut(T0 + CONNECT_LIMIT_MS + 20_000), true)
  assert.equal(ranOut(T0 + CONNECT_LIMIT_MS - 1), false)
  assert.equal(ranOut(T0 - MIN), false, 'from before this start')
  assert.equal(ranOut(null), false, 'nothing noted')
  assert.equal(ranOut(T0 + 3 * MIN, 12 * MIN), false, 'an owner\'s longer limit is not over yet')
})

test('past its first three a launch whose plugin files are missing is not started again: no relaunch brings a file back; once they are back it is', () => {
  const gone = ['bin/bgos-launch.mjs']
  assert.equal(look({ tries: UNGUARDED_TRIES - 1, deafAtMs: T0 - HOUR, missing: gone }).act, true, 'the three any deaf launch gets are made')
  assert.deepEqual(look({ tries: UNGUARDED_TRIES, missing: gone, now: T0 + 5 * HOUR }), { act: false, free: false, atMs: null, stopped: true })
  assert.equal(look({ tries: UNGUARDED_TRIES, skipped: true, missing: gone, now: T0 + 5 * HOUR }).act, false, 'nor one that met the remembered failure')
  assert.equal(look({ tries: UNGUARDED_TRIES, missing: [], now: T0 + 5 * HOUR }).act, true, 'nothing missing')
  assert.equal(look({ tries: UNGUARDED_TRIES, missing: null, now: T0 + 5 * HOUR }).act, true, 'nobody can tell')
})

test('the plugin files a launch needs are looked for beside the launcher itself, and only a file proven gone is named', () => {
  const manifest = JSON.stringify({ mcpServers: {
    bgos: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/bin/bgos-launch.mjs', '${CLAUDE_PLUGIN_ROOT}/server.ts', '${CLAUDE_PLUGIN_ROOT}/bin/extra.mjs'] },
    'hoai-browser': { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/bin/browser-extra.mjs'] },
  } })
  const disk = (root: string, sep: string, gone: string[]) => {
    const here = new Set([...CHANNEL_CORE_FILES, 'bin/extra.mjs', 'bin/browser-extra.mjs'].filter((rel) => !gone.includes(rel)).map((rel) => [root, ...rel.split('/')].join(sep)))
    return { exists: (p: string) => here.has(p), readFile: (p: string) => (p === [root, '.claude-plugin', 'plugin.json'].join(sep) ? manifest : null) }
  }
  assert.deepEqual(missingPluginFiles({ scriptDir: '/plug/bin', ...disk('/plug', '/', []) }), [])
  assert.deepEqual(missingPluginFiles({ scriptDir: '/plug/bin', ...disk('/plug', '/', ['bin/bgos-launch.mjs', 'bin/extra.mjs']) }), ['bin/bgos-launch.mjs', 'bin/extra.mjs'])
  assert.deepEqual(missingPluginFiles({ scriptDir: 'C:\\plug\\bin', ...disk('C:\\plug', '\\', ['server.ts']) }), ['server.ts'])
  assert.deepEqual(missingPluginFiles({ scriptDir: '/plug/bin', ...disk('/plug', '/', ['bin/hoai-browser-launch.mjs', 'bin/hoai-browser-mcp.mjs', 'bin/browser-extra.mjs']) }), [], 'the other server\'s files: without them the channel still hears')
  assert.deepEqual(missingPluginFiles({ scriptDir: '/plug/bin', exists: (p: string) => p === '/plug/bin/hoai-core.mjs', readFile: () => null }), ['.claude-plugin/plugin.json', 'server.ts', 'bin/bgos-launch.mjs'], 'with no manifest to read, the channel\'s own three')
  assert.equal(missingPluginFiles({ scriptDir: '/plug/bin', ...disk('/plug', '/', ['bin/hoai-core.mjs', 'server.ts']) }), null, 'a view in which the running launcher itself is gone proves nothing')
  assert.equal(missingPluginFiles({ scriptDir: '/plug/bin', exists: () => false, readFile: () => null }), null, 'nor one that sees no file at all')
  assert.deepEqual(missingPluginFiles({ scriptDir: '/plug/bin', exists: () => { throw new Error('EACCES') }, readFile: () => null }), [], 'a file that cannot be looked at is not missing')
  assert.equal(missingPluginFiles({ scriptDir: '', ...disk('/plug', '/', []) }), null)
})

test('the first deaf start is started again at once, the next ones further apart, never more than an hour, and never the last time', () => {
  assert.deepEqual(look(), { act: true, free: false, atMs: T0 })
  assert.deepEqual([...DEAF_RETRY_WAITS_MS], [0, 10 * MIN, 20 * MIN, 40 * MIN, 60 * MIN])
  for (const [tries, wait] of [[1, 10], [2, 20], [3, 40], [4, 60], [5, 60], [500, 60]] as const) {
    assert.deepEqual(look({ tries }), { act: false, free: false, atMs: T0 + wait * MIN }, `after ${tries}`)
    assert.equal(look({ tries, now: T0 + wait * MIN - 1 }).act, false, `after ${tries}, a moment early`)
    assert.equal(look({ tries, now: T0 + wait * MIN }).act, true, `after ${tries}, on time`)
  }
})

test('never more than 3 of them in an hour, whatever the hour', () => {
  const at: number[] = []
  let now = T0
  for (let tries = 0; tries < 12; tries++) {
    // Each start is looked at once its wait is over, then every minute until it is started again.
    const deafAtMs = (now += HEARTBEAT_WAIT_MS)
    for (let minutes = 0; !look({ now, deafAtMs, tries }).act; minutes++) {
      assert.ok(minutes < 24 * 60, `start ${tries + 1} comes within a day`)
      now += MIN
    }
    at.push(now)
  }
  assert.ok(now - T0 < 13 * HOUR, 'and it goes on')
  for (const start of at) assert.ok(at.filter((t) => t >= start && t - start < 60 * MIN).length <= 3, new Date(start).toISOString())
})

test('a start that never tried the plugin (the failure was still remembered) is started again at once and counts for nothing', () => {
  assert.deepEqual(look({ skipped: true, tries: 3 }), { act: true, free: true, atMs: T0 })
  assert.deepEqual(look({ skipped: true, tries: 1, budgetFreeAtMs: T0 + 30 * MIN }), { act: true, free: true, atMs: T0 }, 'a full hourly budget does not hold it')
})

test('those free starts end too: after 3 in a row the ordinary waits apply', () => {
  assert.equal(MAX_FREE_RELAUNCHES, 3)
  assert.deepEqual(look({ skipped: true, free: 3, tries: 1 }), { act: false, free: false, atMs: T0 + 10 * MIN })
})

test('a full hourly budget puts it off until the hour frees, it does not end it', () => {
  assert.deepEqual(look({ budgetFreeAtMs: T0 + 25 * MIN }), { act: false, free: false, atMs: T0 + 25 * MIN })
  assert.equal(look({ budgetFreeAtMs: T0 + 25 * MIN, now: T0 + 25 * MIN }).act, true)
  assert.equal(look({ tries: 3, budgetFreeAtMs: T0 + 25 * MIN }).atMs, T0 + 40 * MIN, 'the later of the two')
})

test('the first three are made whatever the session does; past them, one typed in during the last 30 minutes waits until it has been quiet that long', () => {
  assert.equal(UNGUARDED_TRIES, 3)
  assert.equal(QUIET_MS, 30 * MIN)
  const typed = [T0 - MIN]
  assert.equal(look({ tries: 2, deafAtMs: T0 - 20 * MIN, activityMs: typed }).act, true, 'the third: a deaf session is reachable by nobody')
  assert.deepEqual(look({ tries: 3, deafAtMs: T0 - 40 * MIN, activityMs: typed }), { act: false, free: false, atMs: T0 + 29 * MIN, inUse: true })
  assert.deepEqual(look({ tries: 3, skipped: true, activityMs: typed }), { act: false, free: false, atMs: T0 + 29 * MIN, inUse: true }, 'a free one waits too')
  assert.equal(look({ tries: 3, deafAtMs: T0 - 40 * MIN, activityMs: [T0 - 30 * MIN] }).act, true, 'quiet for 30 minutes')
  assert.equal(look({ tries: 3, deafAtMs: T0 - 40 * MIN, activityMs: [null, undefined] }).act, true, 'nothing written at all')
  assert.equal(look({ tries: 3, deafAtMs: T0 - 40 * MIN }).act, true, 'nothing known')
  assert.deepEqual(look({ tries: 3, deafAtMs: T0 - 40 * MIN, activityMs: [T0 + 5 * MIN] }), { act: false, free: false, atMs: T0 + 30 * MIN, inUse: true }, 'a time a little ahead reads as now: a clock may be off that much')
  assert.equal(look({ tries: 3, deafAtMs: T0 - 40 * MIN, activityMs: [T0 + 6 * MIN] }).act, true, 'one further ahead is no sign of anybody: never a hold for good')
  assert.equal(look({ tries: 3, deafAtMs: T0 - 40 * MIN, activityMs: [Date.UTC(2099, 0, 1)] }).act, true)
  assert.deepEqual(look({ tries: 3, deafAtMs: T0 - 40 * MIN, activityMs: [T0 - MIN, Date.UTC(2099, 0, 1)] }), { act: false, free: false, atMs: T0 + 29 * MIN, inUse: true }, 'beside a real one')
  assert.equal(look({ tries: 4, deafAtMs: T0 - 60 * MIN, activityMs: [T0 - 29 * MIN], now: T0 + MIN }).act, true)
  assert.deepEqual(look({ tries: 3, activityMs: typed }), { act: false, free: false, atMs: T0 + 40 * MIN }, 'not due yet: the ordinary wait')
})

// -- which transcript a person is writing in ---------------------------------------------------------

const PIN = '11111111-2222-4333-8444-555555555555'
const CLEARED = '1eb97333-b931-430a-859b-113af75f2c81'
const OTHER = '61ce5d13-e31b-4de3-8272-ad02e3390bf9'
/** `<config>/sessions/<pid>.json` as Claude Code 2.1.353 and 2.1.355 write it; `/clear` and `/resume` rewrite sessionId in place. */
const sessionBody = (over: Record<string, unknown> = {}) => JSON.stringify({ pid: 88534, sessionId: PIN, cwd: '/Users/owner/agents/1', startedAt: T0 + 485, procStart: '4635115', version: '2.1.355', peerProtocol: 1, kind: 'interactive', entrypoint: 'cli', name: 'x', ...over })
const activity = (files: Record<string, string>, mtimes: Record<string, number>, over: Record<string, unknown> = {}) => {
  return sessionActivityMs({
    cwd: '/Users/owner/agents/1', pinnedId: PIN, startedAt: T0, sessionsDir: '/c/sessions', transcriptsDir: '/c/t', projectsDir: '/c', transcriptPath: (id: string) => `/c/t/${id}.jsonl`,
    listDir: (dir: string) => [...new Set([...Object.keys(files), ...Object.keys(mtimes)].filter((p) => p.startsWith(`${dir}/`)).map((p) => p.slice(dir.length + 1).split('/')[0]!))],
    readFile: (p: string) => files[p] ?? null,
    mtimeMs: (p: string) => mtimes[p] ?? null,
    ...over,
  }).filter((ms: number | null) => ms !== null)
}

test('after /clear or /resume the session is the one Claude Code says this launch\'s claude runs now, whatever the pin says', () => {
  const mtimes = { [`/c/t/${PIN}.jsonl`]: T0 + MIN, [`/c/t/${CLEARED}.jsonl`]: T0 + 9 * MIN, [`/c/t/${OTHER}.jsonl`]: T0 + 20 * MIN }
  assert.deepEqual(activity({ '/c/sessions/88534.json': sessionBody() }, mtimes), [T0 + MIN], 'still on its pin: a claude -p beside it, which is not named there, is somebody else\'s')
  assert.deepEqual(activity({ '/c/sessions/88534.json': sessionBody({ sessionId: CLEARED }) }, mtimes), [T0 + MIN, T0 + 9 * MIN])
  assert.deepEqual(activity({ '/c/sessions/88534.json': sessionBody({ sessionId: CLEARED }) }, mtimes, { pinnedId: null }), [T0 + 9 * MIN], 'with no pin at all')
})

test('the claude of this launch is the first to start in this folder after it: not one before it, not a later one, not another folder\'s', () => {
  const mtimes = { [`/c/t/${CLEARED}.jsonl`]: T0 + 9 * MIN, [`/c/t/${OTHER}.jsonl`]: T0 + 20 * MIN }
  const own = { '/c/sessions/88534.json': sessionBody({ sessionId: CLEARED }) }
  for (const [what, over] of [['left by a claude before this launch', { startedAt: T0 - 1 }], ['a person\'s own claude in this folder, later', { startedAt: T0 + 5 * MIN }], ['another folder', { cwd: '/Users/owner/agents/12', startedAt: T0 + 1 }]] as const) {
    assert.deepEqual(activity({ '/c/sessions/100.json': sessionBody({ pid: 100, sessionId: OTHER, ...over }), ...own }, mtimes), [T0 + 9 * MIN], what)
    assert.deepEqual(activity({ ...own, '/c/sessions/99999.json': sessionBody({ pid: 99999, sessionId: OTHER, ...over }) }, mtimes), [T0 + 9 * MIN], `${what}, listed after it`)
  }
  const win = { cwd: 'C:\\Agents\\Agent-D', sessionsDir: '/c/sessions' }
  assert.deepEqual(activity({ '/c/sessions/88534.json': sessionBody({ sessionId: CLEARED, cwd: 'c:\\agents\\agent-d\\' }) }, mtimes, win), [T0 + 9 * MIN], 'Windows spells one folder in more than one way')
  assert.deepEqual(activity({ '/c/sessions/88534.json': sessionBody({ sessionId: CLEARED, cwd: '/users/owner/agents/1' }), '/c/sessions/7.json': sessionBody({ sessionId: OTHER }) }, mtimes), [T0 + 20 * MIN], 'elsewhere another case is another folder')
})

test('a Claude Code that does not say which session it runs: the newest transcript of the folder counts', () => {
  const mtimes = { [`/c/t/${PIN}.jsonl`]: T0 + MIN, [`/c/t/${CLEARED}.jsonl`]: T0 + 9 * MIN, '/c/t/notes.txt': T0 + 40 * MIN }
  assert.equal(Math.max(...activity({}, mtimes)), T0 + 9 * MIN)
  for (const [what, text] of [['cut off', '{"pid":88534,"sess'], ['no session', '{}'], ['null', 'null'], ['an id that is no session', sessionBody({ sessionId: '../../x' })], ['a start that is no time', sessionBody({ startedAt: 'x' })]] as const) {
    assert.equal(Math.max(...activity({ '/c/sessions/88534.json': text }, mtimes)), T0 + 9 * MIN, what)
  }
  assert.equal(Math.max(...activity({ '/c/sessions/88534.x.key': sessionBody({ sessionId: OTHER }) }, { ...mtimes, [`/c/t/${OTHER}.jsonl`]: T0 + 2 * MIN })), T0 + 9 * MIN, 'only <pid>.json names a session')
  assert.deepEqual(activity({}, {}), [], 'nothing on disk')
  assert.doesNotThrow(() => activity({}, {}, { listDir: () => { throw new Error('EPERM') } }), 'a folder that cannot be read')
})

test('whoever knows which claudes are the agent\'s asks for those by number: no other claude of the folder counts, whenever it started', () => {
  const mtimes = { [`/c/t/${CLEARED}.jsonl`]: T0 + 9 * MIN, [`/c/t/${OTHER}.jsonl`]: T0 + 20 * MIN }
  const own = { '/c/sessions/88534.json': sessionBody({ sessionId: CLEARED, startedAt: T0 + 5 * MIN }) }
  const theirs = (over = {}) => ({ '/c/sessions/70001.json': sessionBody({ pid: 70_001, sessionId: OTHER, startedAt: T0 + MIN, ...over }) })
  assert.deepEqual(activity({ ...theirs(), ...own }, mtimes, { pids: [88_534] }), [T0 + 9 * MIN], 'one that started before it')
  assert.deepEqual(activity({ ...theirs(), ...own }, mtimes, { pids: [88_534, 70_001] }), [T0 + 20 * MIN, T0 + 9 * MIN], 'all of the agent\'s')
  const elsewhere = { ...theirs({ cwd: '/Users/owner/elsewhere' }), ...own }
  assert.deepEqual(activity(elsewhere, mtimes, { pids: [88_534] }), [T0 + 9 * MIN], 'somebody else\'s in another folder')
  const folders: unknown[] = []
  const at = (id: string, folder: string) => (folders.push(folder), `/c/t/${id}.jsonl`)
  assert.deepEqual(activity(elsewhere, mtimes, { pinnedId: null, pids: [70_001, 88_534], transcriptPath: at }), [T0 + 20 * MIN, T0 + 9 * MIN], 'the agent\'s own counts in whatever folder it works')
  assert.deepEqual(folders, ['/Users/owner/elsewhere', '/Users/owner/agents/1'], 'and its chat is looked for under that folder')
  assert.deepEqual(activity(own, mtimes, { pids: [88_534], listDir: () => { throw new Error('EPERM') } }), [T0 + 9 * MIN], 'the folder is not even listed for it')
})

test('asked by number, with nothing that names a chat for it: the newest transcript of the folder counts', () => {
  const mtimes = { [`/c/t/${PIN}.jsonl`]: T0 + MIN, [`/c/t/${CLEARED}.jsonl`]: T0 + 9 * MIN }
  const newest = (files: Record<string, string>, pids: number[]) => Math.max(...activity(files, mtimes, { pids }))
  assert.equal(newest({}, [88_534]), T0 + 9 * MIN, 'an older Claude Code writes no file')
  assert.equal(newest({ '/c/sessions/70001.json': sessionBody({ sessionId: PIN }) }, [88_534]), T0 + 9 * MIN, 'somebody else\'s says nothing about it')
  assert.equal(newest({ '/c/sessions/88534.json': sessionBody({ sessionId: PIN, startedAt: T0 - 1 }) }, [88_534]), T0 + 9 * MIN, 'a file left by an earlier claude that had the same number')
  assert.equal(newest({}, []), T0 + 9 * MIN)
})

test('the same on the real disk, with the launcher\'s own paths', () => {
  const home = mkdtempSync(join(tmpdir(), 'hoai-sessions-'))
  try {
    const cwd = join(home, 'agents', 'agent-d')
    const at = (id: string) => sessionTranscriptPath(home, cwd, id)
    const transcriptsDir = join(at(PIN), '..')
    const sessionsDir = join(home, '.claude', 'sessions')
    mkdirSync(transcriptsDir, { recursive: true })
    mkdirSync(sessionsDir, { recursive: true })
    for (const [id, minutes] of [[PIN, 1], [CLEARED, 9], [OTHER, 20]] as const) {
      writeFileSync(at(id), '{}\n')
      utimesSync(at(id), new Date(T0 + minutes * MIN), new Date(T0 + minutes * MIN))
    }
    const look = () =>
      sessionActivityMs({
        cwd, pinnedId: PIN, startedAt: T0, sessionsDir, transcriptsDir, projectsDir: join(transcriptsDir, '..'), transcriptPath: at, mtimeMs: fileMtimeMs,
        listDir: (p: string) => readdirSync(p),
        readFile: (p: string) => readFileSync(p, 'utf8'),
      })
    assert.equal(Math.max(...look().map(Number)), T0 + 20 * MIN, 'nothing names it: the newest of the folder')
    writeFileSync(join(sessionsDir, '88534.json'), sessionBody({ cwd, sessionId: CLEARED }))
    assert.deepEqual(look(), [T0 + MIN, T0 + 9 * MIN])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a chat that is not under its own folder is looked for under the others: /cd takes the file along, and nobody may know which claude is the agent\'s', () => {
  const moved = { [`/c/two/${PIN}.jsonl`]: T0 + 9 * MIN, [`/c/three/${PIN}.jsonl`]: T0 + 2 * MIN, [`/c/three/${OTHER}.jsonl`]: T0 + 20 * MIN }
  assert.deepEqual(activity({}, moved), [T0 + 9 * MIN], 'the newest where more than one folder has it; no other chat')
  assert.deepEqual(activity({}, { ...moved, [`/c/t/${PIN}.jsonl`]: T0 + MIN }), [T0 + MIN], 'only one that is not under its own folder')
  const named = { '/c/sessions/88534.json': sessionBody({ sessionId: OTHER, cwd: '/Users/owner/elsewhere' }) }
  assert.deepEqual(activity(named, moved, { pids: [88_534] }), [T0 + 9 * MIN, T0 + 20 * MIN], 'and the chat its claude is in')
  assert.deepEqual(activity(named, moved, { pids: [88_534], listDir: () => { throw new Error('EPERM') } }), [], 'folders that cannot be read say nothing')
})

test('a copy of the chat that another claude is in is that one\'s, not the agent\'s: its owner goes on over there with the chat /cd took along', () => {
  const mine = { '/c/sessions/88534.json': sessionBody({ sessionId: PIN }) }
  const theirs = { '/c/sessions/777.json': sessionBody({ pid: 777, sessionId: PIN, cwd: '/Users/owner/two', startedAt: T0 - MIN }) }
  const there = { [`/c/two/${PIN}.jsonl`]: T0 + 20 * MIN, [`/c/two/${OTHER}.jsonl`]: T0 + 21 * MIN }
  const look = (files: Record<string, string>, pids: number[] | null) =>
    activity(files, there, { pids, transcriptPath: (id: string, folder: string) => `/c/${folder === '/Users/owner/two' ? 'two' : 't'}/${id}.jsonl` })
  assert.deepEqual(look(mine, [88_534]), [T0 + 20 * MIN], 'nobody else names it: it may be the agent\'s')
  assert.deepEqual(look({ ...mine, ...theirs }, [88_534]), [], 'another claude does')
  assert.deepEqual(look({ ...mine, ...theirs }, null), [T0 + 20 * MIN], 'told only by its folder, the agent\'s may be somebody\'s second one there, and its own the other: it counts')
  assert.deepEqual(look(theirs, [88_534]), [T0 + 20 * MIN], 'the agent\'s is named nowhere at this look: it counts')
  const moved = { '/c/sessions/88534.json': sessionBody({ sessionId: PIN, cwd: '/Users/owner/two' }) }
  assert.deepEqual(look({ ...moved, ...theirs }, [88_534]), [T0 + 20 * MIN], 'both are in it over there')
  // Only the agent's own chat is left behind so. One it took up with /resume counts wherever it is, also beside a file a killed claude left.
  const took = { '/c/sessions/88534.json': sessionBody({ sessionId: OTHER }), '/c/sessions/777.json': sessionBody({ pid: 777, sessionId: OTHER, cwd: '/Users/owner/two', startedAt: T0 - MIN }) }
  assert.deepEqual(look(took, [88_534]), [T0 + 20 * MIN, T0 + 21 * MIN])
})

/** A process tree by its parents, and the numbers Claude Code names a chat for. */
const under = (tree: Record<number, number[] | null>, named: number[], pid: number | null = 100) =>
  launchedClaudePids({ pid, childrenOf: (one: number) => (one in tree ? tree[one]?.map((child) => ({ pid: child })) ?? null : []), isNamed: (one: number) => named.includes(one) })

test('the claude of a launch is what hoai started or, under expect or a wrapper, the nearest one down that Claude Code names a chat for', () => {
  assert.deepEqual(under({}, [100]), [100], 'claude itself')
  assert.deepEqual(under({ 100: [200] }, [200]), [200], 'under expect')
  assert.deepEqual(under({ 100: [200], 200: [300] }, [300]), [300], 'under a wrapper, under expect')
  assert.deepEqual(under({ 100: [200], 200: [300] }, [200, 300]), [200], 'a claude the agent started is not its own')
  assert.deepEqual(under({ 100: [200], 200: [300], 300: [400] }, [400]), null, 'nor is one further down')
  assert.equal(under({ 100: [200] }, []), null, 'an older Claude Code names none')
  assert.equal(under({ 100: null }, [200]), null, 'children nobody can read')
  assert.equal(under({}, [100], null), null, 'nothing was started')
})

test('the same with real processes: the claude under the process hoai started is found by its own number, and not the one it started itself', async (t) => {
  if (process.platform === 'win32') return t.skip('a child list takes a PowerShell on Windows: the launcher reads none there')
  const dir = mkdtempSync(join(tmpdir(), 'hoai-under-'))
  // Every one starts the next and stays; the second is claude, the third a claude the agent runs. Each claude says who it is.
  writeFileSync(join(dir, 'one.mjs'), `
    import { spawn } from 'node:child_process'
    import { writeFileSync } from 'node:fs'
    const deep = Number(process.argv[2])
    if (deep > 0) writeFileSync(${JSON.stringify(dir)} + '/' + process.pid + '.json', JSON.stringify({ pid: process.pid, sessionId: '${PIN}', cwd: '/w/' + deep, startedAt: Date.now() }))
    if (deep < 2) spawn(process.execPath, [process.argv[1], String(deep + 1)], { stdio: ['pipe', 'inherit', 'inherit'] })
    else console.log('up')
    process.stdin.on('end', () => process.exit(0)).resume()
  `)
  const startedAt = Date.now()
  const top = spawn(process.execPath, [join(dir, 'one.mjs'), '0'], { stdio: ['pipe', 'pipe', 'inherit'] })
  try {
    await once(top.stdout!, 'data')
    const read = (pid: number) => namedSession({ pid, startedAt, sessionsDir: dir, readFile: (p: string) => { try { return readFileSync(p, 'utf8') } catch { return null } } })
    const pids = launchedClaudePids({ pid: top.pid, childrenOf: (pid: number) => readChildProcesses({ pid }), isNamed: (pid: number) => read(pid) !== null })
    assert.equal(pids?.length, 1)
    assert.notEqual(pids![0], top.pid)
    assert.equal(read(pids![0]!)!.cwd, '/w/1')
  } finally {
    const ended = once(top, 'exit')
    top.stdin!.end()
    await ended
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a plugin that holds the agent\'s lock is connected and still coming up: left alone, for 15 minutes at most', () => {
  const now = T0 + 6 * MIN
  const lock = { pid: 7, heartbeatAt: now - 5_000 }
  assert.equal(pluginStillStarting({ lock, startedAt: T0, now }), true)
  assert.equal(pluginStillStarting({ lock: null, startedAt: T0, now }), false)
  assert.equal(pluginStillStarting({ lock: { pid: 7, heartbeatAt: now - 61_000 }, startedAt: T0, now }), false, 'nobody holds it any more')
  assert.equal(pluginStillStarting({ lock: { pid: 7, heartbeatAt: T0 - 1 }, startedAt: T0, now: T0 + 30_000 }), false, 'the plugin of the claude before')
  const at = (ms: number) => pluginStillStarting({ lock: { pid: 7, heartbeatAt: T0 + ms }, startedAt: T0, now: T0 + ms })
  assert.equal(at(15 * MIN - 1), true)
  assert.equal(at(15 * MIN), false, 'an owner cannot reach it all that time')
})
