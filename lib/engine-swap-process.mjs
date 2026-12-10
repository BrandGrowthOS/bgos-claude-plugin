import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { agentTaskRegistration, agentTaskStatus, runAgentTask } from './agent-task-win32.mjs'
import { AGENT_STATE_FILE_NAME, decideSafeMoment, isAgentStateFresh, parseAgentState } from './keepalive-plan.mjs'
import { observeAgentForCheckup, observeInstall } from './watcher-checkup.mjs'
import { descendantsOf, listProcesses } from './process-tree.mjs'
import { jsonFile } from './engine-swap-files.mjs'

// Service names and the pause command match codex-channel-bgos setup/background-service.
export function engineServices(ctx, row, agent) {
  const { home, platform, exec, fs, pidAlive, now } = ctx
  const { codexHome, codexPairingId } = agent
  const codexLabel = 'ai.hoai.codex.' + createHash('sha256').update(codexHome).digest('hex').slice(0, 16)
  const heartbeat = () => jsonFile(join(codexHome, 'bgos_heartbeat.json'))
  const claudeState = () => parseAgentState(fs.readFile(join(row.pluginStateDir, AGENT_STATE_FILE_NAME)), row.assistantId)
  const fresh = state => isAgentStateFresh(state, { now: now(), pidAlive })
  const cli = join(codexHome, 'runtime', 'node_modules', 'codex-channel-bgos', 'dist', 'cli.js')
  const processLive = pid => Number.isSafeInteger(pid) && pid > 0 && pidAlive(pid)
  async function command(file, args) {
    const r = await exec(file, args, { cwd: home, env: ctx.env, timeoutMs: 20000 })
    if (r.code !== 0 || r.timedOut) throw Error('The agent service command failed.')
  }
  async function running(engine) {
    if (engine === 'codex') return processLive(heartbeat()?.pid) || processLive(jsonFile(join(codexHome, 'service.json'))?.pid)
    const state = claudeState()
    return processLive(state?.pid) || processLive(state?.claudePid)
  }
  function ready(engine) {
    if (engine === 'codex') {
      const h = heartbeat()
      return h?.wsConnected === true && h.pairingId === codexPairingId && processLive(h.pid) &&
        Math.abs(now() - Date.parse(h.ts)) < 90000
    }
    const state = claudeState()
    return state?.sessionId === row.sessionId && fresh(state)
  }
  async function waitFor(check) {
    for (let i = 0; i < 25; i++) {
      if (await check()) return
      await ctx.sleep(600)
    }
    throw Error('The agent service did not confirm the process change.')
  }
  async function claudeService(action) {
    if (platform === 'win32') {
      const reg = agentTaskRegistration({ assistantId: row.assistantId, home })
      const deps = { exec, fs, timeoutMs: 10000 }
      if (action === 'start') {
        if (!(await runAgentTask(reg, deps)).ok) throw Error('The Claude task could not start.')
      } else {
        const task = await agentTaskStatus(reg, deps)
        if (!task.active) throw Error('The Claude task was not found.')
        await command('schtasks.exe', ['/End', '/TN', task.label])
      }
    } else {
      if (row.supervisor !== 'service' || row.supervisorGeneration !== 2) throw Error('Claude needs its pinned agent service.')
      const { pluginRoot } = await observeInstall({ ...ctx, row })
      if (!pluginRoot || !fs.exists(join(pluginRoot, 'bin', 'bgos-agent'))) throw Error('The Claude agent service is unavailable.')
      await command('bash', [join(pluginRoot, 'bin', 'bgos-agent'), action, '--assistant', row.assistantId])
    }
  }
  async function stop(engine) {
    const state = engine === 'codex' ? heartbeat() : claudeState()
    const pids = [state?.pid, state?.claudePid].filter(processLive)
    if (engine === 'codex') await command(ctx.nodePath, [cli, 'pause-service', '--home', codexHome])
    else await claudeService('stop')
    await waitFor(async () => pids.every(pid => !pidAlive(pid)) && !await running(engine))
  }
  return {
    running, stop,
    async idle(engine) {
      if (!ready(engine)) return false
      if (engine === 'codex') {
        const beat = heartbeat()
        if (beat?.busy !== false) return false
        // Published connectors count queued turns in busy, but a native
        // background terminal can outlive its turn. Only the idle app-server
        // and its bundled browser shim may remain below this agent's PID.
        const table = await listProcesses({ platform, exec, env: ctx.env })
        if (!table.ok || !table.processes.some(p => p.pid === beat.pid)) return false
        const shims = [join(codexHome, 'runtime', 'node_modules', 'codex-channel-bgos', 'vendor', 'hoai-browser-mcp.mjs'),
          join(home, '.hoai', 'bin', 'hoai-browser-mcp.mjs')]
        const idleChildren = descendantsOf(table.processes, beat.pid).every(p =>
          /(?:^|[\\/])codex(?:\.exe)?["']?\s+app-server(?:\s|$)/i.test(p.command) ||
          shims.some(shim => p.command.endsWith(' ' + shim) || p.command.endsWith('"' + shim + '"')))
        return idleChildren && ready(engine) && heartbeat()?.busy === false
      }
      const install = await observeInstall({ ...ctx, row })
      const { observation: o, listed } = await observeAgentForCheckup({ ...ctx, row, install, now: now() })
      return listed && o.stateFresh && o.claudeAlive === true && !o.agentState?.turnInFlight && !o.agentState?.threadWork &&
        decideSafeMoment({ running: true, stateFresh: true, state: o.agentState, descendants: o.descendants,
          activityMs: o.agentState?.turnSignal === 'hooks' ? [] : o.activityMs, now: now() }).safe
    },
    async start(engine) {
      if (engine === 'codex' && !fs.exists(cli)) throw Error('The prepared Codex runtime is missing.')
      if (engine !== 'codex') await claudeService('start')
      else if (platform === 'darwin') await command('launchctl', ['bootstrap', 'gui/' + ctx.uid, join(home, 'Library', 'LaunchAgents', codexLabel + '.plist')])
      else if (platform === 'linux') await command('systemctl', ['--user', 'start', codexLabel + '.service'])
      else if (platform === 'win32') await command('wscript.exe', [join(codexHome, 'start-agent.vbs')])
      else throw Error('The Codex service is unavailable on this platform.')
      try { await waitFor(() => ready(engine)) } catch (error) {
        // The manager accepted the launch. Unload it even if the daemon died
        // before writing its first PID, or its supervisor could relaunch it.
        await stop(engine)
        throw error
      }
    },
    ready,
  }
}
