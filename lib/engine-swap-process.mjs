import { createHash } from 'node:crypto'
import { closeSync, fstatSync, openSync, linkSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { pathToFileURL } from 'node:url'
import { fileRecordsAgentHome, posixAgentServiceSpec, readBackAgentService } from './agent-service.mjs'
import { agentTaskRegistration, agentTaskStatus, runAgentTask } from './agent-task-win32.mjs'
import { AGENT_STATE_FILE_NAME, decideSafeMoment, isAgentStateFresh, parseAgentState } from './keepalive-plan.mjs'
import { observeAgentForCheckup, observeInstall } from './watcher-checkup.mjs'
import { readProbe } from './watcher-service.mjs'
import { descendantsOf, listProcesses } from './process-tree.mjs'
import { claudeStopPending, withClaudePause } from './engine-swap-pause.mjs'
import { fileIdentity, jsonFile, uuid, validGeneration } from './engine-swap-files.mjs'

// Undo only the hard link this Helper installed. A replacement at the public
// name belongs to its writer. Keep the staged link alive during the check.
function unlinkPublished(source, destination) {
  const original = typeof source === 'number' ? fstatSync(source, { bigint: true }) : lstatSync(source, { bigint: true })
  const named = lstatSync(destination, { bigint: true, throwIfNoEntry: false })
  if (named && isDeepStrictEqual(fileIdentity(original), fileIdentity(named))) unlinkSync(destination)
}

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
  const claudeSpec = () => posixAgentServiceSpec({ platform, home, assistantId: row.assistantId })
  const launchAgents = join(home, 'Library', 'LaunchAgents')
  const parked = join(home, 'Library', '.hoai-paused-agents')
  const labelFor = engine => engine === 'codex' ? codexLabel : claudeSpec().label
  function retireStartup(engine) {
    if (platform !== 'darwin') return
    const labels = [labelFor(engine)]
    if (engine === 'claude-code') labels.push(claudeSpec().legacy.label)
    for (const label of labels) {
      const file = join(launchAgents, label + '.plist')
      if (!fs.exists(file)) continue
      if (engine === 'claude-code' && !fileRecordsAgentHome(fs.readFile(file), platform, home)) continue
      ctx.verifyLease?.()
      mkdirSync(parked, { recursive: true, mode: 0o700 })
      renameSync(file, join(parked, label + '.plist'))
    }
  }
  let restoredClaude = false
  async function withRestoredStartup(engine, work) {
    if (platform !== 'darwin') return work()
    const name = labelFor(engine) + '.plist', source = join(parked, name), dest = join(launchAgents, name)
    if (!fs.exists(source) || fs.exists(dest)) return work()
    await ctx.verifyEngineStart?.(engine)
    ctx.verifyLease?.()
    // Hold the inode even after dropping the parked name. A new owner may
    // replace the public path while the service manager accepts the command.
    const fd = openSync(source, 'r')
    try {
      linkSync(source, dest)
      try {
        ctx.verifyLease?.()
        unlinkPublished(fd, source)
        if (engine === 'claude-code') restoredClaude = true
        const result = await work()
        ctx.verifyLease?.()
        return result
      } catch (error) {
        unlinkPublished(fd, dest)
        throw error
      }
    } finally { closeSync(fd) }
  }
  async function loadedUnselected(engine) {
    if (platform !== 'darwin') return false
    const label = labelFor(engine)
    const result = await exec('launchctl', ['print', 'gui/' + ctx.uid + '/' + label], { cwd: home, env: ctx.env, timeoutMs: 5000 })
    return !result.timedOut && readProbe('launchd', result)?.[0]?.path === join(launchAgents, label + '.plist')
  }
  async function stopUnselected(engine) {
    if (platform === 'darwin') {
      const target = 'gui/' + ctx.uid + '/' + labelFor(engine)
      const probe = await exec('launchctl', ['print', target], { cwd: home, env: ctx.env, timeoutMs: 5000 })
      const jobs = readProbe('launchd', probe)
      if (probe.timedOut || !jobs || (jobs.length && jobs[0].path !== join(launchAgents, labelFor(engine) + '.plist')))
        throw Error('The unselected service identity could not be verified.')
      if (jobs.length) {
        await ctx.verifyEngineStop?.(engine)
        await command('launchctl', ['bootout', target])
      }
    } else if (platform === 'linux') {
      await ctx.verifyEngineStop?.(engine)
      await command('systemctl', ['--user', 'stop', engine === 'codex' ? codexLabel + '.service' : claudeSpec().label])
    } else if (platform === 'win32' && engine === 'codex') {
      const { stopService } = await import(pathToFileURL(join(dirname(cli), 'setup', 'background-service.js')).href)
      ctx.verifyLease?.()
      await ctx.verifyEngineStop?.(engine)
      await stopService(codexHome)
    } else await claudeService('stop', () => ctx.verifyEngineStop?.(engine))
    await waitFor(async () => !await running(engine))
    retireStartup(engine)
  }
  async function command(file, args, starts = null) {
    ctx.verifyLease?.()
    const pending = exec(file, args, { cwd: home, env: ctx.env, timeoutMs: 20000 })
    let r
    try { r = await pending } finally {
      if (starts && pending.dispatched !== false) await ctx.afterEngineDispatch?.(starts)
    }
    if (r.code !== 0 || r.timedOut) throw Object.assign(Error('The agent service command failed.'), { launchUncertain: !!r.timedOut })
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
  async function claudeService(action, verify = () => {}) {
    if (platform === 'win32') {
      const reg = agentTaskRegistration({ assistantId: row.assistantId, home })
      const deps = { exec: async (...args) => {
        await verify()
        const result = await exec(...args)
        if (args[1][0] === '/Run') await ctx.afterEngineDispatch?.('claude-code')
        return result
      }, fs, timeoutMs: 10000 }
      if (action === 'start') {
        if (!(await runAgentTask(reg, deps)).ok) throw Error('The Claude task could not start.')
      } else {
        const task = await agentTaskStatus(reg, deps)
        if (!task.active) throw Error('The Claude task was not found.')
        await verify()
        await command('schtasks.exe', ['/End', '/TN', task.label])
      }
    } else {
      if (!(platform === 'darwin' && restoredClaude && fs.readFile(join(row.stateDir, 'supervisor-generation'))?.trim() === '2') &&
          (row.supervisor !== 'service' || row.supervisorGeneration !== 2)) throw Error('Claude needs its pinned agent service.')
      if (action === 'start' && platform === 'darwin') {
        // The general start wrapper reloads an existing job with bootout.
        // Bootstrap alone refuses an already loaded job without disturbing it.
        const spec = posixAgentServiceSpec({ platform, home, assistantId: row.assistantId })
        const plist = join(home, 'Library', 'LaunchAgents', spec.label + '.plist')
        if ((!restoredClaude && (row.service?.handle !== spec.label || row.serviceFile !== plist)) ||
            !fileRecordsAgentHome(fs.readFile(plist), platform, home)) throw Error('The Claude service identity changed.')
        await verify()
        await command('launchctl', ['bootstrap', 'gui/' + ctx.uid, plist], 'claude-code')
        return
      }
      const { pluginRoot } = await observeInstall({ ...ctx, row })
      if (!pluginRoot || !fs.exists(join(pluginRoot, 'bin', 'bgos-agent'))) throw Error('The Claude agent service is unavailable.')
      await verify()
      await command('bash', [join(pluginRoot, 'bin', 'bgos-agent'), action, '--assistant', row.assistantId], action === 'start' ? 'claude-code' : null)
    }
  }
  async function stopped(engine) {
    if (await running(engine)) return false
    const parkedClaude = engine === 'claude-code' && platform === 'darwin' &&
      fileRecordsAgentHome(fs.readFile(join(parked, claudeSpec().label + '.plist')), platform, home)
    const handle = engine === 'codex' ? codexLabel + (platform === 'linux' ? '.service' : '')
      : row.service?.handle ?? (restoredClaude || parkedClaude ? claudeSpec().label : null)
    if (!handle) return false
    const options = { cwd: home, env: ctx.env, timeoutMs: 5000 }
    if (platform === 'darwin') {
      const result = await exec('launchctl', ['print', 'gui/' + ctx.uid + '/' + handle], options)
      return !result.timedOut && readProbe('launchd', result)?.length === 0
    }
    if (platform === 'linux') {
      const result = await exec('systemctl', ['--user', 'show', '--property=ActiveState', '--value', handle], options)
      return !result.timedOut && result.code === 0 && ['inactive', 'failed'].includes(result.stdout.trim())
    }
    if (platform === 'win32') {
      if (engine === 'claude-code') {
        const reg = agentTaskRegistration({ assistantId: row.assistantId, home })
        const task = await agentTaskStatus(reg, { exec, fs, timeoutMs: 5000 })
        return task.active && /\b(?:Ready|Disabled)\s*$/.test(task.line)
      }
      // A detached script can be starting the Codex supervisor before its
      // first PID appears. Only the connector can attest its launch lock.
      const result = await exec(ctx.nodePath, [cli, 'swap-service-status', '--home', codexHome], options)
      if (result.code !== 0 || result.timedOut) return false
      try {
        const answer = JSON.parse(result.stdout)
        return answer.home === codexHome && answer.stopped === true && answer.swapPauseProtocol === 1
      } catch { return false }
    }
    return false
  }
  function generation(engine, dispatchId = null) {
    const state = engine === 'codex' ? heartbeat() : jsonFile(join(row.pluginStateDir, AGENT_STATE_FILE_NAME))
    const value = { pid: state?.pid, bootId: state?.engineSwapBootId }
    const dispatch = state?.engineSwapDispatchId ?? state?.engineSwapLaunchId
    if (dispatchId && state?.engineSwapDispatchId) {
      const boot = jsonFile(join(engine === 'codex' ? codexHome : row.stateDir, 'engine-swap-launch.json'))
      if (state.engineSwapLaunchId !== value.bootId || boot?.launchId !== value.bootId || boot.dispatchId !== dispatchId ||
          boot.engine !== engine || boot.assistantId !== agent.assistantId || !isDeepStrictEqual(boot.generation, value)) return null
    }
    return (!dispatchId || dispatch === dispatchId) && validGeneration(value) && processLive(value.pid) ? value : null
  }
  function stamp(engine) {
    const instance = generation(engine)
    if (!instance) return null
    if (engine === 'codex') {
      const beat = heartbeat()
      return beat?.engineSwapBootId === instance.bootId && uuid(beat.engineSwapTurnEpoch)
        ? { ...instance, epoch: beat.engineSwapTurnEpoch } : null
    }
    const turn = jsonFile(join(row.stateDir, 'engine-swap-turn.json'))
    return turn?.sessionId === row.sessionId && turn.pid === instance.pid && uuid(turn.epoch)
      ? { ...instance, epoch: turn.epoch } : null
  }
  async function pause(engine, swapId, expected = stamp(engine)) {
    const before = generation(engine)
    if (!uuid(swapId) || !before || !expected || before.pid !== expected.pid || before.bootId !== expected.bootId || !await idle(engine)) throw Error('The agent could not confirm idle.')
    const sameProcess = () => {
      const current = generation(engine)
      return current?.bootId === before.bootId && current?.pid === before.pid
    }
    if (engine === 'codex') {
      // This distinct command acquires the target connector's admission lease
      // and stops only the named live generation. Older CLIs cannot service it.
      await ctx.verifyEngineStop?.(engine)
      if (!sameProcess() || heartbeat()?.swapPauseProtocol !== 1) throw Error('The prepared connector cannot pause safely.')
      await command(ctx.nodePath, [cli, 'pause-service-if-idle', '--home', codexHome, '--swap-id', swapId,
        '--boot-id', before.bootId, '--pid', String(before.pid), '--turn-epoch', expected.epoch])
      await waitFor(async () => !processLive(before.pid) && !await running(engine))
    } else {
      await withClaudePause({ dir: row.stateDir, sessionId: row.sessionId, generation: before, swapId, epoch: expected.epoch, waitFor,
        idle: async () => await idle(engine) && sameProcess(),
        stop: async dispatch => {
          const claudePid = claudeState()?.claudePid
          await claudeService('stop', async () => {
            await ctx.verifyEngineStop?.(engine)
            if (!sameProcess() || !processLive(claudePid)) throw Error('The paused process changed.')
            dispatch(claudePid)
          })
          await waitFor(async () => !processLive(claudePid) && !processLive(before.pid) && !await running(engine))
        } })
    }
  }
  async function idle(engine) {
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
  }
  return {
    running, stopped, generation, stamp, pause, idle, ready, stopUnselected, loadedUnselected, retireStartup, withRestoredStartup,
    async missingClaudeRegistration() {
      if (restoredClaude || row.keepalive || row.keepaliveDeclared || row.launcherLive) return false
      if (platform === 'win32') {
        const task = await agentTaskStatus(agentTaskRegistration({ assistantId: row.assistantId, home }), { exec, fs, timeoutMs: 5000 })
        return task.state === 'absent' && task.legacy.state === 'absent'
      }
      // A leftover canonical file alone cannot prove registration. Leave a
      // discovered custom supervisor to its existing start path.
      if (row.service && row.service.via !== 'canonical-file') return false
      const identity = { platform, home, assistantId: row.assistantId, uid: ctx.uid }
      const spec = posixAgentServiceSpec(identity)
      if (!spec) return false
      const probe = async (file, args) => {
        const result = await exec(file, args, { cwd: home, env: ctx.env, timeoutMs: 5000 })
        if (result.timedOut) throw Error('The service registration check timed out.')
        if (platform === 'linux' && result.code === 4 && /^LoadState=not-found$/m.test(result.stdout)) return { ...result, code: 0 }
        return result
      }
      for (const handle of [spec.label, spec.legacy.label]) {
        const registration = await readBackAgentService({ ...identity, handle }, { fs, exec: probe })
        if (registration.state !== 'absent') return false
      }
      return true
    },
    async missingCodexRegistration() {
      const options = { cwd: home, env: ctx.env, timeoutMs: 5000 }
      if (platform === 'darwin') {
        const plist = join(home, 'Library', 'LaunchAgents', codexLabel + '.plist')
        return !fs.exists(plist) && await stopped('codex')
      }
      if (platform === 'linux') {
        const result = await exec('systemctl', ['--user', 'show', '--property=LoadState', '--value', codexLabel + '.service'], options)
        return !result.timedOut && [0, 4].includes(result.code) && result.stdout.trim() === 'not-found'
      }
      if (platform !== 'win32' || !await stopped('codex')) return false
      const result = await exec('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'], options)
      if (result.code !== 0 || result.timedOut) return false
      const registered = result.stdout.split(/\r?\n/).some(line => line.trim().split(/\s+/)[0]?.toLowerCase() === codexLabel)
      return !registered || !fs.exists(join(codexHome, 'start-agent.vbs'))
    },
    async installCodexRegistration(verify, verifySelection) {
      if (!fs.exists(cli)) throw Error('The prepared Codex runtime is missing.')
      const installer = join(dirname(cli), 'setup', 'background-service.js')
      const { installBackgroundService } = await import(pathToFileURL(installer).href)
      // The ordinary connector installer writes its own platform definition.
      // Its synchronous command hook collects the registration and start for
      // bounded dispatch under this lease. The missing job needs no unload.
      await verify()
      // A RunAtLoad plist already authorizes a launch at login. Let the
      // installer render it in a private directory on the destination filesystem.
      const launchAgents = join(home, 'Library', 'LaunchAgents')
      let stage, published, staged
      if (platform === 'darwin') {
        mkdirSync(launchAgents, { recursive: true })
        stage = mkdtempSync(join(launchAgents, '.registration-'))
      }
      try {
        const commands = []
        await installBackgroundService(codexHome, { cli, platform, userHome: stage ?? home, uid: ctx.uid, env: ctx.env,
          pause: verify, quietRun: () => {}, run: (file, args) => commands.push([file, args]) })
        for (const [file, args] of commands) {
          // enable --now already starts a newly installed systemd unit.
          if (file === 'systemctl' && args.includes('restart')) continue
          await verifySelection()
          if (stage && file === 'launchctl' && args[0] === 'bootstrap') {
            const relative = join('Library', 'LaunchAgents', codexLabel + '.plist')
            if (args[2] === join(stage, relative)) {
              const plist = join(home, relative)
              linkSync(args[2], plist)
              staged = args[2]
              published = plist
              args[2] = plist
            }
          }
          const starts = file === 'wscript.exe' || args.includes('--now') || (file === 'launchctl' && args[0] === 'bootstrap')
          await command(file, args, starts ? 'codex' : null)
          ctx.verifyLease?.()
        }
        await waitFor(() => ready('codex'))
        ctx.verifyLease?.()
      } catch (error) {
        if (published) unlinkPublished(staged, published)
        throw error
      } finally {
        if (stage) rmSync(stage, { recursive: true, force: true })
      }
    },
    // launchd may retain a loaded, idle job after its process exits. Bootstrap
    // only works for an unloaded job. A plain kickstart leaves a racing boot alive.
    async wakeIdleJob(engine, beforeDispatch = undefined) {
      if (platform !== 'darwin') return false
      const label = engine === 'codex' ? codexLabel : posixAgentServiceSpec({ platform, home, assistantId: row.assistantId }).label
      const plist = join(home, 'Library', 'LaunchAgents', label + '.plist')
      if (engine === 'claude-code' && (row.serviceFile !== plist || row.service?.handle !== label ||
          !fileRecordsAgentHome(fs.readFile(plist), platform, home))) return false
      const target = 'gui/' + ctx.uid + '/' + label
      const result = await exec('launchctl', ['print', target], { cwd: home, env: ctx.env, timeoutMs: 5000 })
      if (result.timedOut || readProbe('launchd', result)?.[0]?.path !== plist ||
          !/^\s*state = (?:not running|exited)\s*$/m.test(result.stdout) || await running(engine)) return false
      await ctx.verifyEngineStart?.(engine)
      beforeDispatch?.()
      await command('launchctl', ['kickstart', target], engine)
      await waitFor(() => ready(engine))
      return true
    },
    stopping: engine => engine === 'claude-code' && claudeStopPending(row.stateDir, pidAlive),
    async start(engine, swapId, launchId = null) {
      if (engine === 'codex' && !fs.exists(cli)) throw Error('The prepared Codex runtime is missing.')
      await ctx.verifyEngineStart?.(engine)
      return withRestoredStartup(engine, async () => {
        if (engine !== 'codex') await claudeService('start', () => ctx.verifyEngineStart?.(engine))
        else if (platform === 'darwin') await command('launchctl', ['bootstrap', 'gui/' + ctx.uid, join(home, 'Library', 'LaunchAgents', codexLabel + '.plist')], engine)
        else if (platform === 'linux') await command('systemctl', ['--user', 'start', codexLabel + '.service'], engine)
        else if (platform === 'win32') await command('wscript.exe', [join(codexHome, 'start-agent.vbs')], engine)
        else throw Error('The Codex service is unavailable on this platform.')
        try { await waitFor(() => ready(engine)) } catch (error) {
          // A supervisor accepted the launch. A missing or busy heartbeat cannot
          // authorize resuming the other service while this launch is unresolved.
          try {
            if (!launchId || !generation(engine, launchId)) throw Error('The launch could not be identified.')
            await pause(engine, swapId)
          } catch { error.launchUncertain = true }
          throw error
        }
      })
    },
  }
}
