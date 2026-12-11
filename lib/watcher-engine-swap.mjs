// Connector work is scoped to the two agent pairings. The machine watcher credential owns neither side.
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { realpathSync, statSync, unlinkSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { acquireLaneLock, defaultPidAlive, releaseLaneLock } from './lane-registry.mjs'
import { engineServices } from './engine-swap-process.mjs'
import { fileIdentity, handoverNote, workspaceChanges } from './engine-swap-workspace.mjs'
import { engineSwapEnabled, jsonFile, privateWrite, uuid, validGeneration } from './engine-swap-files.mjs'

const endpoint = 'integrations/engine-swaps'
const claude = 'claude-code'
const codex = 'codex'
const other = engine => engine === claude ? codex : claude
const noteHash = note => createHash('sha256').update(JSON.stringify(note)).digest('hex')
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
    backend: base(c.backendUrl),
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
    const matches = r.json.assistants.filter(a => Number(a.assistant_id) === agent.assistantId)
    if (matches.length > 1 || matches.some(a => a.agent_route !== agent.route)) return null
    if (matches.length) bound.push(engine)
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

// An order is a hint. The pairing-scoped status read observes the server clock
// before confirming this specific id, identity and phase.
function sameSwap(view, s, agent) {
  return view?.id === s.id && view.assistantId === agent.assistantId && view.from === s.from && view.to === s.to
}
async function status(agent, s) {
  const result = await agent.clients[s.from].get(endpoint + '/' + s.id)
  const v = result.json
  return result.ok && sameSwap(v, s, agent) && v.route === agent.route &&
    v.fromPairingId === agent.pairingIds[s.from] && v.toPairingId === agent.pairingIds[s.to] ? v : null
}
function workspaceIdentity(ctx, agent) {
  if (!agent.cwd || !isAbsolute(agent.cwd) || !uuid(agent.sessionId) ||
      ctx.fs.readFile(join(agent.stateDir, 'session-id'))?.trim() !== agent.sessionId ||
      ctx.fs.readFile(join(agent.cwd, '.bgos-agent-id'))?.trim() !== String(agent.assistantId)) return null
  const dir = statSync(agent.cwd, { bigint: true })
  if (!dir.isDirectory()) return null
  return { cwd: realpathSync(agent.cwd), ...fileIdentity(dir),
    route: agent.route, sessionId: agent.sessionId, owner: agent.userId, backend: agent.backend,
    fromClaude: agent.pairingIds[claude], fromCodex: agent.pairingIds[codex] }
}

async function advance(ctx, agent, services, journal, save, work, bound) {
  let s = journal.swap
  const identity = workspaceIdentity(ctx, agent)
  if (!identity || (s && !isDeepStrictEqual(identity, s.identity)) ||
      (journal.workspace && !isDeepStrictEqual(identity, journal.workspace))) return
  const files = workspaceChanges({ ...agent, cwd: identity.cwd }, journal, save)
  if (!s) {
    const next = work.find(w => w.engine === bound && w.op === 'handover' && w.to === other(bound) &&
      !journal.settled.includes(w.swapId))
    // There is no local intent to resume or undo from a bare start order.
    if (!next) return
    s = { id: next.swapId, from: bound, to: next.to, sessionId: agent.sessionId, identity, phase: 'handover' }
  }
  let view = await status(agent, s)
  if (!view) return
  if (!journal.swap) {
    if (view.state !== 'handing_over' || bound !== s.from) return
    journal.swap = s
    save()
  }
  const ours = () => work.filter(w => w.swapId === s.id)
  function finish(engine) {
    removeSignal(agent, s.from, 'handover', s.id)
    removeSignal(agent, s.to, 'pending', s.id)
    removeSignal(agent, s.to, 'answer', s.id)
    journal.engine = engine
    journal.workspace = engine === codex ? identity : null
    journal.settled.push(s.id)
    journal.swap = null
    save()
  }
  async function post(engine, op, body) {
    return agent.clients[engine].post(endpoint + '/' + s.id + '/' + op, body)
  }
  async function pause(engine, expected) {
    const stamp = expected ?? await services.stamp(engine)
    if (!stamp || !await services.idle(engine)) throw Error('The agent has work in progress.')
    await services.pause(engine, s.id, stamp)
  }
  function sameWorkspace() {
    const current = localSides(ctx, agent)
    return current && isDeepStrictEqual(workspaceIdentity(ctx, current), identity)
  }
  async function confirmRestore(expectedBinding) {
    const current = await status(agent, s)
    const currentBinding = await readBinding(agent)
    if (!current || current.state === 'done' || !currentBinding || (expectedBinding && currentBinding !== expectedBinding) ||
        !sameWorkspace()) throw Error('The original authority or workspace changed during restoration.')
  }
  async function restore(resume, expectedBinding) {
    if (!s.touched || s.restored) return
    if (await services.stopping?.(s.from) || await services.stopping?.(s.to))
      throw Error('A dispatched service stop is still pending.')
    if (!s.launchAttempted && await services.running(s.to)) throw Error('Another service is already running.')
    if (s.launchAttempted) {
      if (await services.running(s.to)) {
        if (!await services.generation(s.to, s.launchId)) throw Error('The target launch could not be identified.')
        await pause(s.to)
      }
      if (!await services.stopped(s.to)) throw Error('The target launcher has not confirmed a stop.')
      s.launchAttempted = false
      save()
    }
    await confirmRestore(expectedBinding)
    files.restore('turn')
    if (s.to === codex) files.restore('codex')
    if (resume && !await services.running(s.from)) {
      if (!await services.stopped(s.from)) throw Error('The source launcher has not confirmed a stop.')
      await confirmRestore(expectedBinding)
      await services.start(s.from, s.id)
    }
    s.restored = true
    save()
  }
  async function fail(reason) {
    s.failure = reason
    save()
    const result = await post(s.to, 'failed', { reason })
    if (result.ok && !sameSwap(result.json, s, agent)) return
    const moved = result.ok && result.json.returned === 'failed'
    await restore(!moved, result.ok && result.json.returned === 'done' ? s.from : null)
    if (result.ok || (!s.touched && result.status === 409)) finish(moved ? null : s.from)
  }
  if (view.state === 'done') {
    if (bound !== s.to || !['complete', 'answer'].includes(s.phase)) return
    files.restore('turn')
    if (s.to === claude) files.restore('codex')
    finish(s.to)
    return
  }
  if (view.state === 'not_done' || view.state === 'undone') {
    if (bound !== s.from || (s.touched && view.returned !== 'done')) return
    const back = ours().find(w => w.engine === s.from && w.op === 'start' && w.back === true)
    if (back && (back.agentRoute !== identity.route || !ours().some(w => w.engine === s.to && w.op === 'stop'))) return
    // The server retains return work for a limited time. The exact terminal
    // status and the original binding still establish a return after expiry.
    if (!back && ours().length) return
    await restore(true, s.from)
    if (view.reason === 'no_answer') {
      const result = await post(s.to, 'failed', { reason: 'no_answer' })
      if (!(result.ok && sameSwap(result.json, s, agent)) && result.status !== 409) return
    }
    finish(s.from)
    return
  }
  if (s.failure) { await fail(s.failure); return }
  let reason = 'The handover could not be prepared.'
  try {
    if (view.state === 'handing_over') {
      if (bound !== s.from || s.phase !== 'handover' ||
          !ours().some(w => w.op === 'handover' && w.engine === s.from && w.to === s.to)) return
      const stamp = await services.stamp(s.from)
      if (!stamp || !await services.idle(s.from)) return
      if (s.sourceStamp && !isDeepStrictEqual(s.sourceStamp, stamp)) throw Error(reason)
      s.sourceStamp = stamp
      const note = handoverNote(agent, s.from)
      s.noteHash = noteHash(note)
      save()
      privateWrite(signalPath(agent, s.from, 'handover'), JSON.stringify({ swapId: s.id, note }))
      const r = await post(s.from, 'handover', { note })
      if (!r.ok) {
        if (r.status === 0 || r.status === 404 || r.status >= 500) return
        throw Error(reason)
      }
      if (!sameSwap(r.json, s, agent)) return
      if (r.json.state !== 'starting') {
        if (r.json.state === 'not_done') finish(s.from)
        return
      }
      const fresh = await poll(agent)
      if (!fresh.available) return
      work = fresh.work
      bound = await readBinding(agent)
      view = await status(agent, s)
    }
    const start = ours().find(w => w.op === 'start' && w.engine === s.to && !w.back)
    if (!['starting', 'waiting_for_answer'].includes(view?.state) || bound !== s.to ||
        !start || start.agentRoute !== identity.route || !ours().some(w => w.op === 'stop' && w.engine === s.from) ||
        !sameWorkspace()) return
    if (s.phase === 'handover') {
      reason = 'The previous engine could not stop safely.'
      if (!s.touched) {
        if (!await services.stopped(s.to)) throw Error(reason)
        s.touched = true
        save()
      }
      if (await services.stopping?.(s.from)) return
      if (await services.running(s.from)) await pause(s.from, s.sourceStamp)
      if (!await services.stopped(s.from)) return
      s.phase = 'prepare'
      save()
    }
    if (['prepare', 'start'].includes(s.phase)) {
      // Stopping the source can take seconds. Reobserve the clock and binding
      // before staging files or launching from an intent left by a restart.
      const current = await status(agent, s)
      if (current?.state !== 'starting' || !await services.stopped(s.from) || await readBinding(agent) !== s.to ||
          !sameWorkspace()) return
    }
    if (s.phase === 'prepare') {
      reason = 'The target workspace could not be prepared.'
      const note = handoverNote(agent, s.from)
      if (noteHash(note) !== s.noteHash || !isDeepStrictEqual(note, start.note)) throw Error(reason)
      files.restore('turn')
      if (s.to === codex) files.restore('codex')
      files.prepare(s.to, note, s.id)
      removeSignal(agent, s.from, 'handover', s.id)
      s.launchId = randomUUID()
      privateWrite(signalPath(agent, s.to, 'pending'), JSON.stringify({ swapId: s.id, assistantId: agent.assistantId,
        engine: s.to, sessionId: s.sessionId, launchId: s.launchId }))
      s.phase = 'start'
      save()
    }
    if (s.phase === 'start') {
      reason = 'The target engine could not start.'
      if (!await services.running(s.to)) {
        if (s.launchAttempted && !await services.stopped(s.to)) return
        s.launchAttempted = true
        save()
        try { await services.start(s.to, s.id, s.launchId) } catch (error) {
          // A rejected launch is distinct from an accepted or timed out one.
          if (!error.launchUncertain) { s.launchAttempted = false; save() }
          throw error
        }
      }
      if (services.ready && !await services.ready(s.to)) throw Error(reason)
      if (!s.launchAttempted) throw Error(reason)
      s.generation = await services.generation(s.to, s.launchId)
      if (!validGeneration(s.generation)) throw Error(reason)
      s.phase = 'started'
      save()
    }
    if (s.phase === 'started') {
      reason = 'The target engine could not report its start.'
      if (view.state !== 'waiting_for_answer') {
        const r = await post(s.to, 'started')
        if (!r.ok || !sameSwap(r.json, s, agent) || r.json.state !== 'waiting_for_answer') return
      }
      s.phase = 'waiting'
      save()
    }
    reason = 'The target engine stopped before its first answer.'
    if (!await services.running(s.to) || !isDeepStrictEqual(await services.generation(s.to, s.launchId), s.generation)) throw Error(reason)
    const receipt = jsonFile(signalPath(agent, s.to, 'answer'))
    if (receipt?.swapId === s.id && receipt.assistantId === agent.assistantId && receipt.engine === s.to &&
        receipt.sessionId === s.sessionId && receipt.launchId === s.launchId && receipt.completed === true &&
        typeof receipt.turnId === 'string' && receipt.turnId.trim() && isDeepStrictEqual(receipt.generation, s.generation)) {
      reason = 'The target engine could not report its answer.'
      s.phase = 'answer'
      save()
      const r = await post(s.to, 'answer')
      if (!r.ok || !sameSwap(r.json, s, agent) || r.json.state !== 'done') return
      s.phase = 'complete'
      save()
      files.restore('turn')
      if (s.to === claude) files.restore('codex')
      finish(s.to)
    }
  } catch {
    if (s.phase !== 'complete') await fail(reason)
  }
}

export async function runEngineSwaps(ctx, inventory) {
  const held = new Set()
  for (const row of inventory) {
    const key = row.stateDir, path = join(key, 'engine-swap.json'), lock = join(key, 'engine-swap.lock')
    if (working.has(key)) { held.add(row.assistantId); continue }
    working.add(key)
    let locked = false
    try {
      const prior = jsonFile(path, Infinity)
      if (prior?.engine === codex || prior?.swap) held.add(row.assistantId)
      if (!engineSwapEnabled(ctx.env) || !ctx.swapClient) continue
      const agent = localSides(ctx, row)
      if (!agent) continue
      const bound = await readBinding(agent)
      if (!bound) continue
      const result = await poll(agent)
      if (!result.available) continue
      if (!result.work.length && !prior?.swap) {
        if (bound === codex) held.add(row.assistantId)
        else if (!prior?.workspace) held.delete(row.assistantId)
        continue
      }
      locked = acquireLaneLock(lock, { isAlive: ctx.pidAlive ?? defaultPidAlive }).acquired
      if (!locked) { held.add(row.assistantId); continue }
      const journal = jsonFile(path, Infinity) ?? { engine: null, swap: null, edits: [], settled: [] }
      const currentBinding = await readBinding(agent)
      if (!currentBinding) continue
      const current = await poll(agent)
      if (!current.available) continue
      const services = (ctx.engineServices ?? engineServices)(ctx, row, agent)
      await advance(ctx, agent, services, journal, () => privateWrite(path, JSON.stringify(journal)), current.work, currentBinding)
      if (journal.engine === codex || journal.swap || (currentBinding === codex && journal.engine === null)) held.add(row.assistantId)
      else held.delete(row.assistantId)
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
