/**
 * The Helper's half of "every HOAI agent on a computer comes back by itself after
 * a restart" (the launcher's half: test/hoai-core.backboot.test.ts).
 *
 * After a slow plugin start Claude Code skips the plugin for 15 minutes in every
 * session on the computer. A claude started in that time is deaf without having
 * tried, so its restart must not wait behind the Helper's limits, must take the
 * remembered failure away first, and must not be made when it cannot. And a deaf
 * agent whose three restarts are used up is still tried again, an hour apart.
 *
 * The REAL sweep and the REAL Fix and Restart jobs, over a model of one computer:
 * files in memory, a clock the test holds, and claudes that read the shared file
 * as the real one was measured to (2.1.353). Nothing here lists, signals or
 * starts a real process.
 *
 * Run: npx tsx --test test/watcher-backboot.test.ts
 */
import './helpers/real-os-sentinel.ts'

import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { buildLaunchRecipe } from '../lib/agent-inventory.mjs'
import * as restarts from '../lib/agent-restart.mjs'
import { DEAF_RETRY_CAP_MS, LAUNCHER_RETRY_GRACE_MS, LAUNCHER_RETRY_HOLD, PLUGIN_SKIPPED_HOLD, decideDeafBudget, launcherDueFor, launcherRetryDueAtMs, restartAgent } from '../lib/agent-restart.mjs'
import { CONNECT_FAILURE_KEY } from '../lib/claude-preseed.mjs'
import { CHANNEL_CORE_FILES } from '../lib/keepalive-plan.mjs'
import { bundleFingerprint } from '../lib/watcher-bundle.mjs'
import { runWatcher } from '../lib/watcher-core.mjs'
import { KEEPALIVE_ENDPOINT, agentChatActivity, claudeChatActivity, keepAliveStatePath, runKeepAliveSweep, transcriptPathFor } from '../lib/watcher-keepalive.mjs'
import { LAUNCH_ENV, keepaliveMarkerBody, launchStatusLine, superviseClaude, supervisorFileBody } from '../bin/hoai-core.mjs'
import { memoryFs, type MemoryFs } from './helpers/memory-fs.ts'

const SEC = 1_000
const MIN = 60 * SEC
const HOUR = 60 * MIN
const HOME = '/Users/person'
const CONFIG = `${HOME}/.claude`
const CACHE = `${CONFIG}/mcp-needs-auth-cache.json`
const ROOT = `${CONFIG}/plugins/cache/hoai/hoai/0.92.73`
/** The moment the first agent's connect failed, right after the boot. */
const T0 = Date.parse('2026-11-21T18:57:24.000Z')
const MACHINE_ID = '0f3b3c1e-7d3a-4d0c-9a4c-1f2e3d4c5b6a'
const failure = (at: number) => ({ [CONNECT_FAILURE_KEY]: { timestamp: at, id: 'f00d' } })
const pinOf = (id: string) => `8c1f0000-0000-4000-8000-000000000${id}`

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
/** `ps -o lstart=` for an instant, in the local zone the listing parser reads it in. */
function lstart(ms: number) {
  const d = new Date(ms)
  const two = (n: number) => String(n).padStart(2, '0')
  return `${DAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${String(d.getDate()).padStart(2, ' ')} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())} ${d.getFullYear()}`
}
const psLine = (pid: number, ppid: number, cmd: string, at: number) => ` ${pid} ${ppid} 501 ${lstart(at)} ${cmd}`

/** `answerAt`: when its plugin answers or Claude Code gives up on it; null until it is reached. `session`: the chat it is in now. */
type Claude = { pid: number; startedAt: number; dialAt: number; answerAt: number | null; hears: boolean | null; session: string }
const NEVER = Number.POSITIVE_INFINITY
const CONNECT_LIMIT = 2 * MIN

/**
 * One computer. `authority` is what restarts an agent on it: its launchd service, or the live hoai
 * launcher that watches for the restart marker (with `real`, one a person keeps running beside an installed
 * service that is not its parent: the Helper then asks it by marker). `plugin`: how long the plugin takes to answer, by the time it is started.
 * `real`: that launcher is the REAL one (`launch`), on the same files and the same clock.
 * `limit`: how long Claude Code waits for the plugin (MCP_TIMEOUT).
 * `installed`: an installed service beside a launcher that is not its child; without one the Helper never gets as far as a restart.
 * `names`: does Claude Code say in `sessions/<pid>.json` which chat each claude is in. An older one does not, and what
 * lies there under that number then is from a claude long gone.
 * `helperConfig`: a Claude folder of the Helper's own, which is not the agent's.
 * `folders`: `lsof` answers, so a claude with no live daemon can be told by its folder, and an update judged by its start.
 * `pins`: every agent's folder has its `.bgos-agent-id`. Without one, on a computer with more agents, the inventory drops the
 * agent's launch record; `.mcp.json` names the agent, and only a loaded job that runs there still tells the Helper its folder.
 * `login`: the Claude folder of a saved login the agents run on. The Helper itself stays on the default one.
 * `authority` 'script': a keep-alive script of the owner's own starts the agent again, and no job names its folder.
 * `recorded`: hoai starts the agents, and writes down how. Such a script may start claude itself, and then nobody does:
 * false, or 'before': hoai did once, in another Claude folder.
 */
