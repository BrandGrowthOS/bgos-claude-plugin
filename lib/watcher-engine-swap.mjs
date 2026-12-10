// Connector work is scoped to the two agent pairings. The machine watcher credential owns neither side.
import { existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { acquireLaneLock, releaseLaneLock } from './lane-registry.mjs'
import { engineServices } from './engine-swap-process.mjs'
import { handoverNote, workspaceChanges } from './engine-swap-workspace.mjs'
import { engineSwapEnabled, jsonFile, privateWrite, uuid } from './engine-swap-files.mjs'

const endpoint = 'integrations/engine-swaps'
const claude = 'claude-code'
const codex = 'codex'
const other = engine => engine === claude ? codex : claude
const working = new Set()
const base = url => typeof url === 'string' ? url.replace(/\/+$/, '').replace(/\/api\/v1$/, '') : null
function localSides(ctx, row) {
  const assistantId = Number(row.assistantId)
  if (!Number.isSafeInteger(assistantId) || assistantId <= 0) return null
  const codexHome = join(ctx.home, '.codex-bgos', 'agents', String(assistantId))
  const read = path => {
    try { return JSON.parse(ctx.fs.readFile(path) ?? 'null') } catch { return null }
  }
  const c = read(row.credentialsPath)
  const x = read(join(codexHome, 'secrets', 'bgos.json'))
  const settings = read(join(codexHome, 'agent.json'))
  if (!c || !x || !settings || Number(c.assistantId) !== assistantId || settings.assistantId !== assistantId ||
      !c.userId || x.userId !== c.userId || !c.pairingToken || !x.pairingToken || c.pairingToken === x.pairingToken ||
      !Number.isSafeInteger(c.pairingId) || !Number.isSafeInteger(x.pairingId) || c.pairingId === x.pairingId ||
      !ctx.credentials?.backendUrl || [c.backendUrl, x.baseUrl, settings.baseUrl].some(u => base(u) !== base(ctx.credentials.backendUrl))) return null
  return { ...row, assistantId, codexHome, codexPairingId: x.pairingId, userId: c.userId,
    pairingIds: { [claude]: c.pairingId, [codex]: x.pairingId },
    route: settings.route ?? 'codex-' + assistantId,
    configDir: row.recipe?.claudeConfigDir || ctx.env.CLAUDE_CONFIG_DIR || join(ctx.home, '.claude'),
    codexConfig: ctx.env.CODEX_HOME || join(ctx.home, '.codex'),
    clients: { [claude]: ctx.swapClient(c.pairingToken), [codex]: ctx.swapClient(x.pairingToken) } }
}

async function poll(agent) {
  const work = []
  for (const engine of [claude, codex]) {
    const r = await agent.clients[engine].get(endpoint + '/work')
    if (!r.ok || !Array.isArray(r.json)) return { available: false, off: r.status === 404, work: [] }
    for (const w of r.json) {
      if (w?.assistantId === agent.assistantId && uuid(w.swapId) && ['stop', 'start', 'handover'].includes(w.op)) work.push({ ...w, engine })
    }
  }
  return { available: true, work }
}

// GET me refreshes last_seen_at for the prepared, stopped connector as well.
// The server requires both pairings to be live before accepting the owner's tap.
async function readBinding(agent) {
  const bound = []
  for (const engine of [claude, codex]) {
    const r = await agent.clients[engine].get('integrations/me')
    if (!r.ok || r.json?.pairing_id !== agent.pairingIds[engine] || r.json?.user_id !== agent.userId ||
        !Array.isArray(r.json.assistants)) return null
    if (r.json.assistants.some(a => Number(a.assistant_id) === agent.assistantId && a.agent_route === agent.route)) bound.push(engine)
  }
  return bound.length === 1 ? bound[0] : null
}
function signalPath(a, engine, name) {
  return join(engine === codex ? a.codexHome : a.stateDir, 'engine-swap-' + name + '.json')
}
function removeSignal(a, engine, name, swapId) {
  const path = signalPath(a, engine, name)
  if (jsonFile(path)?.swapId === swapId) unlinkSync(path)
}

async function advance(ctx, agent, services, journal, save, initial, bound) {
  const files = workspaceChanges(agent, journal, save)
  let work = initial
  const settled = id => journal.settled.includes(id)
  let s = journal.swap
  function finish(engine) {
    removeSignal(agent, s.from, 'handover', s.id)
    removeSignal(agent, s.to, 'pending', s.id)
    removeSignal(agent, s.to, 'answer', s.id)
    journal.engine = engine
    journal.settled = [...journal.settled.slice(-127), s.id]
    journal.swap = null
    save()
  }
  async function post(engine, op, body) {
    return agent.clients[engine].post(endpoint + '/' + s.id + '/' + op, body)
  }
  async function restoreSource(resume = true) {
    if (s.touched) {
      // A failed start can leave a supervisor behind without a live channel.
      if (await services.running(s.to)) {
        if (!s.targetStopped) {
          await services.stop(s.to)
          s.targetStopped = true
          save()
        }
      }
      files.restore('turn')
      if (s.to === codex) files.restore('codex')
      if (resume && !await services.running(s.from)) await services.start(s.from)
    }
  }
  async function rollback() {
    await restoreSource()
    finish(s.from)
  }
  async function failed(words) {
    s.failure = words
    save()
    ctx.log?.('Engine swap for agent ' + agent.assistantId + ': ' + words)
    const result = await post(s.to, 'failed', { reason: words })
    if (result.ok && result.json?.returned === 'failed') {
      // The conditional rebind found that the owner had moved the agent on.
      // Release our workspace without starting a service for the old binding.
      await restoreSource(false)
      finish(null)
      return
    }
    // A pre-handover failure cannot change the agent on the server. Before
    // effect the server rejects failed with 409 and ages out the owner's tap.
    await restoreSource()
    if (result.ok || (!s.touched && result.status === 409)) finish(s.from)
  }
  if (!s) {
    const pending = work.filter(w => !settled(w.swapId) && w.engine === bound)
    const starts = pending.filter(w => w.op === 'start' && work.some(v => v.swapId === w.swapId && v.engine !== w.engine && v.op === 'stop'))
    const next = pending.find(w => w.op === 'handover' && w.to === other(w.engine)) ??
      starts.find(w => !w.back) ?? starts[0]
    if (!next) return
    const from = next.op === 'handover' || next.back ? next.engine : other(next.engine)
    s = { id: next.swapId, from, to: other(from), phase: 'handover', sessionId: agent.sessionId }
    journal.swap = s
    save()
  }
  const ours = () => work.filter(w => w.swapId === s.id)
  const back = () => ours().some(w => w.engine === s.from && w.op === 'start' && w.back === true)
  if (back()) {
    if (bound !== s.from) return
    // A return that arrived after a Helper restart still restores the source.
    s.touched = true
    save()
    await rollback()
    return
  }
  if (!ours().length) {
    // With both pairings read successfully, a returned swap has explicit back
    // work. An acknowledged (or ambiguously delivered) answer clears the work.
    if (!bound) return
    if (bound === s.to && ['answer', 'waiting', 'complete'].includes(s.phase)) {
      files.restore('turn')
      if (s.to === claude) files.restore('codex')
      finish(s.to)
    } else if (bound === s.from) await rollback()
    return
  }
  if (s.failure) { await failed(s.failure); return }
  let reason = 'The handover could not be prepared.'
  try {
    const handover = ours().find(w => w.op === 'handover' && w.engine === s.from && w.to === s.to)
    if (handover) {
      if (s.phase !== 'handover') return
      if (!agent.cwd || !isAbsolute(agent.cwd) || !uuid(s.sessionId) || agent.sessionId !== s.sessionId ||
          ctx.fs.readFile(join(agent.cwd, '.bgos-agent-id'))?.trim() !== String(agent.assistantId)) throw Error(reason)
      if (!await services.idle(s.from)) return
      const note = handoverNote(agent, s.from)
      privateWrite(signalPath(agent, s.from, 'handover'), JSON.stringify({ swapId: s.id, note }))
      const r = await post(s.from, 'handover', { note })
      if (r.status === 0 || r.status === 404 || r.status >= 500) return // A lost response may have made the point of effect.
      if (!r.ok) throw Error(reason)
      if (r.json?.id !== s.id || r.json?.assistantId !== agent.assistantId || r.json?.from !== s.from || r.json?.to !== s.to) return
      if (r.json.state !== 'starting') { finish(s.from); return }
      const fresh = await poll(agent)
      if (!fresh.available) return
      work = fresh.work
      if (back()) { await rollback(); return }
    }
    const start = ours().find(w => w.op === 'start' && w.engine === s.to && !w.back)
    if (!start || !ours().some(w => w.op === 'stop' && w.engine === s.from)) return
    if (start.agentRoute !== agent.route || !agent.cwd || !isAbsolute(agent.cwd) || !uuid(s.sessionId) ||
        s.sessionId !== agent.sessionId || ctx.fs.readFile(join(agent.stateDir, 'session-id'))?.trim() !== s.sessionId ||
        ctx.fs.readFile(join(agent.cwd, '.bgos-agent-id'))?.trim() !== String(agent.assistantId))
      throw Error(reason)
    if (s.phase === 'handover') {
      reason = 'The previous engine could not stop safely.'
      if (!s.touched) {
        if (!await services.idle(s.from) || await services.running(s.to)) throw Error(reason)
        s.touched = true
        save()
      }
      if (await services.running(s.from)) await services.stop(s.from)
      s.phase = 'prepare'
      save()
    }
    if (s.phase === 'prepare') {
      reason = 'The target workspace could not be prepared.'
      // Clean up a partial prepare left by a previous watcher before replay.
      files.restore('turn')
      if (s.to === codex) files.restore('codex')
      files.prepare(s.to, start.note, s.id)
      removeSignal(agent, s.from, 'handover', s.id)
      privateWrite(signalPath(agent, s.to, 'pending'), JSON.stringify({ swapId: s.id, assistantId: agent.assistantId, engine: s.to, sessionId: s.sessionId }))
      s.phase = 'start'
      save()
    }
    if (s.phase === 'start') {
      reason = 'The target engine could not start.'
      if (!await services.running(s.to)) {
        await services.start(s.to)
      }
      if (services.ready && !await services.ready(s.to)) throw Error(reason)
      s.phase = 'started'
      save()
    }
    if (s.phase === 'started') {
      reason = 'The target engine could not report its start.'
      const r = await post(s.to, 'started')
      if (r.status === 0 || r.status >= 500 || r.status === 404) return
      // After a lost acknowledgement, waiting_for_answer still supplies start
      // work, but the service rejects a duplicate started with not_waiting.
      if (!(r.ok && r.json?.state === 'waiting_for_answer') && !(r.status === 409 && r.json?.message === 'not_waiting')) throw Error(reason)
      s.phase = 'waiting'
      save()
    }
    reason = 'The target engine stopped before its first answer.'
    if (!await services.running(s.to)) throw Error(reason)
    const receipt = jsonFile(signalPath(agent, s.to, 'answer'))
    if (receipt?.swapId === s.id && receipt.assistantId === agent.assistantId && receipt.engine === s.to) {
      reason = 'The target engine could not report its answer.'
      s.phase = 'answer'
      save()
      const r = await post(s.to, 'answer')
      if (r.status === 0 || r.status >= 500 || r.status === 404 || r.status === 409) return
      if (!r.ok || r.json?.state !== 'done') throw Error(reason)
      s.phase = 'complete'
      save()
      files.restore('turn')
      if (s.to === claude) files.restore('codex')
      finish(s.to)
    }
  } catch {
    if (s.phase !== 'complete') await failed(reason)
  }
}

// The in-process guard covers overlapping ticks. The PID lock also covers two
// overlapping Helper processes, and the journal survives either process exiting.
export async function runEngineSwaps(ctx, inventory) {
  const held = new Set()
  if (!engineSwapEnabled(ctx.env) || !ctx.swapClient) return held
  for (const row of inventory) {
    const key = row.stateDir
    if (working.has(key)) { held.add(row.assistantId); continue }
    working.add(key)
    let locked = false
    const lock = join(key, 'engine-swap.lock')
    try {
      const path = join(key, 'engine-swap.json')
      const existing = existsSync(path)
      const agent = localSides(ctx, row)
      if (!agent) {
        if (existing) {
          const j = jsonFile(path)
          if (j?.swap || j?.engine === codex) held.add(row.assistantId)
        }
        continue
      }
      const result = await poll(agent)
      if (result.off) continue
      const bound = result.available ? await readBinding(agent) : null
      const prior = existing ? jsonFile(path) : null
      if (!result.work.length && !prior?.swap) {
        if ((bound ?? prior?.engine) === codex) held.add(row.assistantId)
        continue
      }
      mkdirSync(key, { recursive: true, mode: 0o700 })
      locked = acquireLaneLock(lock, { isAlive: ctx.pidAlive }).acquired
      if (!locked) { held.add(row.assistantId); continue }
      const journal = jsonFile(path) ?? { engine: null, swap: null, edits: [], settled: [] }
      if (result.available && bound) {
        // Another watcher may have finished its tick between the first poll
        // and taking this lock. Read the server's orders again under the lock.
        const current = await poll(agent)
        if (current.off) continue
        const services = (ctx.engineServices ?? engineServices)(ctx, row, agent)
        if (current.available) {
          const currentBinding = await readBinding(agent)
          if (currentBinding) await advance(ctx, agent, services, journal, () => privateWrite(path, JSON.stringify(journal)), current.work, currentBinding)
        }
      }
      if (journal.engine === codex || journal.swap) held.add(row.assistantId)
    } catch {
      held.add(row.assistantId)
      ctx.log?.('Engine swap for agent ' + row.assistantId + ' will retry on the next sweep.')
    } finally {
      if (locked) releaseLaneLock(lock)
      working.delete(key)
    }
    await ctx.keepOnline?.()
  }
  return held
}