function computer({ ids = ['912'], authority = 'service' as 'service' | 'launcher' | 'script', plugin = (() => SEC) as (at: number) => number, now = T0, real = false, reach = (() => 5 * SEC) as (at: number) => number, limit = CONNECT_LIMIT, installed = false, names = true, helperConfig = null as string | null, folders = false, pins = true, login = null as string | null, recorded = true as boolean | 'before' } = {}) {
  const claudeDir = login ?? CONFIG
  const cache = `${claudeDir}/mcp-needs-auth-cache.json`
  const launcherPid = (id: string) => (real ? process.pid : Number(`4${id}`))
  const files: Record<string, string> = {
    [`${CONFIG}/plugins/installed_plugins.json`]: JSON.stringify({ version: 2, plugins: { 'hoai@hoai': [{ scope: 'user', version: '0.92.73', installPath: ROOT, lastUpdated: '2026-11-20T06:00:00.000Z' }] } }),
    [`${ROOT}/bin/bgos-agent`]: '#!/usr/bin/env bash\nprintf "%s\\n" "$SUPERVISOR_GENERATION" > "$statedir/supervisor-generation"\n',
    ...Object.fromEntries(CHANNEL_CORE_FILES.map((rel) => [`${ROOT}/${rel}`, rel.endsWith('.json') ? '{"name":"hoai"}' : '// x\n'])),
    [`${HOME}/.bgos-agent/watcher/credentials.json`]: JSON.stringify({ pairingId: 77, token: 'bgp_' + 'x'.repeat(32), backendUrl: 'https://api.example.test', machineId: MACHINE_ID }),
  }
  for (const dir of [helperConfig, login]) if (dir) files[`${dir}/plugins/installed_plugins.json`] = files[`${CONFIG}/plugins/installed_plugins.json`]!
  const dirs: string[] = []
  for (const id of ids) {
    const cwd = `${HOME}/agents/${id}`
    const state = `${HOME}/.bgos-agent/${id}`
    dirs.push(cwd)
    files[`${HOME}/.bgos-agent/credentials-${id}.json`] = '{"pairingToken":"secret"}'
    if (recorded) files[`${state}/launch.json`] = JSON.stringify(buildLaunchRecipe({ assistantId: id, cwd, argv: [], installMethod: 'marketplace', pluginRoot: ROOT, node: '/usr/local/bin/node', startedAt: 'x', pid: null, claudeConfigDir: recorded === 'before' ? `${HOME}/.bgos-agent/accounts/before` : login }))
    files[`${state}/session-id`] = `${pinOf(id)}\n`
    if (pins) files[`${cwd}/.bgos-agent-id`] = `${id}\n`
    else files[`${cwd}/.mcp.json`] = JSON.stringify({ mcpServers: { bgos: { command: 'x', env: { BGOS_ASSISTANT_ID: id } } } })
    if (installed || authority === 'service' || real) {
      files[`${HOME}/Library/LaunchAgents/ai.bgos.agent.${id}.plist`] = `<plist>ai.bgos.agent.${id}</plist>`
      files[`${state}/supervisor-generation`] = '2\n'
    }
    if (authority === 'launcher') files[`${state}/supervisor.json`] = supervisorFileBody(launcherPid(id), 'x')
  }
  const fs: MemoryFs = memoryFs(files, dirs)
  fs.writeFile(`${HOME}/.bgos-agent/watcher/manifest.json`, JSON.stringify({ version: '0.92.73', fingerprint: bundleFingerprint(ROOT, fs), installedAt: 'x', pluginRoot: ROOT, files: [] }))
  const clock = { now }
  /** The real launcher a service runs (authority 'service' with `launch`), while it runs: a restart of the service replaces it. */
  const service = { current: null as null | { startedAt: number; stop: () => Promise<void> } }
  /** When the computer started; null: nobody can tell. */
  const power = { bootedAt: null as number | null }
  /** `until`: the shared file cannot be replaced; `blind`: the process list cannot be read after a restart; `brokenService`: an agent whose service cannot be started. */
  const held = { until: 0, blind: false, brokenService: '' }
  /** The agents the server names as kept running. */
  const listed = { ids: ids.map(Number) }
  const rename = fs.rename
  fs.rename = (from, to) => {
    if (to === cache && clock.now < held.until) throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
    rename(from, to)
  }
  const cached = () => JSON.parse(fs.readFile(cache) ?? '{}')
  const claudes = new Map<string, Claude>()
  /** Every restart that reached the agent, by the time it was made. */
  const restarts: Array<{ id: string; at: number }> = []
  /** Restarts asked of a service that cannot be started. */
  const refused: number[] = []
  let pid = 60_000
  const nameSession = (id: string) => {
    const c = claudes.get(id)
    if (!c) return
    const says = names ? { sessionId: c.session, startedAt: c.startedAt + 485 } : { sessionId: pinOf(id), startedAt: c.startedAt - 24 * HOUR }
    fs.writeFile(`${claudeDir}/sessions/${c.pid}.json`, JSON.stringify({ pid: c.pid, cwd: `${HOME}/agents/${id}`, version: '2.1.355', kind: 'interactive', ...says }))
  }
  const start = (id: string, at = clock.now, hears: boolean | null = null) => {
    claudes.set(id, { pid: ++pid, startedAt: at, dialAt: at + reach(at), answerAt: null, hears, session: pinOf(id) })
    nameSession(id)
    if (authority === 'script') fs.writeFile(`${HOME}/.bgos-agent/${id}/keepalive.json`, keepaliveMarkerBody({ pid: launcherPid(id), claudePid: pid, tmuxSession: null, startedAt: new Date(at).toISOString() }))
  }
  const transcriptOf = (session: string, id = '912') => transcriptPathFor({ configDir: claudeDir, cwd: `${HOME}/agents/${id}`, sessionId: session })
  /** Somebody writes in the chat its claude is in now. Before the first of it Claude Code has no file for that chat. */
  const type = (id = '912') => {
    const path = transcriptOf(claudes.get(id)!.session, id)
    fs.writeFile(path, '{}\n')
    fs.touch(path, clock.now)
  }
  let cleared = 0
  /** They type `/clear`: the same claude goes on in a new chat, and only a live channel would move the agent's pin to it. */
  const clear = (id = '912') => {
    claudes.get(id)!.session = `c1ea0000-0000-4000-8000-${String(++cleared).padStart(12, '0')}`
    nameSession(id)
  }
  const beaconPath = (id: string) => `${HOME}/.bgos-plugin-state/${id}/channel-beacon.json`
  /** What the claudes and their channels did up to now. */
  const live = () => {
    for (const id of ids) {
      const marker = `${HOME}/.bgos-agent/${id}/restart-requested.json`
      if (authority === 'launcher' && !real && fs.exists(marker)) {
        fs.rm(marker)
        restarts.push({ id, at: clock.now })
        start(id)
      }
      const claude = claudes.get(id)
      if (!claude) continue
      if (claude.hears === null && claude.answerAt === null && clock.now >= claude.dialAt) {
        const remembered = cached()[CONNECT_FAILURE_KEY]
        if (remembered && claude.dialAt - remembered.timestamp < 15 * MIN) claude.hears = false
        else claude.answerAt = claude.dialAt + Math.min(plugin(claude.dialAt), limit + 1)
      }
      if (claude.hears === null && claude.answerAt !== null && clock.now >= claude.answerAt) {
        const { [CONNECT_FAILURE_KEY]: _mine, ...rest } = cached()
        claude.hears = claude.answerAt - claude.dialAt <= limit
        fs.writeFile(cache, JSON.stringify(claude.hears ? rest : { ...rest, ...failure(claude.answerAt) }))
      }
      if (claude.hears) {
        fs.writeFile(beaconPath(id), JSON.stringify({ beaconAt: clock.now, pid: claude.pid + 1 }))
        fs.touch(beaconPath(id), clock.now)
        if (fs.exists(`${HOME}/.bgos-agent/${id}/probe-requested.json`)) {
          fs.writeFile(`${HOME}/.bgos-plugin-state/${id}/channel-live.json`, JSON.stringify({ firstLiveAt: 'x', lastLiveAt: new Date(clock.now).toISOString(), bootedAt: new Date(claude.startedAt).toISOString() }))
        }
      }
    }
  }
  const advance = (ms: number) => { clock.now += ms; live() }
  const timers: Array<{ at: number; fn: () => void; off: boolean }> = []
  /** The same, with a real launcher's own timers run at their time, and its look for the marker (on the real clock) waited for. */
  const tick = async (ms: number) => {
    const settle = async () => {
      for (let i = 0; i < 25; i++) await new Promise((r) => setImmediate(r))
      const pending = () => ids.some((id) => fs.exists(`${HOME}/.bgos-agent/${id}/restart-requested.json`))
      for (let i = 0; i < 2_000 && pending(); i++) await new Promise((r) => setTimeout(r, 1))
      for (let i = 0; i < 25; i++) await new Promise((r) => setImmediate(r))
    }
    await settle()
    for (const end = clock.now + ms; ; ) {
      const next = timers.filter((t) => !t.off && t.at <= end).sort((a, b) => a.at - b.at)[0]
      clock.now = next ? Math.max(clock.now, next.at) : end
      live()
      if (!next) return settle()
      next.off = true
      next.fn()
      await settle()
    }
  }
  const pass = async (ms: number) => (real ? tick(ms) : advance(ms))
  /** Every claude the real launcher started, with when it was ended. */
  const launches: Array<{ startedAt: number; endedAt: number | null; claude: Claude }> = []
  /** Starts the real launcher for an agent; the answer ends it. `attended`: a person typed `hoai` in a terminal of their own. */
  const launch = (id = '912', { attended = false } = {}) => {
    const stop = new AbortController()
    const cwd = `${HOME}/agents/${id}`
    const done = superviseClaude(['--dangerously-load-development-channels', 'plugin:hoai@hoai'], {
      platform: 'darwin', env: { ...LAUNCH_ENV, MCP_TIMEOUT: String(limit), PATH: '/usr/bin', ...(login ? { CLAUDE_CONFIG_DIR: login } : {}), ...(authority === 'service' ? { HOAI_SUPERVISED: '1', HOAI_SUPERVISED_ASSISTANT_ID: id } : {}) }, keepAlive: authority === 'launcher' && !attended, home: HOME, cwd, scriptDir: `${ROOT}/bin`,
      hasExpect: true, stdinIsTTY: attended, signal: stop.signal,
      readFile: fs.readFile, exists: fs.exists, listDir: fs.listDir, connectCacheFs: fs,
      writeFile: (p: string, t: string) => { fs.writeFile(p, t); fs.touch(p, clock.now); return true },
      mtimeMs: (p: string) => fs.stat(p)?.mtimeMs ?? null,
      removeFile: (p: string) => { const had = fs.exists(p); fs.rm(p); return had },
      spawnImpl: () => {
        assert.equal(claudes.has(id), false, 'a second claude was started beside a running one')
        start(id)
        const claude = claudes.get(id)!
        const entry = { startedAt: clock.now, endedAt: null as number | null, claude }
        launches.push(entry)
        return Object.assign(new EventEmitter(), {
          pid: claude.pid,
          kill(this: EventEmitter) {
            if (entry.endedAt !== null) return true
            entry.endedAt = clock.now
            timers.push({ at: clock.now + SEC, off: false, fn: () => { claudes.delete(id); this.emit('exit', null, 'SIGTERM') } })
            return true
          },
        })
      },
      spawnGateHelper: () => new EventEmitter(), writeErr: () => {}, print: (l: string) => logs.push(l),
      now: () => clock.now, sleep: async () => {}, pollMs: 1,
      setTimer: (fn: () => void, ms: number) => { const t = { at: clock.now + ms, fn, off: false }; timers.push(t); return t },
      clearTimer: (t: { off: boolean } | null) => { if (t) t.off = true },
      listProcesses: () => [], pidProcess: () => null, pidAlive: () => false, claudeLoginFailure: () => null,
    } as never)
    const end = async () => {
      stop.abort()
      await tick(5 * SEC)
      await done
      if (service.current?.stop === end) service.current = null
    }
    if (authority === 'service') service.current = { startedAt: clock.now, stop: end }
    return end
  }
  const ps = () => {
    const lines = [psLine(1, 0, '/sbin/launchd', T0 - HOUR)]
    if (service.current) {
      lines.push(psLine(400, 1, `/bin/bash ${HOME}/.bgos-agent/${ids[0]}/run.sh`, service.current.startedAt - 2 * SEC))
      lines.push(psLine(launcherPid(ids[0]!), 400, `node ${ROOT}/bin/hoai-core.mjs`, service.current.startedAt - SEC))
    }
    for (const [id, c] of claudes) {
      if (authority === 'launcher') lines.push(psLine(launcherPid(id), 1, `node ${ROOT}/bin/hoai-core.mjs`, c.startedAt - SEC))
      if (authority === 'script') lines.push(psLine(launcherPid(id), 1, '/bin/bash /Users/person/keep-agent.sh', T0 - HOUR))
      lines.push(psLine(c.pid, authority !== 'service' || service.current ? launcherPid(id) : 1, `claude --resume ${pinOf(id)}`, c.startedAt))
      if (c.hears) lines.push(psLine(c.pid + 1, c.pid, `node ${ROOT}/bin/bgos-launch.mjs ${ROOT}/server.ts`, c.startedAt + SEC))
    }
    return lines.join('\n')
  }
  const launchdPrint = (target: string) => {
    const label = target.split('/').at(-1)!
    const id = label.split('.').at(-1)!
    return [`${target} = {`, `\tpath = ${HOME}/Library/LaunchAgents/${label}.plist`, '\ttype = LaunchAgent', '\tstate = running', '\targuments = {', '\t\t/bin/bash', `\t\t${HOME}/.bgos-agent/${id}/run.sh`, '\t}', '\tenvironment = {', `\t\tHOME => ${HOME}`, '\t}', '}', ''].join('\n')
  }
  const exec = async (file: string, args: readonly string[]) => {
    const ok = (stdout = '') => ({ code: 0, stdout, stderr: '', error: null, timedOut: false })
    if (file === 'ps' && !(held.blind && restarts.length > 0)) return ok(`${ps()}\n`)
    if (file === 'lsof' && folders) return ok([...claudes].filter(([, c]) => args[4]!.split(',').includes(String(c.pid))).map(([id, c]) => `p${c.pid}\nfcwd\nn${HOME}/agents/${id}\n`).join(''))
    if (file === 'launchctl' && args[0] === 'print') return ok(launchdPrint(args[1]!))
    if (file === 'launchctl' && args[0] === 'kickstart') {
      const id = args[2]!.split('.').at(-1)!
      if (id === held.brokenService) {
        refused.push(clock.now)
        return { code: 1, stdout: '', stderr: 'no', error: null, timedOut: false }
      }
      restarts.push({ id, at: clock.now })
      if (service.current) {
        await service.current.stop()
        launch(id)
        return ok()
      }
      start(id)
      return ok()
    }
    return { code: 1, stdout: '', stderr: '', error: null, timedOut: false }
  }
  const alive = (n: number) => (service.current !== null && n === launcherPid(ids[0]!)) || [...claudes].some(([id, c]) => n === c.pid || (c.hears === true && n === c.pid + 1) || (authority !== 'service' && n === launcherPid(id)))
  /** What the inventory asks: the loaded jobs with their folders (only where no pin file says them), and a keep-alive script's processes. */
  const execSync = (file: string, args: string[]) => {
    const ok = (stdout: string) => ({ code: 0, stdout })
    const jobs = pins || authority === 'script' ? [] : ids.map((id) => ({ Label: `ai.bgos.agent.${id}`, WorkingDirectory: `${HOME}/agents/${id}`, ProgramArguments: ['/bin/bash', `${HOME}/.bgos-agent/${id}/run.sh`] }))
    if (file === 'launchctl' && args[0] === 'list' && jobs.length) return ok(`PID\tStatus\tLabel\n${jobs.map((job) => `123\t0\t${job.Label}\n`).join('')}`)
    const asked = file === 'plutil' ? jobs.find((job) => args.at(-1)!.endsWith(`/${job.Label}.plist`)) : null
    if (asked) return ok(JSON.stringify(asked))
    if (authority === 'script' && file === 'ps' && args[0] === '-A') {
      const age = (at: number) => { const s = Math.max(0, Math.floor((clock.now - at) / SEC)); return `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` }
      return ok([...claudes].map(([id, c]) => `${launcherPid(id)} 1 501 ${age(T0 - HOUR)}\n${c.pid} ${launcherPid(id)} 501 ${age(c.startedAt)}\n`).join(''))
    }
    if (authority === 'script' && file === 'ps') return ok('claude\n')
    // `ps -o lstart=` of one pid: Fix signals a script's claude only when it is still the one it found.
    const born = file === 'env' && args.includes('lstart=') ? [...claudes].map(([id, c]) => (Number(args.at(-1)) === c.pid ? c.startedAt : Number(args.at(-1)) === launcherPid(id) ? T0 - HOUR : null)).find((at) => at !== null) : null
    if (authority === 'script' && born) return ok(`${lstart(born)}\n`)
    return { code: 1, stdout: '' }
  }
  /** The script starts its claude again when that one is ended. */
  const kill = (n: number) => {
    const ended = authority === 'script' ? [...claudes].find(([, c]) => c.pid === n) : null
    if (!ended) return
    restarts.push({ id: ended[0], at: clock.now })
    start(ended[0])
  }
  const logs: string[] = []
  const common = {
    home: HOME, env: { PATH: '/usr/bin', ...(helperConfig ? { CLAUDE_CONFIG_DIR: helperConfig } : {}) }, platform: 'darwin', fs, exec, execSync, spawnDetached: () => ({ pid: 1 }), kill,
    now: () => clock.now, sleep: pass, pidAlive: alive, nodePath: '/usr/local/bin/node', uid: 501, hasTmux: true, hasScript: true, hasCommand: () => false,
    bootedAtMs: () => power.bootedAt,
  }
  const sweep = () =>
    runKeepAliveSweep({
      ...common,
      log: (l: string) => logs.push(l),
      manifest: { version: '0.92.73', fingerprint: 'f', installedAt: 'x', pluginRoot: ROOT, files: [], claudeConfigDir: null },
      verifyTimeoutMs: 30_000,
      fetchKeepAlive: async () => {
        const json = { enabled: true, enabledAt: 'e', assistantIds: listed.ids }
        return { ok: true, status: 200, json, text: JSON.stringify(json), error: null }
      },
    } as any)
  /** The watcher's own pace: a sweep a minute. */
  const sweeps = async (ms: number) => {
    let last: any = null
    for (const end = clock.now + ms; clock.now < end; ) { await pass(MIN); last = await sweep() }
    return last
  }
  const record = (id = '912') => JSON.parse(fs.readFile(keepAliveStatePath(HOME)) ?? '{"agents":{}}').agents[id] ?? {}
  const setRecord = (rec: Record<string, unknown>, id = '912') => fs.writeFile(keepAliveStatePath(HOME), JSON.stringify({ schemaVersion: 1, enabled: true, agents: { [id]: rec } }))
  /** One job from the app, by the real loop. */
  const job = async (body: Record<string, unknown>) => {
    const posts: any[] = []
    let served = false
    const answer = (json: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(json) })
    await runWatcher({
      ...common,
      once: true,
      username: 'person',
      echo: (l: string) => logs.push(l),
      fetch: async (url: string, init: any) => {
        const path = new URL(url).pathname
        if (path.endsWith('/machine-rpc/pending')) {
          const frames = served ? [] : [{ rpcId: 'job-1', op: body.op }]
          served = true
          return answer({ frames })
        }
        if (path.endsWith(`/${KEEPALIVE_ENDPOINT}`)) return answer({ enabled: true, enabledAt: 'e', assistantIds: listed.ids })
        if (path.endsWith('/progress')) posts.push(JSON.parse(init.body))
        if (/\/machine-rpc\/[^/]+$/.test(path) && init?.method === 'GET') return answer({ rpcId: 'job-1', machineId: MACHINE_ID, targets: [{ pairingId: 3, assistantId: 912 }], ...body })
        return answer({})
      },
      modules: {
        planMachine: () => ({ verdict: 'nothing_to_do', targetVersion: null, steps: [] }),
        executePlan: async () => { throw new Error('no update in this test') },
        observeMarketplaceInstall: async () => ({ marketplaceRegistered: true, marketplaceInstallLocation: null, marketplaceLatest: { version: '0.92.73', ref: 'v0.92.73' }, installed: { present: true, version: '0.92.73', installPath: ROOT }, enabled: true }),
        runClaudeCli: async () => ({ code: 0, stdout: '', stderr: '', timedOut: false }),
      },
      keepAliveSweep: async () => ({ enabled: false, agents: [] }),
      windowsPass: async () => ({ memory: {}, report: { mode: 'none', reason: 'unsupported' } }),
      readClaudeAccount: () => ({ ok: false }),
    } as any)
    return posts.at(-1)
  }
  const fix = () => job({ op: 'reconcile', intent: 'checkup' })
  /** The same check up started by the app's Helper with nobody pressing. */
  const aloneFix = (alone: true | 'step') => job({ op: 'reconcile', intent: 'checkup', alone })
  const ownerRestart = () => job({ op: 'restart_agent', intent: 'restart_agent', requestedBy: 'owner' })
  const hears = (id = '912') => claudes.get(id)?.hears === true
  /** The computer is switched off and on: nothing of it runs any more. */
  const boot = (at = clock.now) => { power.bootedAt = at; claudes.clear() }
  return { fs, clock, held, listed, boot, cached, claudes, restarts, refused, launches, launch, tick, start, advance, sweep, sweeps, record, setRecord, fix, aloneFix, ownerRestart, hears, logs, type, clear, transcriptOf }
}

// -- the rule -------------------------------------------------------------------------------------

const budget = (over: Record<string, unknown> = {}) =>
  decideDeafBudget({ now: T0 + 10 * MIN, lastRestartAtMs: null, attempts: 0, pendingKind: 'channel_deaf', claudeStartedAtMs: T0 + MIN, beaconAtMs: null, failure: null, missing: null, ...over } as never)
const GO = { allowed: true, state: 'channel_deaf', reason: null }
const REMEMBERED = { atMs: T0, untilMs: T0 + 15 * MIN, fresh: true }

test('a deaf agent that did try the plugin keeps the usual limits: one restart in 30 minutes, three in a row', () => {
  assert.deepEqual(budget(), GO)
  assert.equal(budget({ lastRestartAtMs: T0 }).reason, 'restart_rate_limited')
  assert.equal(budget({ attempts: 3, lastRestartAtMs: T0 }).reason, 'attempts_exhausted')
})

test('a claude started while the failure was remembered never tried: the restart before it does not hold its own, but the three still end', () => {
  assert.deepEqual(budget({ failure: REMEMBERED, lastRestartAtMs: T0 + 30 * SEC, attempts: 2 }), GO)
  assert.equal(budget({ failure: REMEMBERED, lastRestartAtMs: T0 + 30 * SEC, attempts: 3 }).reason, 'attempts_exhausted')
  assert.equal(budget({ failure: REMEMBERED, lastRestartAtMs: T0 + 9 * MIN }).reason, 'restart_rate_limited', 'a restart since then changed nothing: it is not repeated at every look')
  assert.equal(budget({ failure: REMEMBERED, lastRestartAtMs: T0 + 30 * SEC, missing: ['server.ts'] }).reason, 'restart_rate_limited', 'no restart brings a missing file back')
  assert.equal(budget({ failure: REMEMBERED, claudeStartedAtMs: T0 - MIN, lastRestartAtMs: T0 }).reason, 'restart_rate_limited', 'the claude whose own connect failed')
  assert.equal(budget({ failure: REMEMBERED, claudeStartedAtMs: null, lastRestartAtMs: T0 }).reason, 'restart_rate_limited', 'a start nobody can read')
})

test('three restarts used up is not the end: another one every hour, unless a plugin file is missing', () => {
  assert.equal(DEAF_RETRY_CAP_MS, HOUR)
  const spent = { attempts: 3, lastRestartAtMs: T0 }
  assert.equal(budget({ ...spent, now: T0 + HOUR - 1 }).reason, 'attempts_exhausted')
  assert.equal(budget({ ...spent, now: T0 + HOUR }).allowed, true)
  assert.equal(budget({ ...spent, attempts: 40, now: T0 + HOUR }).allowed, true)
  assert.equal(budget({ ...spent, now: T0 + 5 * HOUR, missing: ['server.ts'] }).reason, 'attempts_exhausted', 'no restart brings a missing file back')
  assert.equal(budget({ ...spent, now: T0 + 5 * HOUR, unseen: true }).reason, 'attempts_exhausted', 'nobody can tell whether somebody types in it')
  assert.equal(budget({ attempts: 2, lastRestartAtMs: T0, now: T0 + 30 * MIN, unseen: true }).allowed, true, 'which changes nothing within the three')
})

test('a restart from before the computer started holds nothing after it, but it still counts: three in a row, then one an hour', () => {
  const before = { lastRestartAtMs: T0 - 5 * MIN, bootedAtMs: T0 }
  assert.deepEqual(budget(before), GO)
  assert.equal(budget({ ...before, bootedAtMs: null }).reason, 'restart_rate_limited', 'nobody can tell when it started')
  assert.equal(budget({ ...before, bootedAtMs: T0 - 6 * MIN }).reason, 'restart_rate_limited', 'a restart since it started')
  assert.equal(budget({ ...before, attempts: 3 }).reason, 'attempts_exhausted', 'boot after boot is no way round the three')
  assert.equal(budget({ ...before, beaconAtMs: T0 + 3 * MIN }).reason, 'restart_rate_limited', 'a session whose channel spoke')
})

test('a session whose channel spoke since its claude started gets none of this: only the limits it always had', () => {
  const spoke = { beaconAtMs: T0 + 3 * MIN }
  assert.equal(budget({ ...spoke, failure: REMEMBERED, lastRestartAtMs: T0 + 2 * MIN }).reason, 'restart_rate_limited')
  assert.equal(budget({ ...spoke, attempts: 3, lastRestartAtMs: T0, now: T0 + 9 * HOUR }).reason, 'attempts_exhausted')
  assert.equal(budget({ beaconAtMs: T0 + MIN + 2 * SEC, failure: REMEMBERED, lastRestartAtMs: T0 }).allowed, true, 'the last word of the claude before it is not this one speaking')
})

test('the launcher\'s next try is read from its launch-status, from its first line, and only when it names one', () => {
  const due = '2026-11-21T19:30:00.000Z'
  const beacon = `${HOME}/.bgos-plugin-state/912/channel-beacon.json`
  assert.equal(launcherRetryDueAtMs(launchStatusLine({ outcome: 'no-channel-heartbeat', fields: { waited: '243s', next: due, beacon }, at: new Date(T0) })), Date.parse(due))
  assert.equal(launcherRetryDueAtMs(launchStatusLine({ outcome: 'no-channel-heartbeat', fields: { waited: '243s', next: due, beacon, held: 'session-in-use' }, at: new Date(T0) })), Date.parse(due))
  assert.equal(launcherRetryDueAtMs(launchStatusLine({ outcome: 'no-channel-heartbeat', fields: { waited: '243s', beacon, held: 'plugin-files-missing', missing: ['server.ts'] }, at: new Date(T0) })), null, 'one that plans no try')
  assert.equal(launcherRetryDueAtMs(launchStatusLine({ outcome: 'health-relaunch', fields: { reason: 'no-channel-heartbeat', next: due }, at: new Date(T0) })), Date.parse(due), 'right after a relaunch: its first look at the claude it started')
  assert.equal(launcherRetryDueAtMs(launchStatusLine({ outcome: 'live', fields: { next: due }, at: new Date(T0) })), null, 'not a deaf launch')
  assert.equal(launcherRetryDueAtMs(`x outcome=no-channel-heartbeat next=soon\n`), null)
  assert.equal(launcherRetryDueAtMs(`x outcome=live\nx outcome=no-channel-heartbeat next=${due}\n`), null, 'one line by contract')
  assert.equal(launcherRetryDueAtMs(`x outcome=no-channel-heartbeat waited=243s held=plugin-files-missing\nx next=${due}\n`), null, 'a time on a second line is no part of it')
  assert.equal(launcherRetryDueAtMs(null), null)
})

test('the launcher\'s next try is taken only from a live launcher, and only from a line written for the claude it runs now', () => {
  const state = `${HOME}/.bgos-agent/912`
  const path = `${state}/launch-status`
  const due = T0 + 30 * MIN
  const fs = memoryFs({ [path]: `${launchStatusLine({ outcome: 'no-channel-heartbeat', fields: { waited: '243s', next: new Date(due).toISOString() }, at: new Date(T0) })}\n` }, [])
  fs.touch(path, T0 + 4 * MIN)
  const row = { launcherLive: true, stateDir: state }
  assert.equal(launcherDueFor(row, { fs, claudeStartedAtMs: T0 }), due)
  assert.equal(launcherDueFor(row, { fs, claudeStartedAtMs: T0 + 4 * MIN + 5 * SEC }), due, 'a start read a moment late')
  assert.equal(launcherDueFor(row, { fs, claudeStartedAtMs: T0 + 4 * MIN + 6 * SEC }), null, 'written before the claude it runs now: about an earlier one')
  assert.equal(launcherDueFor(row, { fs, claudeStartedAtMs: null }), due, 'a start nobody can read')
  assert.equal(launcherDueFor({ ...row, launcherLive: false }, { fs, claudeStartedAtMs: T0 }), null, 'no live launcher')
  assert.equal(launcherDueFor({ ...row, stateDir: null }, { fs, claudeStartedAtMs: T0 }), null)
  assert.equal(launcherDueFor({ ...row, stateDir: `${HOME}/.bgos-agent/913` }, { fs, claudeStartedAtMs: T0 }), null, 'no line at all')
})

test('a live launcher that stopped because plugin files are missing is left alone while they are: it has made its three, and no restart brings a file back', () => {
  const HOLD = { allowed: false, state: 'channel_deaf', reason: 'plugin_files_missing' }
  const missing = ['bin/bgos-launch.mjs']
  assert.deepEqual(budget({ launcherStopped: true, missing }), HOLD)
  assert.deepEqual(budget({ launcherStopped: true, missing, now: T0 + 30 * HOUR, launcherDueAtMs: T0 }), HOLD, 'however long ago it last looked: the computer may have slept')
  assert.deepEqual(budget({ launcherStopped: true, missing: [] }), GO, 'a file the Helper sees again')
  assert.deepEqual(budget({ launcherStopped: true, missing: null }), GO)
  assert.deepEqual(budget({ launcherStopped: false, missing }), GO, 'no launcher that stopped: the three it always had')
})

test('that it stopped is read from its launch-status like its next try: a live launcher, a line for the claude it runs now, the first line', () => {
  const stopped = (restarts as any).launcherStoppedFor
  assert.equal(typeof stopped, 'function', 'the Helper cannot see that the launcher gave up')
  const state = `${HOME}/.bgos-agent/912`
  const path = `${state}/launch-status`
  const line = (outcome: string, fields: Record<string, unknown>) => `${launchStatusLine({ outcome, fields, at: new Date(T0) } as never)}\n`
  const held = line('no-channel-heartbeat', { waited: '243s', next: new Date(T0 + 4 * MIN).toISOString(), held: 'plugin-files-missing', missing: ['bin/bgos-launch.mjs'] })
  const read = (text: string | null, row: Record<string, unknown> = {}, claudeStartedAtMs: number | null = T0) => {
    const fs = memoryFs(text === null ? {} : { [path]: text }, [])
    if (text !== null) fs.touch(path, T0 + 4 * MIN)
    return stopped({ launcherLive: true, stateDir: state, ...row }, { fs, claudeStartedAtMs })
  }
  assert.equal(read(held), true)
  assert.equal(read(held, {}, null), true, 'a start nobody can read')
  assert.equal(read(held, { launcherLive: false }), false)
  assert.equal(read(held, { stateDir: null }), false)
  assert.equal(read(held, {}, T0 + 5 * MIN), false, 'about an earlier claude')
  assert.equal(read(null), false)
  assert.equal(read(line('no-channel-heartbeat', { waited: '243s', held: 'session-in-use' })), false)
  assert.equal(read(line('live', { held: 'plugin-files-missing' })), false, 'not a deaf launch')
  assert.equal(read(line('no-channel-heartbeat', { waited: '243s' }) + held), false, 'one line by contract')
})

test('a live launcher that has its own next try planned is left to make it: the Helper spends nothing meanwhile', () => {
  const now = T0 + 10 * MIN
  const due = now + 20 * MIN
  const HOLD = { allowed: false, state: 'channel_deaf', reason: LAUNCHER_RETRY_HOLD }
  assert.deepEqual(budget({ launcherDueAtMs: due }), HOLD)
  assert.deepEqual(budget({ launcherDueAtMs: due, attempts: 3, lastRestartAtMs: T0 - 5 * HOUR }), HOLD, 'also past its three')
  assert.deepEqual(budget({ launcherDueAtMs: due, failure: REMEMBERED, lastRestartAtMs: T0 }), HOLD, 'also a claude that never tried')
  assert.equal(LAUNCHER_RETRY_GRACE_MS, 10 * MIN)
  assert.deepEqual(budget({ launcherDueAtMs: due, now: due + 10 * MIN - 1 }), HOLD, 'its relaunch and its first look at the claude it started')
  assert.deepEqual(budget({ launcherDueAtMs: due, now: due + 10 * MIN }), GO, 'a launcher past its own time is not waited for')
  assert.deepEqual(budget({ launcherDueAtMs: now + DEAF_RETRY_CAP_MS + 10 * MIN }), HOLD, 'its longest wait')
  assert.deepEqual(budget({ launcherDueAtMs: now + DEAF_RETRY_CAP_MS + 10 * MIN + 1 }), GO, 'a time further off than any it plans is not believed')
  assert.deepEqual(budget({ launcherDueAtMs: null }), GO)
  assert.deepEqual(budget({ launcherDueAtMs: Number.NaN }), GO)
})

// -- the sweep ------------------------------------------------------------------------------------

test('the PC after the boot: an agent deaf since its relaunch met the remembered failure comes back at the sweep that confirms it, however recent its last restart', async () => {
  const pc = computer()
  pc.fs.writeFile(CACHE, JSON.stringify({ 'claude.ai Mail': { timestamp: T0, id: 'aa' }, ...failure(T0) }))
  // The Helper had restarted it for an update a little before the computer was restarted.
  pc.setRecord({ state: 'supervised', reason: 'canonical', since: 'x', lastRestartAt: new Date(T0 - 18 * MIN).toISOString() })
  pc.start('912', T0 + 2 * MIN)
  await pc.sweeps(12 * MIN)
  assert.equal(pc.restarts.length, 1)
  assert.ok(pc.restarts[0]!.at < T0 + 12 * MIN, 'before the half hour since its last restart was over, and so before the 15 minutes')
  assert.equal(pc.hears(), true)
  assert.deepEqual(pc.cached(), { 'claude.ai Mail': { timestamp: T0, id: 'aa' } }, 'the other server keeps its entry')
  await pc.sweeps(3 * HOUR)
  assert.equal(pc.restarts.length, 1, 'it hears: left alone')
})

test('the same agent once the 15 minutes are over and nobody has started the plugin since: still brought back at once', async () => {
  const pc = computer()
  pc.fs.writeFile(CACHE, JSON.stringify(failure(T0)))
  pc.start('912', T0 + 2 * MIN)
  pc.advance(20 * MIN)
  pc.setRecord({ state: 'failed', reason: 'no-channel-heartbeat: no live channel (restart_rate_limited)', since: 'x', target: 'channel-deaf', attempts: 0, lastRestartAt: new Date(T0 + 2 * MIN).toISOString() })
  await pc.sweeps(5 * MIN)
  assert.equal(pc.restarts.length, 1, 'inside the 30 minutes its last restart would hold any other agent')
  assert.equal(pc.hears(), true)
})

test('two agents deaf from the same boot both come back, one restart each', async () => {
  const pc = computer({ ids: ['912', '913'] })
  pc.fs.writeFile(CACHE, JSON.stringify(failure(T0)))
  pc.start('912', T0 + MIN)
  pc.start('913', T0 + 2 * MIN)
  await pc.sweeps(14 * MIN)
  assert.deepEqual(pc.restarts.map((r) => r.id).sort(), ['912', '913'])
  assert.deepEqual([pc.hears('912'), pc.hears('913')], [true, true])
})

test('a restart that cannot be made is not repeated at every look, and does not keep the next agent from its own', async () => {
  const pc = computer({ ids: ['912', '913'] })
  pc.held.brokenService = '912'
  pc.fs.writeFile(CACHE, JSON.stringify(failure(T0)))
  pc.start('912', T0 + MIN)
  pc.start('913', T0 + 2 * MIN)
  // Looked at only once the 15 minutes are over: the entry stands, and nobody takes an old one away.
  pc.advance(20 * MIN)
  await pc.sweeps(25 * MIN)
  assert.equal(pc.refused.length, 1)
  assert.equal(pc.hears('913'), true)
})

test('three restarts used up: a deaf session somebody is still typing in is left until it is quiet', async () => {
  const pc = computer({ plugin: () => NEVER })
  const transcript = transcriptPathFor({ configDir: CONFIG, cwd: `${HOME}/agents/912`, sessionId: pinOf('912') })
  pc.setRecord({ state: 'failed', reason: 'x', since: 'x', target: 'channel-deaf', attempts: 3, lastRestartAt: new Date(T0 - 2 * HOUR).toISOString() })
  pc.start('912', T0 - 2 * HOUR, false)
  for (let i = 0; i < 90; i++) {
    pc.fs.writeFile(transcript, '{}\n')
    pc.fs.touch(transcript, pc.clock.now)
    await pc.sweeps(MIN)
  }
  assert.equal(pc.restarts.length, 0)
  await pc.sweeps(40 * MIN)
  assert.equal(pc.restarts.length, 1)
})

test('three restarts used up: somebody who starts typing while the sweep is already deciding is not cut off either', async () => {
  /**
   * A quiet deaf session, typed in from the given look at its transcript on, or (`afterFirstAt`) from right after the
   * first look of the sweep at that time; how many looks came before its restart.
   */
  const run = async (typingFrom: number, cleared: boolean, afterFirstAt: number | null = null) => {
    const pc = computer({ plugin: () => NEVER })
    pc.start('912', T0 - 2 * HOUR, false)
    if (cleared) pc.clear()
    pc.setRecord({ state: 'failed', reason: 'x', since: 'x', target: 'channel-deaf', attempts: 3, lastRestartAt: new Date(T0 - 2 * HOUR).toISOString() })
    const transcript = pc.transcriptOf(pc.claudes.get('912')!.session)
    pc.fs.writeFile(transcript, '{}\n')
    pc.fs.touch(transcript, T0 - 2 * HOUR)
    const stat = pc.fs.stat
    let looks = 0
    let before = 0
    pc.fs.stat = (p) => {
      if (p === transcript) {
        if (++looks >= typingFrom) pc.fs.touch(transcript, pc.clock.now)
        if (pc.restarts.length === 0) before = looks
        if (pc.clock.now === afterFirstAt) typingFrom = 0
      }
      const seen = stat(p)
      if (p === transcript && pc.clock.now === afterFirstAt) pc.fs.touch(transcript, pc.clock.now)
      return seen
    }
    await pc.sweeps(20 * MIN)
    return { pc, before, quiet: () => { pc.fs.stat = stat } }
  }
  for (const cleared of [false, true]) {
    const nobody = await run(Number.POSITIVE_INFINITY, cleared)
    assert.equal(nobody.pc.restarts.length, 1, 'nobody types: restarted')
    assert.ok(nobody.before >= 2, `the sweep looks at the session again right before it restarts (${cleared ? 'after /clear' : 'in the pinned chat'}: ${nobody.before} looks)`)
    // At the last look before the restart, at the one before it, and between the first look of that sweep and its next.
    for (const [from, after] of [[nobody.before, null], [nobody.before - 1, null], [Number.POSITIVE_INFINITY, nobody.pc.restarts[0]!.at]] as const) {
      const { pc, quiet } = await run(from, cleared, after)
      assert.equal(pc.restarts.length, 0, `typing since look ${after === null ? from : 'one of the last sweep'} of ${nobody.before}${cleared ? ' after /clear' : ''}: ${pc.record().reason}`)
      quiet()
      await pc.sweeps(35 * MIN)
      assert.equal(pc.restarts.length, 1, 'once it has been quiet')
    }
  }
})

/** Live launchers that name no next try of their own, so the Helper goes on past its three. */
const NAME_NO_TRY = [
  ['hoai a person runs in a terminal of their own', { real: true }, { attended: true }],
  ['a launcher from before this update, which it outlives', { real: false }, null],
] as const
for (const [who, how, launched] of NAME_NO_TRY) for (const [names, what] of [[true, ''], [false, ', on a Claude Code that does not say which chat a claude is in']] as const) test(`${who}: after /clear somebody types in a new chat, and past its three the Helper leaves that alone too${what}`, async () => {
  const pc = computer({ authority: 'launcher', installed: true, names, plugin: () => NEVER, ...how })
  const stop = launched ? pc.launch('912', launched) : null
  if (!stop) pc.start('912')
  const ended = () => pc.record().attempts ?? 0
  const at: number[] = []
  let quietFrom = 0
  for (let minute = 0; minute < 6 * 60; minute++) {
    // Each new claude is back in the pinned chat; they clear it again before they type.
    if (pc.claudes.get('912')?.session === pinOf('912')) pc.clear()
    if (pc.claudes.has('912')) pc.type()
    quietFrom = pc.clock.now
    const before = ended()
    await pc.sweeps(MIN)
    if (ended() > before) at.push(Math.round((pc.clock.now - T0) / MIN))
  }
  assert.equal(at.length, 3, `ended under the person at minute ${at.join(', ')}`)
  assert.ok(at[2]! < 90, `the first three come whatever the session does: ${at.join(', ')}`)
  assert.match(String(pc.record().reason), /recent_activity/)
  while (ended() === 3 && pc.clock.now < quietFrom + 45 * MIN) await pc.sweeps(MIN)
  assert.equal(ended(), 4, 'nobody types any more: started again')
  assert.ok(pc.clock.now - quietFrom >= 30 * MIN, 'once it has been quiet for 30 minutes')
  await stop?.()
})

for (const how of ['the sweep', 'Fix'] as const) test(`three restarts used up: somebody in ANOTHER claude of the same folder all day does not keep a deaf agent deaf: ${how}`, async () => {
  const pc = computer({ plugin: () => NEVER })
  const theirs = '0e7e0000-0000-4000-8000-000000000001'
  pc.start('912', T0 - 2 * HOUR, false)
  pc.setRecord({ state: 'failed', reason: 'x', since: 'x', target: how === 'Fix' ? 'checkup' : 'channel-deaf', attempts: 3, lastRestartAt: new Date(T0 - 2 * HOUR).toISOString() })
  pc.fs.writeFile(`${CONFIG}/sessions/70001.json`, JSON.stringify({ pid: 70_001, sessionId: theirs, cwd: `${HOME}/agents/912`, startedAt: T0 - HOUR, kind: 'interactive' }))
  for (let minute = 0; minute < 20; minute++) {
    pc.fs.writeFile(pc.transcriptOf(theirs), '{}\n')
    pc.fs.touch(pc.transcriptOf(theirs), pc.clock.now)
    if (how === 'the sweep') await pc.sweeps(MIN)
  }
  if (how === 'Fix') await pc.fix()
  assert.equal(pc.restarts.length, 1, String(pc.record().reason))
})

test('the chat a claude of the agent is in now, as the Helper reads it: on Windows and Mac paths, with a start time that is a little off, and never by a date far ahead', () => {
  const [pinned, open, old] = [pinOf('912'), 'c1ea0000-0000-4000-8000-000000000001', '01d00000-0000-4000-8000-000000000001']
  for (const [configDir, cwd, sep] of [['/Users/person/.claude', '/Users/person/agents/912', '/'], ['C:\\agents\\claude-config', 'C:\\agents\\912', '\\']] as const) {
    const at = (sessionId: string) => transcriptPathFor({ configDir, cwd, sessionId })
    const names = (startedAt: number) => JSON.stringify({ pid: 7001, sessionId: open, cwd, startedAt })
    const ask = (files: Record<string, string>, times: Array<[string, number]>, over = {}) => {
      const fs = memoryFs({ ...files, ...Object.fromEntries(times.map(([id]) => [at(id), '{}\n'])) })
      for (const [id, ms] of times) fs.touch(at(id), ms)
      return claudeChatActivity({ cwd, configDir, pids: [7001], startedAtMs: T0, fs, now: T0 + HOUR, ...over }).filter((ms) => ms !== null)
    }
    const file = `${configDir}${sep}sessions${sep}7001.json`
    const times: Array<[string, number]> = [[pinned, T0 + MIN], [open, T0 + 9 * MIN], [old, T0 + 20 * MIN]]
    assert.deepEqual(ask({ [file]: names(T0 + 485) }, times), [T0 + 9 * MIN])
    assert.deepEqual(ask({ [file]: names(T0 - 2 * SEC) }, times), [T0 + 9 * MIN], 'the process list rounds a start')
    assert.deepEqual(ask({ [file]: names(T0 + 485) }, times, { startedAtMs: null }), [T0 + 9 * MIN], 'a start nobody could read')
    const theirs = { [`${configDir}${sep}sessions${sep}7002.json`]: JSON.stringify({ pid: 7002, sessionId: old, cwd, startedAt: T0 - 30 * SEC }) }
    assert.deepEqual(ask({ ...theirs, [file]: names(T0 + 485) }, times), [T0 + 9 * MIN], 'somebody else\'s claude in the folder, started moments before')
    assert.equal(Math.max(...ask({ [file]: names(T0 - HOUR) }, times)), T0 + 20 * MIN, 'left by an earlier claude: the newest of the folder')
    assert.equal(Math.max(...ask({}, [...times.slice(0, 2), [old, T0 + HOUR + 6 * MIN]])), T0 + 9 * MIN, 'an old chat dated far ahead holds nothing')
    assert.equal(Math.max(...ask({}, [...times.slice(0, 2), [old, T0 + HOUR + 4 * MIN]])), T0 + HOUR + 4 * MIN, 'a little ahead is a clock that is a little off')
    assert.deepEqual(ask({}, times, { cwd: null }), [], 'no folder, nothing to look at')
    assert.deepEqual(ask({ ...theirs, [file]: names(T0 + 485) }, times, { cwd: null }), [T0 + 9 * MIN], 'the folder is not known: Claude Code names it for this very process')
  }
})

test('where an agent\'s chats are looked for: what its launch record says, also when its row has none, never by the record of another agent, and it says when nobody can tell', () => {
  const [state, job] = [`${HOME}/.bgos-agent/912`, `${HOME}/link-to-912`]
  const [cwd, helper] = [`${HOME}/agents/912`, `${HOME}/helper-claude`]
  const recipe = (over = {}) => buildLaunchRecipe({ assistantId: '912', cwd, argv: [], installMethod: 'marketplace', pluginRoot: ROOT, node: null, startedAt: 'x', pid: null, claudeConfigDir: LOGIN, ...over })
  const chats: Array<[string, string, number]> = [[LOGIN, cwd, 9], [LOGIN, job, 8], [CONFIG, cwd, 7], [helper, cwd, 6], [helper, job, 5]]
  const ask = (row: Record<string, unknown>, record: unknown, named: Record<string, unknown> | null = null, pids = [7001]) => {
    const fs = memoryFs({
      ...(record ? { [`${state}/launch.json`]: JSON.stringify(record) } : {}),
      ...(named ? { [`${named.in ?? helper}/sessions/7001.json`]: JSON.stringify({ pid: 7001, sessionId: pinOf('912'), startedAt: T0, ...named }) } : {}),
    })
    for (const [configDir, folder, minute] of chats) {
      const path = transcriptPathFor({ configDir, cwd: folder, sessionId: pinOf('912') })
      fs.writeFile(path, '{}\n')
      fs.touch(path, T0 + minute * MIN)
    }
    const { activityMs, sure } = agentChatActivity({ assistantId: '912', home: HOME, stateDir: state, cwd: null, recipe: null, ...row }, { env: { CLAUDE_CONFIG_DIR: helper }, fs, pids, startedAtMs: T0, now: T0 + HOUR })
    return [...activityMs.map((ms) => ms && (ms - T0) / MIN), sure]
  }
  // hoai runs it (its launcher lives), and Claude Code names no chat: the launch record is that hoai's.
  const live = { launcherLive: true }
  assert.deepEqual(ask({ ...live, cwd, recipe: recipe() }, null), [9, true], 'the row has its record')
  assert.deepEqual(ask({ ...live, cwd }, recipe()), [9, true], 'a row with a folder and no record')
  assert.deepEqual(ask(live, recipe()), [9, true], 'a row with neither')
  assert.deepEqual(ask({ ...live, cwd: job }, recipe()), [8, 9, true], 'a job that spells the folder in another way: both')
  assert.deepEqual(ask({ ...live, cwd }, recipe({ claudeConfigDir: null })), [7, true], 'started with no Claude folder of its own: the default one, not the Helper\'s')
  assert.deepEqual(ask({ ...live, cwd }, recipe({ assistantId: '913' })), [6, false], 'the record of another agent says nothing about this one')
  // No hoai runs it: the record may be from before something else started it.
  assert.deepEqual(ask({ cwd, recipe: recipe() }, null), [9, false])
  assert.deepEqual(ask({ cwd }, recipe()), [9, false])
  assert.deepEqual(ask({ cwd }, null), [6, false], 'never started by hoai: the Helper\'s own, for want of a better one')
  assert.deepEqual(ask({}, null), [false], 'nobody knows its folder')
  // Claude Code names the chat of this very process: no folder and no record is needed, nor believed.
  assert.deepEqual(ask({}, null, { cwd: job }), [5, true])
  assert.deepEqual(ask({ cwd, recipe: recipe() }, null, { cwd: job }), [5, true], 'an old record, which names another Claude folder')
  assert.deepEqual(ask({ cwd, recipe: recipe() }, null, { in: CONFIG, cwd }), [7, true], 'named in neither of those two, but in the default Claude folder')
  assert.deepEqual(ask({}, null, { cwd: job, startedAt: T0 - HOUR }), [false], 'left by an earlier claude')
  assert.deepEqual(ask({}, null, { cwd: job }, [7001, 7002]), [5, false], 'one of two is named: the other may be the one somebody types in')
  assert.deepEqual(ask({ ...live, cwd }, recipe(), { cwd: job }, [7001, 7002]), [5, 9, true], 'and the chats of the agent\'s folder count for that one')
  assert.deepEqual(ask({ cwd }, null, { cwd: job }, [7001, 7002]), [5, 6, false], 'also when the first is named in the very Claude folder the other is looked for in')
  assert.deepEqual(ask({ ...live, cwd }, recipe(), { cwd: job, sessionId: 'c1ea0000-0000-4000-8000-000000000009' }), [null, true], 'the chat it names was never written: nobody typed in it')
  assert.deepEqual(ask({}, null, { cwd: `${HOME}/agents/912-worktree` }), [6, true], 'the chat it names is kept under another folder: the newest there is')
  assert.deepEqual(ask({ ...live, declaredLauncher: true, cwd }, recipe()), [9, false], 'a launcher the agent\'s daemon speaks for writes no launch record')
  assert.deepEqual(ask({ ...live, cwd }, recipe(), { cwd: job, startedAt: T0 }, []), [9, true], 'no process could be read: the agent\'s folder')
  assert.deepEqual(ask({ cwd }, recipe(), { cwd: job, startedAt: T0 }, []), [9, false])
  chats.push([helper, job, 12 * 60])
  assert.deepEqual(ask({}, null, { cwd: job }), [null, true], 'the chat it names is dated far ahead: no sign of anybody')
  const here = memoryFs({ 'sessions/7001.json': JSON.stringify({ pid: 7001, sessionId: pinOf('912'), cwd, startedAt: T0 }) })
  const nowhere = { assistantId: '912', cwd: null, recipe: null }
  assert.deepEqual(agentChatActivity(nowhere, { env: {}, fs: here, pids: [7001], startedAtMs: T0, now: T0 + HOUR }), { activityMs: [], sure: false }, 'nor even its home: not looked for beside the Helper itself')
  here.writeFile(transcriptPathFor({ configDir: '', cwd, sessionId: pinOf('912') }), '{}\n')
  assert.deepEqual(agentChatActivity({ ...nowhere, ...live, cwd, recipe: recipe({ claudeConfigDir: null }) }, { env: {}, fs: here, pids: [7002], startedAtMs: T0, now: T0 + HOUR }), { activityMs: [], sure: false }, 'its folder is known, but no Claude folder: nobody can tell')
})

test('the Helper follows a chat that is kept under another folder: past its three it leaves alone who types there, and tries again once it is quiet', async () => {
  // They took up a chat with /resume that was begun in another folder, and Claude Code goes on writing it there.
  const pc = computer({ plugin: () => NEVER })
  pc.start('912')
  for (let minute = 0; minute < 6 * 60; minute++) {
    if (pc.claudes.get('912')!.session === pinOf('912')) pc.clear()
    const elsewhere = pc.transcriptOf(pc.claudes.get('912')!.session, 'elsewhere')
    pc.fs.writeFile(elsewhere, '{}\n')
    pc.fs.touch(elsewhere, pc.clock.now)
    await pc.sweeps(MIN)
  }
  const at = pc.restarts.map((r) => Math.round((r.at - T0) / MIN))
  assert.equal(at.length, 3, `ended under the person at minute ${at.join(', ')}`)
  assert.match(String(pc.record().reason), /recent_activity/)
  await pc.sweeps(31 * MIN)
  assert.equal(pc.restarts.length, 4, 'once it is quiet')
})

test('Fix past the three restarts goes by the chat somebody is in after /clear too', async () => {
  for (const names of [true, false]) {
    const pc = computer({ names, plugin: () => SEC })
    pc.start('912', T0 - 2 * HOUR, false)
    pc.setRecord({ state: 'failed', reason: 'x', since: 'x', target: 'checkup', attempts: 3, lastRestartAt: new Date(T0 - 2 * HOUR).toISOString() })
    pc.clear()
    pc.type()
    pc.advance(MIN)
    const end = await pc.fix()
    assert.equal(pc.restarts.length, 0, JSON.stringify(end))
    assert.match(end.actions[0].detail, /recent_activity: it was active in the last minutes/)
    pc.advance(30 * MIN)
    await pc.fix()
    assert.equal(pc.restarts.length, 1, 'once it is quiet')
    assert.equal(pc.hears(), true)
  }
})

test('the chat somebody is in after /clear is looked for in THIS agent\'s Claude folder, not in the Helper\'s own', async () => {
  for (const how of ['the sweep', 'Fix'] as const) {
    const pc = computer({ helperConfig: `${HOME}/helper-claude`, plugin: () => NEVER })
    pc.start('912', T0 - 2 * HOUR, false)
    pc.setRecord({ state: 'failed', reason: 'x', since: 'x', target: how === 'Fix' ? 'checkup' : 'channel-deaf', attempts: 3, lastRestartAt: new Date(T0 - 2 * HOUR).toISOString() })
    pc.clear()
    for (let minute = 0; minute < 20; minute++) {
      pc.type()
      await pc.sweeps(how === 'the sweep' ? MIN : 0)
    }
    if (how === 'Fix') await pc.fix()
    assert.equal(pc.restarts.length, 0, `${how}: ${pc.record().reason}`)
  }
})

/** The Claude folder of a saved login, which its launcher gave the agent; the Helper stays on the default one. */
const LOGIN = `${HOME}/.bgos-agent/accounts/work`
/** An agent the inventory drops the launch record of: its folder has no pin file, and it is not alone on the computer. */
const UNPINNED = { ids: ['912', '913'], pins: false, folders: true, plugin: () => NEVER }
for (const [who, how] of [
  ['a service runs it, on a saved login', { login: LOGIN }],
  ['a keep-alive script of the owner runs it, and nothing names its folder', { authority: 'script' as const }],
  ['a keep-alive script of the owner runs it, on a saved login', { authority: 'script' as const, login: LOGIN }],
  ['a keep-alive script of the owner starts claude itself, so nothing says how it was started', { authority: 'script' as const, recorded: false }],
  ['a keep-alive script of the owner starts claude itself, beside an old launch record', { authority: 'script' as const, recorded: 'before' as const }],
  ['a job of the owner starts claude itself, beside an old launch record', { recorded: 'before' as const }],
  ['a job of the owner starts claude itself, beside an old launch record the inventory keeps', { recorded: 'before' as const, pins: true }],
] as const) for (const cleared of [true, false]) test(`an agent ${'pins' in how ? 'with its pin file' : 'whose folder has no pin file, beside another agent'} (${who}): past its three the Helper leaves alone who types ${cleared ? 'after /clear' : 'in the pinned chat'}`, async () => {
  const pc = computer({ ...UNPINNED, ...how })
  pc.listed.ids = [912]
  pc.start('912')
  for (let minute = 0; minute < 6 * 60; minute++) {
    if (cleared && pc.claudes.get('912')!.session === pinOf('912')) pc.clear()
    pc.type()
    await pc.sweeps(MIN)
  }
  const at = pc.restarts.map((r) => Math.round((r.at - T0) / MIN))
  assert.equal(at.length, 3, `ended under the person at minute ${at.join(', ')}`)
  assert.match(String(pc.record().reason), /recent_activity/)
  for (let held = 0; held < 18; held++) {
    for (let minute = 0; minute < 10; minute++) { pc.type(); pc.advance(MIN) }
    await pc.aloneFix(true)
  }
  assert.equal(pc.restarts.length, 3, 'nor does a check up it starts alone')
  await pc.sweeps(45 * MIN)
  assert.equal(pc.restarts.length, 4, 'nobody types any more: started again')
})

for (const [why, how] of [
  ['no launch record', { authority: 'script' as const, recorded: false }],
  ['the launch record is an old one', { authority: 'script' as const, recorded: 'before' as const }],
  ['a job of the owner starts it, and the launch record is an old one', { recorded: 'before' as const }],
] as const) test(`where nobody can tell whether somebody types in a deaf agent, the Helper by itself stops after its three, as before; the owner\'s Fix does not (${why})`, async () => {
  // Something of the owner's own starts claude, in a Claude folder nobody knows: no chat to be seen.
  const pc = computer({ ...UNPINNED, ...how, login: LOGIN })
  pc.listed.ids = [912]
  pc.start('912')
  for (let minute = 0; minute < 6 * 60; minute++) {
    pc.type()
    await pc.sweeps(MIN)
  }
  const at = pc.restarts.map((r) => Math.round((r.at - T0) / MIN))
  assert.equal(at.length, 3, `ended under the person at minute ${at.join(', ')}`)
  assert.match(String(pc.record().reason), /attempts_exhausted/)
  pc.type()
  await pc.aloneFix(true)
  assert.equal(pc.restarts.length, 3, 'nor does a check up it starts alone')
  const pressed = await pc.fix()
  assert.equal(pc.restarts.length, 4, `somebody pressed: ${JSON.stringify(pressed.actions)}`)
  pc.advance(30 * MIN)
  pc.setRecord({ ...pc.record(), target: 'checkup', attempts: 3, lastRestartAt: new Date(pc.clock.now - 2 * HOUR).toISOString() })
  const again = await pc.fix()
  assert.equal(pc.restarts.length, 5, `and again, past three presses too: ${JSON.stringify(again.actions)}`)
})

for (const [who, how] of [
  ['on a saved login', { login: LOGIN }],
  ['its launch record is an old one, which names another', { authority: 'script' as const, recorded: 'before' as const }],
] as const) test(`a failed connect Claude Code remembers is looked for, and taken away, in the Claude folder an agent without a pin file runs with (${who})`, async () => {
  const pc = computer({ ...UNPINNED, ...how, plugin: () => SEC })
  pc.listed.ids = [912]
  pc.fs.writeFile(`${'login' in how ? how.login : CONFIG}/mcp-needs-auth-cache.json`, JSON.stringify(failure(T0)))
  pc.start('912', T0 + MIN)
  pc.held.until = T0 + 12 * MIN
  await pc.sweeps(10 * MIN)
  assert.equal(pc.restarts.length, 0, `restarted into it: ${pc.record().reason}`)
  assert.match(String(pc.record().reason), new RegExp(PLUGIN_SKIPPED_HOLD))
  await pc.sweeps(10 * MIN)
  assert.equal(pc.restarts.length, 1)
  assert.equal(pc.hears(), true)
})

/** A deaf agent whose launcher names no try, after the Helper's own three; `typed`: minutes with somebody in the chat they cleared to. */
const pastTheThree = async ({ folders = false } = {}) => {
  const pc = computer({ authority: 'launcher', installed: true, plugin: () => NEVER, folders })
  pc.start('912')
  const typed = async (minutes: number) => {
    for (let minute = 0; minute < minutes; minute++) {
      if (pc.claudes.get('912')!.session === pinOf('912')) pc.clear()
      pc.type()
      await pc.sweeps(MIN)
    }
  }
  await typed(3 * 60)
  assert.equal(pc.restarts.length, 3)
  return { pc, typed }
}

for (const alone of [true, 'step'] as const) test(`the Helper's three are three, whichever way it restarts: a check up it starts alone (${alone}) ends no session somebody types in, and the owner's own Fix starts no new three`, async () => {
  const { pc, typed } = await pastTheThree()
  const held = await pc.aloneFix(alone)
  assert.equal(pc.restarts.length, 3, JSON.stringify(held))
  assert.match(held.actions[0].detail, /recent_activity: it was active in the last minutes/)
  await typed(2 * 60)
  assert.equal(pc.restarts.length, 3)
  await pc.fix()
  assert.equal(pc.restarts.length, 4, 'somebody pressed: the sweep\'s three do not hold that')
  assert.equal(pc.record().deafRestarts, 3, 'and it uses up none of them')
  await typed(3 * 60)
  assert.equal(pc.restarts.length, 4, `the sweep began a new three: ${pc.record().reason}`)
})

for (const [press, ended] of [['aloneFix', 3], ['fix', 4]] as const) test(`a deaf agent somebody types in, restarted by ${press === 'fix' ? 'the owner\'s Fix, which uses up none of the Helper\'s three' : 'a check up the Helper started alone, which is one of its three'}`, async () => {
  const pc = computer({ authority: 'launcher', installed: true, plugin: () => NEVER })
  pc.start('912')
  pc.advance(8 * MIN)
  await (press === 'fix' ? pc.fix() : pc.aloneFix(true))
  assert.equal(pc.restarts.length, 1)
  for (let minute = 0; minute < 5 * 60; minute++) {
    if (pc.claudes.get('912')!.session === pinOf('912')) pc.clear()
    pc.type()
    await pc.sweeps(MIN)
  }
  assert.equal(pc.restarts.length, ended, String(pc.record().reason))
})

test('past the three a check up the Helper starts alone keeps the hour between two tries as well, when nobody types', async () => {
  const { pc } = await pastTheThree()
  await pc.sweeps(31 * MIN)
  assert.equal(pc.restarts.length, 4, 'quiet for 30 minutes')
  pc.advance(40 * MIN)
  await pc.aloneFix(true)
  assert.equal(pc.restarts.length, 4, 'not after 40 minutes')
  pc.advance(25 * MIN)
  await pc.aloneFix(true)
  assert.equal(pc.restarts.length, 5)
})

test('a check up the Helper starts alone goes on from the three that the Helper before this update counted, and starts no new three', async () => {
  const { pc, typed } = await pastTheThree()
  const { deafRestarts, ...older } = pc.record()
  assert.equal(deafRestarts, 3)
  pc.setRecord(older)
  pc.advance(65 * MIN)
  await pc.aloneFix(true)
  assert.equal(pc.restarts.length, 4, 'quiet for an hour')
  assert.equal(pc.record().deafRestarts, 4)
  await typed(3 * 60)
  assert.equal(pc.restarts.length, 4, String(pc.record().reason))
})

test('and it ends no session somebody types in for that: right after this update too, the three counted before it are used up', async () => {
  const { pc } = await pastTheThree()
  const { deafRestarts, ...older } = pc.record()
  assert.equal(deafRestarts, 3)
  pc.setRecord(older)
  for (let minute = 0; minute < 65; minute++) {
    pc.type()
    pc.advance(MIN)
  }
  await pc.aloneFix(true)
  assert.equal(pc.restarts.length, 3, String(pc.record().reason))
})

for (const by of ['this Helper', 'the Helper before this update'] as const) test(`an update that lands on a deaf agent past the three restarts it once, and starts no new three: they were counted by ${by}`, async () => {
  const { pc, typed } = await pastTheThree({ folders: true })
  if (by !== 'this Helper') {
    const { deafRestarts, ...older } = pc.record()
    assert.equal(deafRestarts, 3)
    pc.setRecord(older)
  }
  pc.fs.writeFile(`${CONFIG}/plugins/installed_plugins.json`, JSON.stringify({ version: 2, plugins: { 'hoai@hoai': [{ scope: 'user', version: '0.92.74', installPath: ROOT, lastUpdated: new Date(pc.clock.now).toISOString() }] } }))
  await typed(4 * 60)
  assert.equal(pc.restarts.length, 4, String(pc.record().reason))
})

test('the count of a deaf agent\'s restarts ends once it has heard for half an hour, whoever made them, and not before', async () => {
  const run = async (heardFor: number) => {
    const pc = computer({ plugin: () => NEVER })
    pc.start('912', T0 - 2 * HOUR, true)
    pc.setRecord({ state: 'restarted', reason: 'checkup:service', since: 'x', target: 'checkup', attempts: 1, deafRestarts: 3, lastRestartAt: new Date(T0 - 2 * HOUR).toISOString() })
    await pc.sweeps(heardFor)
    const { target, attempts, deafRestarts } = pc.record()
    pc.claudes.get('912')!.hears = false
    for (let minute = 0; minute < 40; minute++) {
      if (pc.claudes.get('912')!.session === pinOf('912')) pc.clear()
      pc.type()
      await pc.sweeps(MIN)
    }
    return { restarts: pc.restarts.length, record: { target, attempts, deafRestarts } }
  }
  assert.deepEqual(await run(10 * MIN), { restarts: 0, record: { target: 'checkup', attempts: 1, deafRestarts: 3 } }, 'a channel that comes up for a moment gives nothing back')
  const settled = await run(35 * MIN)
  assert.deepEqual(settled.record, { target: 'checkup', attempts: 1, deafRestarts: undefined }, 'the check up\'s own count is not this one\'s to end')
  assert.ok(settled.restarts > 0, 'deaf again later: its first tries wait for nobody')
})

test('only restarts for a dead channel count as those: not a start of an agent that was not running, and a failure of another kind is not held by them', async () => {
  const stopped = computer({ plugin: () => SEC })
  await stopped.aloneFix(true)
  assert.equal(stopped.restarts.length, 1)
  assert.deepEqual([stopped.record().target, stopped.record().deafRestarts], ['checkup', undefined])
  const pc = computer({ plugin: () => NEVER })
  pc.setRecord({ state: 'failed', reason: 'x', since: 'x', target: 'checkup', attempts: 1, deafRestarts: 1, lastRestartAt: new Date(T0 - 2 * HOUR).toISOString() })
  pc.start('912', T0)
  await pc.sweeps(MIN)
  assert.equal(pc.record().state, 'supervised', 'its claude runs and is still starting')
})

test('a remembered failure that cannot be taken away: no restart into it, no try spent, and the row says why; the restart comes when it ends', async () => {
  const pc = computer()
  pc.fs.writeFile(CACHE, JSON.stringify(failure(T0)))
  pc.held.until = T0 + HOUR
  pc.start('912', T0 + MIN)
  const waiting = await pc.sweeps(13 * MIN)
  assert.equal(pc.restarts.length, 0)
  assert.deepEqual(waiting.agents.map((a: any) => [a.state, a.reason]), [['failed', `no-channel-heartbeat: no live channel (${PLUGIN_SKIPPED_HOLD})`]])
  assert.equal(pc.record().attempts ?? 0, 0)
  await pc.sweeps(5 * MIN)
  assert.equal(pc.restarts.length, 1)
  assert.ok(pc.restarts[0]!.at >= T0 + 15 * MIN)
  assert.equal(pc.hears(), true)
})

test('a deaf agent is never left for good: three restarts, then one about every hour, until the plugin answers; then never again', async () => {
  const healed = T0 + 6 * HOUR
  const pc = computer({ plugin: (at) => (at >= healed ? SEC : NEVER) })
  pc.start('912', T0)
  await pc.sweeps(6 * HOUR)
  const at = pc.restarts.map((r) => r.at)
  assert.ok(at.length >= 6, `${at.length} restarts in 6 hours`)
  for (let i = 1; i < at.length; i++) {
    const gap = at[i]! - at[i - 1]!
    assert.ok(gap >= (i < 3 ? 30 : 60) * MIN, `restart ${i + 1} came ${gap / MIN} min after the one before`)
    assert.ok(gap <= 70 * MIN)
  }
  await pc.sweeps(80 * MIN)
  assert.equal(pc.hears(), true)
  const count = pc.restarts.length
  await pc.sweeps(5 * HOUR)
  assert.equal(pc.restarts.length, count)
})

test('an agent the server does not name as kept running is said once, with where to look; so is one it names that is not here', async () => {
  const pc = computer({ ids: ['912', '913'] })
  pc.listed.ids = [912, 999]
  pc.start('912', T0 - HOUR, true)
  await pc.sweeps(5 * MIN)
  const said = () => pc.logs.filter((l) => l.startsWith('keep-alive: not brought back'))
  assert.equal(said().length, 1, pc.logs.join('\n'))
  assert.match(said()[0]!, /not brought back after a restart, because the server does not name them as kept running: 913 .*Always-on.*Integrations/)
  assert.ok(pc.logs.some((l) => /named as kept running but not set up on this computer: 999/.test(l)))
  assert.equal(pc.restarts.length, 0)
  pc.listed.ids = [912, 913]
  await pc.sweeps(5 * MIN)
  assert.equal(said().length, 1)
})

/** 21 Nov on the model's calendar, the hour and minute of the PC's own log. */
const at = (time: string) => Date.parse(`2026-11-21T${time}.000Z`)
/** An update restart minutes before the computer was restarted, whose agent never answered. */
const failedUpdateRestart = { state: 'failed', reason: 'agent_deaf_after_restart', since: 'x', target: '0.92.73', attempts: 1, lastRestartAt: '2026-11-21T18:49:39.000Z' }

test('an update restart that failed minutes before the boot, then a deaf start after it: the Helper alone brings it back at the look that confirms it, not when the half hour is over', async () => {
  const pc = computer({ now: at('18:51:39') })
  pc.setRecord(failedUpdateRestart)
  pc.clock.now = at('18:55:24')
  pc.boot(at('18:54:44'))
  // Its own connect failed and another agent's start took the note away since: nothing says it never tried.
  pc.start('912', at('18:59:35'), false)
  await pc.sweeps(30 * MIN)
  assert.equal(pc.restarts.length, 1)
  assert.ok(pc.restarts[0]!.at <= at('19:07:30'), `restarted at ${new Date(pc.restarts[0]!.at).toISOString()}; the real one waited until 19:20:42`)
  assert.equal(pc.hears(), true)
})

test('a computer that restarts again and again gives no endless pass: three restarts, then no more within the hour', async () => {
  const pc = computer({ plugin: () => NEVER })
  pc.setRecord(failedUpdateRestart)
  for (let n = 0; n < 6; n++) {
    pc.boot()
    pc.start('912', pc.clock.now + 30 * SEC, false)
    await pc.sweeps(10 * MIN)
  }
  assert.equal(pc.restarts.length, 3)
})

// -- the owner's Restart and Fix --------------------------------------------------------------------

for (const press of ['ownerRestart', 'fix'] as const) {
  const name = press === 'fix' ? 'Fix' : 'the owner Restart'

  test(`${name} inside the 15 minutes takes the remembered failure away first, and the agent answers`, async () => {
    const pc = computer({ authority: 'launcher' })
    pc.fs.writeFile(CACHE, JSON.stringify(failure(T0)))
    pc.setRecord({ state: 'failed', reason: 'x', since: 'x', target: 'channel-deaf', attempts: 3, lastRestartAt: new Date(T0 + 2 * MIN).toISOString() })
    pc.start('912', T0 + 2 * MIN)
    pc.advance(8 * MIN)
    const end = await pc[press]()
    assert.equal(end.state, 'done', JSON.stringify(end))
    assert.equal(pc.restarts.length, 1)
    assert.equal(pc.hears(), true)
    if (press === 'fix') assert.deepEqual(end.actions.map((a: any) => [a.cause, a.outcome]), [['daemon_down', 'fixed']])
  })

  test(`${name} that cannot take it away restarts nothing and says why in plain words`, async () => {
    const pc = computer({ authority: 'launcher' })
    pc.fs.writeFile(CACHE, JSON.stringify(failure(T0)))
    pc.held.until = T0 + HOUR
    pc.start('912', T0 + 2 * MIN)
    pc.advance(8 * MIN)
    const end = await pc[press]()
    assert.equal(pc.restarts.length, 0)
    const said = press === 'fix' ? end.actions[0].detail : end.message
    assert.match(said, press === 'fix' ? /^Not fixed yet: after a slow start/ : /^Not restarted: after a slow start/, 'nothing was tried, so nothing failed')
    if (press === 'fix') assert.match(end.message, /not fixed yet 1 .*failed 0$/)
    assert.match(said, /about 7 more minutes/, 'how long it still lasts')
    assert.match(said, /try again/)
    assert.doesNotMatch(said, /cache|MCP|EPERM|mcp-needs-auth|deaf/i, said)
    assert.equal(pc.record().attempts ?? 0, 0, 'no restart was used up')
  })
}

test('the owner Restart waits for a plugin that is only slow: an answer 100 s after the restart still counts', async () => {
  const pc = computer({ authority: 'launcher', plugin: () => 95 * SEC })
  pc.start('912', T0 - 20 * MIN, false)
  const end = await pc.ownerRestart()
  assert.equal(end.state, 'done', JSON.stringify(end))
  assert.equal(pc.restarts.length, 1)
})

for (const [authority, how, next] of [
  // Its own service starts hoai unattended, and that one looks again.
  ['service', 'service', /HOAI tries again by itself/],
  // The hoai that is running may be one a person typed: nothing is promised.
  ['launcher', 'marker', /if that lasts, press Fix/],
] as const) {
  test(`the owner Restart of an agent that stays silent says what happens next, not only a code: via ${how}`, async () => {
    const pc = computer({ authority, plugin: () => NEVER })
    pc.start('912', T0 - 20 * MIN, false)
    const end = await pc.ownerRestart()
    assert.equal(end.state, 'failed')
    assert.ok(end.message.startsWith(`not back: restarted via ${how}, but it did not answer: agent_deaf_after_restart`), end.message)
    assert.match(end.message, next)
    assert.ok(pc.clock.now - T0 <= 180 * SEC, 'inside the time the app waits')
  })
}

test('the owner Restart says an agent is running only when it saw it run', async () => {
  const pc = computer({ authority: 'launcher', plugin: () => NEVER })
  pc.start('912', T0 - 20 * MIN, false)
  pc.held.blind = true
  const end = await pc.ownerRestart()
  assert.equal(end.state, 'failed')
  assert.match(end.message, /^not back: restarted via marker, but it did not answer: /)
  assert.doesNotMatch(end.message, /is running/)
})

// -- every way an agent is restarted ------------------------------------------------------------------

for (const [tier, row] of [
  ['the live launcher', { supervisor: 'launcher-live' }],
  ['a keep-alive script', { supervisor: 'none', keepalive: { pid: 40, claudePid: 41 } }],
  ['a service', { supervisor: 'service', service: { kind: 'launchd', handle: 'ai.example.job', via: 'job' } }],
  ['its launch recipe', { supervisor: 'none' }],
] as const) {
  test(`restarting an agent through ${tier} takes the remembered failure away before it acts`, async () => {
    const order: string[] = []
    const fs = memoryFs({ [CACHE]: JSON.stringify(failure(T0)) }, [`${HOME}/agents/912`])
    const note = (what: string) => order.push(`${what}:${fs.readFile(CACHE)}`)
    const write = fs.writeFile
    fs.writeFile = (p, t, o) => { if (p.endsWith('restart-requested.json')) note('act'); write(p, t, o) }
    const agent = { assistantId: '912', home: HOME, stateDir: `${HOME}/.bgos-agent/912`, pluginStateDir: `${HOME}/.bgos-plugin-state/912`, cwd: `${HOME}/agents/912`, recipe: { cwd: `${HOME}/agents/912`, pluginRoot: ROOT, node: 'node' }, ...row }
    const deps = {
      platform: 'darwin', fs, now: () => T0 + MIN, env: {}, uid: 501, hasTmux: true, hasScript: true, pidAlive: () => true, processes: [],
      exec: async () => { note('act'); return { code: 0, stdout: '', stderr: '', error: null, timedOut: false } },
      kill: () => note('act'),
      spawnDetached: () => { note('act'); return { pid: 1 } },
    }
    const out = await restartAgent(agent as any, deps as any)
    assert.equal(out.ok, true, out.message)
    assert.deepEqual(order, ['act:{}'])
  })
}

test('a remembered failure that cannot be taken away: a start of a new hoai still goes ahead (it waits it out itself); a restart that would end the running claude does not', async () => {
  const held = () => {
    const fs = memoryFs({ [CACHE]: JSON.stringify(failure(T0)) }, [`${HOME}/agents/912`])
    const rename = fs.rename
    fs.rename = (from, to) => {
      if (to === CACHE) throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
      rename(from, to)
    }
    return fs
  }
  const acts: string[] = []
  const agent = (row: Record<string, unknown>) => ({ assistantId: '912', home: HOME, stateDir: `${HOME}/.bgos-agent/912`, pluginStateDir: `${HOME}/.bgos-plugin-state/912`, cwd: `${HOME}/agents/912`, recipe: { cwd: `${HOME}/agents/912`, pluginRoot: ROOT, node: 'node' }, ...row })
  const deps = (fs: MemoryFs) => ({
    platform: 'darwin', fs, now: () => T0 + MIN, env: {}, uid: 501, hasTmux: true, hasScript: true, pidAlive: () => false, processes: [],
    exec: async () => { acts.push('exec'); return { code: 0, stdout: '', stderr: '', error: null, timedOut: false } },
    kill: () => acts.push('kill'),
    spawnDetached: () => { acts.push('spawn'); return { pid: 1 } },
  })
  const started = await restartAgent(agent({ supervisor: 'none' }) as any, deps(held()) as any)
  assert.equal(started.ok, true, started.message)
  assert.deepEqual(acts, ['spawn'])
  acts.length = 0
  const fs = held()
  const ended = await restartAgent(agent({ supervisor: 'launcher-live' }) as any, deps(fs) as any)
  assert.equal(ended.ok, false)
  assert.match(ended.message, /^Not restarted: after a slow start, Claude Code leaves HOAI out for about 14 more minutes/)
  assert.equal(fs.exists(`${HOME}/.bgos-agent/912/restart-requested.json`), false)
  assert.deepEqual(acts, [])
})

test('the failure is looked for where THIS agent keeps its Claude settings, not where the Helper does', async () => {
  const own = `${HOME}/other-claude`
  const fs = memoryFs({ [CACHE]: JSON.stringify(failure(T0)), [`${own}/mcp-needs-auth-cache.json`]: JSON.stringify(failure(T0)) })
  const agent = { assistantId: '912', home: HOME, stateDir: `${HOME}/.bgos-agent/912`, supervisor: 'launcher-live', recipe: { cwd: '/x', claudeConfigDir: own } }
  await restartAgent(agent as any, { platform: 'darwin', fs, now: () => T0 + MIN, env: {}, uid: 501 } as any)
  assert.equal(fs.readFile(`${own}/mcp-needs-auth-cache.json`), '{}')
  assert.deepEqual(JSON.parse(fs.readFile(CACHE)!), failure(T0))
})

test('where the failed connect of an agent is remembered: in the Claude folder its launch record names, and in the Helper\'s too when that record may be an old one', () => {
  const [state, own, helper] = [`${HOME}/.bgos-agent/912`, `${HOME}/other-claude`, `${HOME}/helper-claude`]
  const recipe = buildLaunchRecipe({ assistantId: '912', cwd: `${HOME}/agents/912`, argv: [], installMethod: 'marketplace', pluginRoot: ROOT, node: null, startedAt: 'x', pid: null, claudeConfigDir: own })
  const cacheOf = (dir: string) => `${dir}/mcp-needs-auth-cache.json`
  const look = (row: Record<string, unknown>, notes: Record<string, number>, blocked: string | null = null) => {
    const files = memoryFs({ [`${state}/launch.json`]: JSON.stringify(recipe), ...Object.fromEntries(Object.entries(notes).map(([dir, at]) => [cacheOf(dir), JSON.stringify(failure(at))])) })
    const fs = { ...files, rename: (from: string, to: string) => { if (blocked && to === cacheOf(blocked)) throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); files.rename(from, to) } }
    const [agent, ask] = [{ assistantId: '912', home: HOME, stateDir: state, recipe: null, ...row }, { fs, now: T0 + 3 * MIN, env: { CLAUDE_CONFIG_DIR: helper } }]
    const at = restarts.agentConnectFailure(agent, ask as never)?.atMs ?? null
    return [at === null ? null : (at - T0) / MIN, restarts.pluginSkipped(agent, ask as never) !== null]
  }
  const both = { [own]: T0, [helper]: T0 + 2 * MIN }
  assert.deepEqual(look({ recipe }, both, helper), [0, false], 'the inventory keeps its record')
  assert.deepEqual(look({ launcherLive: true }, both, helper), [0, false], 'the hoai that wrote the record lives')
  assert.deepEqual(look({}, both, helper), [2, true], 'neither: the newest of both, and one that stays holds the restart')
  assert.deepEqual(look({ launcherLive: true, declaredLauncher: true }, both, helper), [2, true], 'a launcher the agent\'s daemon speaks for writes no launch record')
  assert.deepEqual(look({}, both, own), [2, true])
  assert.deepEqual(look({}, { [own]: T0 + 2 * MIN, [helper]: T0 }), [2, false], 'both can be taken away')
  assert.deepEqual(look({}, { [own]: T0 }), [0, false])
  assert.deepEqual(look({}, { [helper]: T0 }), [0, false])
  assert.deepEqual(look({}, {}), [null, false])
})

// -- the real launcher and the real Helper, on one clock --------------------------------------------

test('launcher and Helper together: the agent comes back whenever the plugin does, never two claudes at once, none ended while its plugin may still connect', async () => {
  const healed = T0 + 3 * HOUR
  const pc = computer({ authority: 'launcher', real: true, plugin: (at) => (at >= healed ? SEC : NEVER) })
  const stop = pc.launch()
  await pc.sweeps(3 * HOUR + 70 * MIN)
  assert.equal(pc.hears(), true)
  for (const l of pc.launches) if (l.endedAt !== null) assert.ok(l.endedAt - l.startedAt >= CONNECT_LIMIT + 5 * SEC, `a claude was ended after ${(l.endedAt - l.startedAt) / SEC} s`)
  for (const { startedAt } of pc.launches) {
    const inHour = pc.launches.filter((l) => l.startedAt >= startedAt && l.startedAt - startedAt < HOUR).length
    assert.ok(inHour <= 6, `${inHour} starts within an hour`)
  }
  const count = pc.launches.length
  assert.ok(count >= 5, `${count} starts`)
  await pc.sweeps(4 * HOUR)
  assert.equal(pc.launches.length, count, 'it hears: neither of them touches it again')
  await stop()
})

test('launcher and Helper together: the owner presses Restart while both are waiting for their next try: one start, and it hears', async () => {
  const pc = computer({ authority: 'launcher', real: true, plugin: (at) => (at >= T0 + 12 * MIN ? SEC : NEVER) })
  const stop = pc.launch()
  await pc.sweeps(12 * MIN)
  const before = pc.launches.length
  assert.equal(pc.hears(), false)
  const end = await pc.ownerRestart()
  assert.equal(end.state, 'done', JSON.stringify(end))
  await pc.sweeps(2 * HOUR)
  assert.equal(pc.launches.length, before + 1)
  assert.equal(pc.hears(), true)
  await stop()
})

test('launcher and Helper together, the order of the real PC: an update restart that failed, a boot, a first start too slow even for 2 minutes: it hears within 5 minutes of the boot', async () => {
  // A claude takes up to a minute to reach its plugin after a boot (50 s here, so it dials at 18:56:54 as
  // the real one did), and seconds when it starts again warm.
  const reach = (from: number) => (from < at('18:58:00') ? 50 * SEC : 5 * SEC)
  const pc = computer({ authority: 'launcher', real: true, now: at('18:55:24'), reach, plugin: (from) => (from < at('18:58:00') ? NEVER : SEC) })
  pc.boot(at('18:54:44'))
  pc.setRecord(failedUpdateRestart)
  pc.clock.now = at('18:56:04')
  const stop = pc.launch()
  await pc.sweeps(at('18:59:44') - pc.clock.now)
  assert.equal(pc.hears(), true)
  assert.equal(pc.launches.length, 2)
  await pc.sweeps(2 * HOUR)
  assert.equal(pc.launches.length, 2)
  await stop()
})

test('launcher and Helper together on a service, whose restart replaces the launcher: a plugin that never answers gets no more starts than the launcher alone makes', async () => {
  const pc = computer({ authority: 'service', real: true, plugin: () => NEVER })
  const stop = pc.launch()
  await pc.sweeps(3 * HOUR)
  const starts = pc.launches.map((l) => Math.round((l.startedAt - T0) / MIN))
  for (const from of starts) {
    const inHour = starts.filter((s) => s >= from && s - from < 60).length
    assert.ok(inHour <= 4, `${inHour} starts within the hour from minute ${from}: ${starts.join(', ')}`)
  }
  assert.ok(starts.length <= 6, `${starts.length} starts in 3 hours: ${starts.join(', ')}`)
  assert.deepEqual(starts, [0, 3, 16, 39, 82, 145], 'the launcher\'s own tries, each at its time')
  assert.equal(pc.restarts.length, 0, 'the Helper left every one to the launcher')
  assert.equal(pc.record().attempts ?? 0, 0, 'and spent none of its own')
  await stop()
})

for (const [authority, route] of [['service', 'on a service, whose restart replaces the launcher'], ['launcher', 'beside a service, by a marker the launcher answers']] as const) test(`launcher and Helper together ${route}, plugin files missing, somebody typing every minute: the launcher's three and no more, from either`, async () => {
  const pc = computer({ authority, real: true, plugin: () => NEVER })
  const gone = `${ROOT}/bin/bgos-launch.mjs`
  const text = pc.fs.readFile(gone)!
  pc.fs.rm(gone)
  const transcript = transcriptPathFor({ configDir: CONFIG, cwd: `${HOME}/agents/912`, sessionId: pinOf('912') })
  const stop = pc.launch()
  let lastWord = 0
  for (let minute = 0; minute < 5 * 60; minute++) {
    lastWord = pc.clock.now
    pc.fs.writeFile(transcript, '{}\n')
    pc.fs.touch(transcript, lastWord)
    await pc.sweeps(MIN)
  }
  const starts = () => pc.launches.map((l) => Math.round((l.startedAt - T0) / MIN))
  assert.deepEqual(starts(), [0, 3, 16, 39], 'no restart brings a file back')
  assert.equal(pc.restarts.length, 0, 'the Helper leaves it to the launcher, which stopped by itself')
  assert.equal(pc.record().attempts ?? 0, 0)
  assert.match(String(pc.record().reason), /missing bin\/bgos-launch\.mjs; no live channel \(plugin_files_missing\)/, 'and says so')
  pc.fs.writeFile(gone, text)
  await pc.sweeps(HOUR)
  assert.equal(pc.launches.length, 5, 'the file is back: the launcher starts it again')
  assert.ok(pc.launches[4]!.startedAt - lastWord >= 30 * MIN, 'once nobody types')
  assert.equal(pc.restarts.length, 0)
  await stop()
})

for (const [authority, route] of [['service', 'on a service'], ['launcher', 'beside a service, by marker']] as const) test(`launcher and Helper together ${route}, plugin files missing, then a newer version installed into its own folder: the agent comes back by itself`, async () => {
  const back = T0 + 2 * HOUR
  const pc = computer({ authority, real: true, plugin: (at) => (at < back ? NEVER : SEC) })
  pc.fs.rm(`${ROOT}/bin/bgos-launch.mjs`)
  const stop = pc.launch()
  await pc.sweeps(2 * HOUR)
  assert.equal(pc.launches.length, 4)
  // What the alert asks for: the plugin installed again. A newer one lands beside the old folder, which stays broken.
  const newer = ROOT.replace(/[^/]+$/, '0.92.99')
  pc.fs.writeFile(`${newer}/bin/bgos-agent`, pc.fs.readFile(`${ROOT}/bin/bgos-agent`)!)
  for (const rel of [...CHANNEL_CORE_FILES, 'bin/hoai-core.mjs']) pc.fs.writeFile(`${newer}/${rel}`, rel.endsWith('.json') ? '{"name":"hoai"}' : '// x\n')
  pc.fs.writeFile(`${CONFIG}/plugins/installed_plugins.json`, JSON.stringify({ version: 2, plugins: { 'hoai@hoai': [{ scope: 'user', version: '0.92.99', installPath: newer, lastUpdated: new Date(pc.clock.now).toISOString() }] } }))
  await pc.sweeps(15 * MIN)
  assert.equal(pc.hears(), true, `still deaf: ${pc.record().reason}`)
  assert.equal(pc.launches.length, 5, 'one start')
  await stop()
})

for (const alone of [true, 'step'] as const) test(`launcher and Helper together, a check up the Helper starts alone (${alone}): it leaves the agent to its live launcher too; the owner's own Fix does not`, async () => {
  const pc = computer({ authority: 'service', real: true, plugin: () => NEVER })
  const gone = `${ROOT}/bin/bgos-launch.mjs`
  const text = pc.fs.readFile(gone)!
  const stop = pc.launch()
  // The launcher has a next try of its own planned.
  await pc.sweeps(HOUR)
  const planned = await pc.aloneFix(alone)
  assert.equal(pc.restarts.length, 0, JSON.stringify(planned))
  assert.deepEqual(planned.actions.map((a: any) => [a.cause, a.outcome]), [['daemon_down', 'not_fixed']])
  assert.match(planned.actions[0].detail, /launcher_retry_due: hoai on this computer already starts it again by itself/)
  // It stopped by itself, because a file is missing.
  pc.fs.rm(gone)
  await pc.sweeps(2 * HOUR)
  assert.match(pc.fs.readFile(`${HOME}/.bgos-agent/912/launch-status`)!, /held=plugin-files-missing/)
  const stopped = await pc.aloneFix(alone)
  assert.equal(pc.restarts.length, 0, JSON.stringify(stopped))
  assert.match(stopped.actions[0].detail, /plugin_files_missing: HOAI files are missing on this computer, and a restart cannot bring them back/)
  assert.equal(pc.record().attempts ?? 0, 0, 'no try spent')
  pc.fs.writeFile(gone, text)
  await pc.fix()
  assert.equal(pc.restarts.length, 1, 'somebody pressed: nothing here holds that')
  await stop()
})

test('a check up the Helper starts alone waits for what the live launcher says of the claude it runs now, not of an earlier one', async () => {
  for (const [writtenAt, restarts] of [[T0 + 4 * MIN, 0], [T0 - MIN, 1]] as const) {
    const pc = computer({ authority: 'launcher', plugin: () => SEC })
    const path = `${HOME}/.bgos-agent/912/launch-status`
    pc.fs.writeFile(path, `${launchStatusLine({ outcome: 'no-channel-heartbeat', fields: { waited: '243s', next: new Date(T0 + 50 * MIN).toISOString() }, at: new Date(writtenAt) })}\n`)
    pc.fs.touch(path, writtenAt)
    pc.start('912', T0, false)
    pc.advance(20 * MIN)
    const end = await pc.aloneFix(true)
    assert.equal(pc.restarts.length, restarts, JSON.stringify(end))
  }
})

test('a check up the Helper starts alone still restarts a deaf agent that no live launcher looks after', async () => {
  const pc = computer({ plugin: () => SEC })
  pc.start('912', T0, false)
  pc.advance(20 * MIN)
  const end = await pc.aloneFix(true)
  assert.equal(pc.restarts.length, 1, JSON.stringify(end))
  assert.equal(pc.hears(), true)
})

test('launcher and Helper together, the owner\'s own MCP_TIMEOUT of 10 minutes: a plugin that answers after 8 is left to connect', async () => {
  const pc = computer({ authority: 'service', real: true, plugin: () => 8 * MIN, limit: 10 * MIN })
  const stop = pc.launch()
  await pc.sweeps(HOUR)
  assert.equal(pc.restarts.length, 0, 'the Helper used to end it at minute 7')
  assert.equal(pc.launches.length, 1)
  assert.equal(pc.hears(), true)
  await stop()
})

test('a launcher that named its next try but no longer runs is not waited for', async () => {
  const pc = computer({ plugin: () => NEVER })
  pc.start('912', T0)
  pc.fs.writeFile(`${HOME}/.bgos-agent/912/launch-status`, `${launchStatusLine({ outcome: 'no-channel-heartbeat', fields: { waited: '243s', next: new Date(T0 + 50 * MIN).toISOString() }, at: new Date(T0) })}\n`)
  await pc.sweeps(15 * MIN)
  assert.equal(pc.restarts.length, 1)
})

test('launcher and Helper together: two boots in ten minutes with a plugin that never answers: at most two starts for each', async () => {
  const pc = computer({ authority: 'launcher', real: true, plugin: () => NEVER })
  for (let n = 1; n <= 2; n++) {
    pc.boot()
    const stop = pc.launch()
    await pc.sweeps(10 * MIN)
    await stop()
    assert.ok(pc.launches.length <= 2 * n, `${pc.launches.length} starts after ${n} boots`)
  }
})
