// Connector work is scoped to the two agent pairings. The machine watcher credential owns neither side.
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { realpathSync, statSync, unlinkSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { engineServices } from './engine-swap-process.mjs'
import { fileIdentity, handoverMark, handoverNote, workspaceChanges } from './engine-swap-workspace.mjs'
import { withSupervisorLock } from '../bin/hoai-watcher.mjs'
import { engineSwapEnabled, entry, jsonFile, lockEngineSwap, privateWrite, readEngineJournal, journalReason, lockWait, uuid, validGeneration } from './engine-swap-files.mjs'

const schemaVersion = 1
const bindingWait = 'Waiting for the server binding to match the saved workspace.'
const returned = view => view?.state === 'not_done' || view?.state === 'undone'
const endpoint = 'integrations/engine-swaps'
const claude = 'claude-code'
const codex = 'codex'
const other = engine => engine === claude ? codex : claude
const noteHash = note => createHash('sha256').update(JSON.stringify(note)).digest('hex')
const base = url => typeof url === 'string' ? url.replace(/\/+$/, '').replace(/\/api\/v1$/, '') : null
function localSides(ctx, row, connect = false) {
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
    clients: connect ? { [claude]: ctx.swapClient(c.pairingToken), [codex]: ctx.swapClient(x.pairingToken) } : null }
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
async function readBindingState(agent) {
  const bound = []
  for (const engine of [claude, codex]) {
    const r = await agent.clients[engine].get('integrations/me')
    if (!r.ok || r.json?.pairing_id !== agent.pairingIds[engine] || r.json?.user_id !== agent.userId ||
        !Array.isArray(r.json.assistants)) return null
    const matches = r.json.assistants.filter(a => Number(a.assistant_id) === agent.assistantId)
    if (matches.length > 1 || matches.some(a => a.agent_route !== agent.route)) return null
    if (matches.length) bound.push(engine)
  }
  return { engine: bound.length === 1 ? bound[0] : null }
}
async function readBinding(agent) {
  return (await readBindingState(agent))?.engine ?? null
}
async function confirmBinding(agent, engine) {
  if (!agent.clients || await readBinding(agent) !== engine)
    throw Error('The server binding could not confirm the selected engine before the start.')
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
async function status(agent, s, distinguishMissing = false) {
  const result = await agent.clients[s.from].get(endpoint + '/' + s.id)
  if (distinguishMissing && result.status === 404) return { state: 'unknown_swap' }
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

async function liveGeneration(services, engine) {
  if (!await services.running(engine)) return null
  const generation = await services.generation(engine)
  if (!validGeneration(generation) || !await services.ready?.(engine)) return null
  return isDeepStrictEqual(await services.generation(engine), generation) ? generation : null
}

// 0.91.37 did not record a workspace or a launch nonce. Its pending marker
// can identify the swap, but it cannot certify a completed answering turn.
async function upgrade(ctx, agent, journal, binding, services, save) {
  const bound = binding?.engine
  if (journal.schemaVersion === schemaVersion) return true
  if (journal.schemaVersion !== undefined) throw Error('Unsupported engine swap journal.')
  function needsProof(message) {
    if (journal.recovery !== message) {
      journal.recovery = message
      save()
    }
    ctx.log?.(message)
    return false
  }
  const s = journal.swap
  if (!s && journal.engine === codex && journal.edits.length && !journal.workspace) {
    const identity = workspaceIdentity(ctx, agent)
    if (bound !== codex || !identity || jsonFile(join(agent.codexHome, 'agent.json'))?.workdir !== identity.cwd)
      return needsProof('Engine swap upgrade needs the original Codex binding and workspace to recover its edits.')
    journal.workspace = identity
  }
  if (s && !s.identity) {
    const view = uuid(s.id) && [claude, codex].includes(s.from) && s.to === other(s.from) && await status(agent, s, true)
    const identity = workspaceIdentity(ctx, agent)
    if (view?.state === 'unknown_swap' && binding) {
      if (!bound) return needsProof('unknown_swap: a unique server binding for this agent is missing.')
      const opposite = other(bound)
      if (!identity || s.sessionId !== identity.sessionId || (journal.workspace && !isDeepStrictEqual(journal.workspace, identity)) ||
          (bound === codex && jsonFile(join(agent.codexHome, 'agent.json'))?.workdir !== identity.cwd))
        return needsProof('unknown_swap: the original workspace or session is missing.')
      const current = localSides(ctx, agent, true)
      if (!current || await readBinding(current) !== bound || (await status(current, s, true))?.state !== 'unknown_swap' ||
          !isDeepStrictEqual(workspaceIdentity(ctx, current), identity))
        return needsProof('unknown_swap: the binding, status or workspace changed.')
      if (await services.stopping?.(bound) || !await services.stopped(opposite) || !await liveGeneration(services, bound))
        return needsProof('unknown_swap: binding ' + bound + ' needs a ready generation and a confirmed stop of ' + opposite + '.')
      journal.engine = bound
      journal.workspace = bound === codex || journal.edits.length ? identity : null
      journal.settled.push(s.id)
      journal.lastUnknownSwap = { id: s.id, engine: bound }
      journal.swap = null
      journal.schemaVersion = schemaVersion
      delete journal.recovery
      save()
      ctx.log?.('unknown_swap: settled ' + s.id + ' to the running ' + bound + ' binding.')
      return false
    }
    const sourceBound = returned(view) || view?.state === 'handing_over'
    if (!view || bound !== (sourceBound ? s.from : s.to) || !identity || s.sessionId !== identity.sessionId) {
      return needsProof('Engine swap upgrade needs the original pairing, route, workspace and session to recover.')
    }
    if (['start', 'started', 'waiting', 'answer', 'complete'].includes(s.phase)) {
      const marker = jsonFile(signalPath(agent, s.to, 'pending'))
      if (marker?.swapId !== s.id || marker.assistantId !== agent.assistantId || marker.engine !== s.to ||
          marker.sessionId !== identity.sessionId || jsonFile(join(agent.codexHome, 'agent.json'))?.workdir !== identity.cwd) {
        return needsProof('Engine swap upgrade needs its original workspace and pending marker to recover.')
      }
      s.launchAttempted = true
      if (await services.running(s.to)) {
        s.generation = await services.generation(s.to)
        if (!validGeneration(s.generation)) {
          ctx.log?.('Engine swap recovery needs a confirmed target shutdown before restarting the source.')
        }
      }
    }
    s.legacy = true
    s.identity = identity
    if (!returned(view) && view.state !== 'done')
      s.failure = 'The Helper upgraded during this swap. Return to the source and request a new swap.'
  }
  delete journal.recovery
  journal.schemaVersion = schemaVersion
  save()
  return true
}

function recordFailure(ctx, agent, s, save, reason) {
  if (s.failure === reason) return
  ctx.log?.('Engine swap for agent ' + agent.assistantId + ': ' + reason)
  s.failure = reason
  s.failureReported = false
  save()
}

// The last message the source finished: by its own facts, else the last place
// the Helper read from them. Null when nobody knows, and then the engine stays:
// a guess would lose messages or hand them over twice.
const lastMark = (agent, journal, s) => handoverMark(agent, s.from) ?? s.handledUpTo ?? journal.mark ?? null
const noMark = 'The place in the chat the agent has reached is not known.'

function prepareLaunch(agent, journal, files, note, save) {
  const s = journal.swap
  // The source has stopped, so its last facts are the newest there will be. An
  // unversioned record starts without them: its server binding moved already.
  s.handledUpTo = lastMark(agent, journal, s)
  if (s.handledUpTo === null && s.identity) throw Error(noMark)
  // The target's facts are from its last stay. It writes new ones when it runs.
  const old = signalPath(agent, s.to, 'facts')
  if (entry(old)) unlinkSync(old)
  files.restore('turn')
  if (s.to === codex) files.restore('codex', s.id)
  files.prepare(s.to, note, s.id)
  removeSignal(agent, s.from, 'handover', s.id)
  delete s.note
  s.phase = 'start'
  save()
}

async function startTarget(services, s, save) {
  try { await services.start(s.to, s.id) } catch (error) {
    // A rejected launch is distinct from an accepted or timed out one.
    if (!error.journalChanged && !error.launchUncertain) { s.launchAttempted = false; save() }
    throw error
  }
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
  function undoPartialPreparation() {
    if (s.phase !== 'prepare' || !s.failure || !sameWorkspace()) return
    try {
      files.restore('turn')
      if (s.to === codex) files.restore('codex')
      else files.releaseReturnReservations()
    } catch { waiting('The partial workspace cleanup needs a retry.') }
  }
  undoPartialPreparation()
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
    removeSignal(agent, s.to, 'launch', s.id)
    delete journal.recovery
    if (engine === s.to) {
      // Where the source left. It hears from there on when it comes back.
      journal.left = { ...journal.left, [s.from]: s.handledUpTo ?? null }
      delete journal.mark
    }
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
    await confirmBinding(agent, other(engine))
    await services.pause(engine, s.id, stamp)
  }
  function sameWorkspace() {
    const current = localSides(ctx, agent)
    return current && isDeepStrictEqual(workspaceIdentity(ctx, current), identity)
  }
  function waiting(message) {
    if (journal.recovery !== message) {
      journal.recovery = message
      save()
      ctx.log?.(message)
    }
    return false
  }
  function ownsJournal() {
    const saved = jsonFile(join(agent.stateDir, 'engine-swap.json'), Infinity)?.swap
    return saved?.id === s.id && saved.phase === s.phase && isDeepStrictEqual(saved.identity, identity) && sameWorkspace()
  }
  async function confirmAuthority(engine) {
    const binding = await readBinding(agent)
    view = await status(agent, s)
    const terminal = engine === s.from ? returned(view) && (!s.touched || view.returned === 'done') : view?.state === 'done'
    if (!terminal || binding !== engine || !ownsJournal())
      throw Error('The terminal authority or workspace changed during recovery.')
  }
  async function boundReady(engine) {
    const opposite = other(engine)
    const reason = 'Waiting for a ready ' + engine + ' generation with ' + opposite + ' stopped.'
    if (!ownsJournal()) return false
    if (await services.stopping?.(engine) || await services.stopping?.(opposite) || !await services.stopped(opposite))
      return waiting(reason)
    if (!await services.running(engine)) {
      waiting(reason)
      if (!await services.stopped(engine)) return false
      await confirmAuthority(engine)
      if (!await services.stopped(opposite) || !await services.stopped(engine) || !ownsJournal()) return false
      await services.start(engine, s.id)
    }
    await confirmAuthority(engine)
    if (!await services.stopped(opposite) || !await liveGeneration(services, engine)) return waiting(reason)
    return ownsJournal()
  }
  async function restore() {
    if (!s.touched || s.restored) return
    await confirmAuthority(s.from)
    if (s.to === codex) files.reserveArchives(claude, s.id)
    if (await services.stopping?.(s.from) || await services.stopping?.(s.to))
      throw Error('A dispatched service stop is still pending.')
    if (await services.running(s.to)) {
      if (!s.launchAttempted) throw Error('Another service is already running.')
      const stamp = await services.stamp(s.to)
      const generation = await services.generation(s.to, s.dispatchId ?? s.launchId)
      if (!validGeneration(generation) || stamp?.pid !== generation.pid || stamp.bootId !== generation.bootId ||
          ((s.legacy || s.generation) && !isDeepStrictEqual(generation, s.generation))) throw Error('The target launch could not be identified.')
      await pause(s.to, stamp)
    }
    if (!await services.stopped(s.to)) throw Error('The target launcher has not confirmed a stop.')
    await confirmAuthority(s.from)
    files.restore('turn')
    if (s.to === codex) files.restore('codex')
    else files.releaseReturnReservations()
    s.restored = true
    save()
  }
  async function reportFailure() {
    if (!s.failure || s.failureReported) return
    const result = await post(s.to, 'failed', { reason: s.failure })
    // A conflict can also mean this swap is still active. Only the exact
    // terminal read makes a duplicate report harmless.
    view = await status(agent, s)
    if (!returned(view) || (!(result.ok && sameSwap(result.json, s, agent)) && result.status !== 409)) return
    s.failureReported = true
    save()
  }
  async function recover() {
    if (returned(view) && view.reason === 'no_answer') recordFailure(ctx, agent, s, save, 'no_answer')
    await reportFailure()
    if (!returned(view)) return
    if (view.reason === 'no_answer' && s.failure !== 'no_answer') {
      recordFailure(ctx, agent, s, save, 'no_answer')
      await reportFailure()
    }
    if ((s.touched && view.returned !== 'done') || await readBinding(agent) !== s.from) return
    // The failure POST can move the server from forward to return work in this sweep.
    if (ours().some(w => w.op === 'handover' || (w.op === 'start' && !w.back))) {
      const fresh = await poll(agent)
      if (!fresh.available) return
      work = fresh.work
    }
    const back = ours().find(w => w.engine === s.from && w.op === 'start' && w.back === true)
    if (back && (back.agentRoute !== identity.route || !ours().some(w => w.engine === s.to && w.op === 'stop'))) return
    if (!back && ours().length) return
    await restore()
    if (!await boundReady(s.from)) return
    // The authority read after a supervisor start can reveal a newer terminal reason.
    if (view.reason === 'no_answer' && s.failure !== 'no_answer') {
      recordFailure(ctx, agent, s, save, 'no_answer')
      await reportFailure()
      if (!s.failureReported || !await boundReady(s.from)) return
    }
    if (!s.failure || s.failureReported) finish(s.from)
  }
  async function complete() {
    if (!await boundReady(s.to)) return
    files.restore('turn')
    if (s.to === claude) files.restore('codex')
    await confirmAuthority(s.to)
    if (!await services.stopped(s.from) || !await liveGeneration(services, s.to))
      return waiting('Waiting for the bound target generation after workspace cleanup.')
    if (ownsJournal()) finish(s.to)
  }
  if (view.state === 'done') {
    if (bound !== s.to || (!['complete', 'answer'].includes(s.phase) && !s.legacy)) return
    await complete()
    return
  }
  if (returned(view) || s.failure) { await recover(); return }
  let reason = 'The handover could not be prepared.'
  try {
    if (view.state === 'handing_over') {
      if (bound !== s.from || s.phase !== 'handover' ||
          !ours().some(w => w.op === 'handover' && w.engine === s.from && w.to === s.to)) return
      const stamp = await services.stamp(s.from)
      if (!stamp || !await services.idle(s.from)) return
      await confirmBinding(agent, s.from)
      if (s.sourceStamp && !isDeepStrictEqual(s.sourceStamp, stamp)) throw Error(reason)
      s.sourceStamp = stamp
      s.handledUpTo = lastMark(agent, journal, s)
      if (s.handledUpTo === null) { reason = noMark; throw Error(reason) }
      const note = handoverNote(agent, s.from)
      s.note = note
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
        view = await status(agent, s)
        if (returned(view)) await recover()
        return
      }
      const fresh = await poll(agent)
      if (!fresh.available) return
      work = fresh.work
      bound = await readBinding(agent)
      view = await status(agent, s)
      if (returned(view)) { await recover(); return }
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
      reason = 'The conversation archive could not be reserved safely.'
      files.reserveArchives(s.to, s.id)
      reason = 'The previous engine could not stop safely.'
      if (await services.stopping?.(s.from)) return
      if (await services.running(s.from)) {
        await pause(s.from, s.sourceStamp)
      }
      if (!await services.stopped(s.from)) return
      s.phase = 'prepare'
      save()
    }
    if (['prepare', 'start'].includes(s.phase)) {
      // Stopping the source can take seconds. Reobserve the clock and binding
      // before staging files or launching from an intent left by a restart.
      view = await status(agent, s)
      if (returned(view)) { await recover(); return }
      if (view?.state !== 'starting' || !await services.stopped(s.from) || await readBinding(agent) !== s.to ||
          !sameWorkspace()) return
    }
    if (s.phase === 'prepare') {
      reason = 'The target workspace could not be prepared.'
      // The note the server has. The facts written while pausing move the mark only.
      const note = recoveryNote(agent, journal)
      if (!note || !isDeepStrictEqual(note, start.note)) throw Error(reason)
      prepareLaunch(agent, journal, files, note, save)
    }
    if (s.phase === 'start') {
      reason = 'The target engine could not start.'
      if (!await services.running(s.to)) {
        if (!await services.stopped(s.from) || !await services.stopped(s.to)) return
        const binding = await readBinding(agent)
        view = await status(agent, s)
        if (returned(view)) { await recover(); return }
        if (binding !== s.to || view?.state !== 'starting' || !ownsJournal()) return
        await startTarget(services, s, save)
      }
      if (services.ready && !await services.ready(s.to)) throw Error(reason)
      if (!s.launchAttempted) throw Error(reason)
      if (!await checkpointLaunch(ctx, agent, services, journal, save)) return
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
    // A stale receipt, a transient heartbeat or a replaced process has no
    // authority to report failure and turn the server binding back.
    if (!uuid(s.launchId) || (journal.lastLaunch && (journal.lastLaunch.engine !== s.to || journal.lastLaunch.launchId !== s.launchId)) ||
        !validGeneration(s.generation) || !await services.running(s.to) ||
        !isDeepStrictEqual(await services.generation(s.to, s.dispatchId ?? s.launchId), s.generation)) return
    let receipt
    try { receipt = jsonFile(signalPath(agent, s.to, 'answer')) } catch { return }
    if (receipt?.swapId === s.id && receipt.assistantId === agent.assistantId && receipt.engine === s.to &&
        receipt.sessionId === s.sessionId && receipt.completed === true &&
        (receipt.dispatchId === undefined
          ? receipt.launchId === (s.dispatchId ?? s.launchId)
          : receipt.dispatchId === s.dispatchId && receipt.launchId === s.generation.bootId) &&
        typeof receipt.turnId === 'string' && receipt.turnId.trim() && isDeepStrictEqual(receipt.generation, s.generation)) {
      if (await readBinding(agent) !== s.to || !ownsJournal() || !await services.ready(s.to) || !await services.stopped(s.from) ||
          !isDeepStrictEqual(await services.generation(s.to, s.dispatchId ?? s.launchId), s.generation) ||
          !isDeepStrictEqual(readEngineJournal(ctx, agent.stateDir), journal)) return
      s.phase = 'answer'
      save()
      const r = await post(s.to, 'answer')
      if (!r.ok || !sameSwap(r.json, s, agent) || r.json.state !== 'done') return
      s.phase = 'complete'
      save()
      await complete()
    }
  } catch (error) {
    if (error.journalChanged) throw error
    if (!['started', 'waiting', 'answer', 'complete'].includes(s.phase) && !returned(view)) {
      recordFailure(ctx, agent, s, save, reason)
      undoPartialPreparation()
      await recover()
    }
  }
}

// Before returning the agent lease, finish any stop admitted by this sweep.
// A failed POST or changed binding can interrupt a
// handover after the source exits. Only a confirmed pair of stops permits
// compensation. A lost lease or changed session belongs to the new owner.
async function withHandoff(ctx, agent, services, journal, work) {
  const identity = workspaceIdentity(ctx, agent)
  let stopped = null
  const recordStop = method => async (engine, ...args) => {
    stopped = { engine, id: journal.swap?.id }
    return services[method](engine, ...args)
  }
  const guarded = { ...services, pause: recordStop('pause'), stopUnselected: recordStop('stopUnselected'),
    adoptStoppedSource(engine) { stopped = { engine, id: journal.swap.id } } }
  try {
    return await work(guarded)
  } finally {
    if (stopped && identity && isDeepStrictEqual(identity, workspaceIdentity(ctx, agent)) &&
        await services.stopped(stopped.engine) && await services.stopped(other(stopped.engine))) {
      await services.resumeSource(stopped.engine, stopped.id)
    }
  }
}

function recoveryNote(agent, journal) {
  const swap = journal.swap
  // Unversioned records have no screened note digest. Recover the pinned
  // session with the same empty handover used when no facts are available.
  if (!swap.identity) return journal.schemaVersion === undefined ? { asked: '', done: '', open: '', files: [] } : null
  const matches = note => note && noteHash(note) === swap.noteHash
  if (swap.note) return matches(swap.note) ? swap.note : null
  // The previous journal pins both private copies. The source copy can
  // already be gone when a crash interrupts the preparation checkpoint.
  const source = jsonFile(signalPath(agent, swap.from, 'handover'))
  if (source?.swapId === swap.id && matches(source.note)) return source.note
  const rel = '.bgos-handover-' + swap.id + '.json'
  if (!journal.edits.some(e => e.group === 'turn' && e.kind === 'copy' && e.rel === rel)) return null
  const staged = jsonFile(join(swap.identity.cwd, rel))
  return matches(staged) ? staged : null
}

// Keep the Helper dispatch in the pending marker across OS restarts. A
// connector's boot UUID identifies one process launch within that dispatch.
async function checkpointLaunch(ctx, agent, services, journal, save) {
  const s = journal.swap
  const dispatchId = s.dispatchId ?? s.launchId
  if (!uuid(dispatchId) || journal.lastLaunch?.engine !== s.to || journal.lastLaunch.launchId !== s.launchId) return false
  const pending = () => jsonFile(signalPath(agent, s.to, 'pending'))
  const marker = pending()
  if (marker?.swapId !== s.id || marker.assistantId !== agent.assistantId || marker.engine !== s.to ||
      marker.sessionId !== s.sessionId || marker.launchId !== dispatchId) return false
  const current = await services.generation(s.to, dispatchId)
  if (!validGeneration(current) || !await services.ready(s.to)) return false
  if (s.launchId === current.bootId && isDeepStrictEqual(s.generation, current)) return true
  if (!await services.stopped(s.from) || await readBinding(agent) !== s.to ||
      !isDeepStrictEqual(await services.generation(s.to, dispatchId), current) || !isDeepStrictEqual(pending(), marker) ||
      !isDeepStrictEqual(readEngineJournal(ctx, agent.stateDir), journal)) return false
  s.dispatchId = dispatchId
  s.launchId = current.bootId
  s.generation = current
  journal.lastLaunch = { engine: s.to, launchId: current.bootId }
  save()
  return true
}

// Restore service availability before contacting the old swap endpoint. Protocol
// acknowledgements and cleanup can resume separately with terminal authority.
async function reconcileActive(ctx, agent, services, journal, save, selected) {
  const swap = journal.swap
  if (!selected || !swap || !uuid(swap.id) || ![claude, codex].includes(swap.from) || swap.to !== other(swap.from)) return
  const identity = workspaceIdentity(ctx, agent)
  const ownsWorkspace = () => {
    const current = localSides(ctx, agent)
    return current && identity && isDeepStrictEqual(workspaceIdentity(ctx, current), identity) &&
      swap.sessionId === identity.sessionId && (!swap.identity || isDeepStrictEqual(swap.identity, identity)) &&
      (!journal.workspace || isDeepStrictEqual(journal.workspace, identity))
  }
  if (!ownsWorkspace()) return
  const opposite = other(selected)
  const running = await services.running(opposite)
  const selectedRunning = await services.running(selected)
  if (selectedRunning && !running) {
    // A manager restart needs a new ready checkpoint even if the preceding
    // Helper already recorded its predecessor under the same dispatch.
    if (selected === swap.to && swap.launchAttempted) await checkpointLaunch(ctx, agent, services, journal, save)
    return
  }
  if (await services.stopping?.(selected) || await services.stopping?.(opposite)) return

  const preparing = !selectedRunning && selected === swap.to && ['handover', 'prepare'].includes(swap.phase)
  let files, note
  if (preparing) {
    note = recoveryNote(agent, journal)
    if (!note || !await services.stopped(selected)) return
    await confirmBinding(agent, selected)
    if (!ownsWorkspace()) return
    files = workspaceChanges({ ...agent, cwd: identity.cwd }, journal, save)
    if (!running && await services.stopped(opposite)) services.adoptStoppedSource(opposite)
    if (!swap.touched) { swap.touched = true; save() }
    try { files.reserveArchives(selected, swap.id) } catch (error) {
      recordFailure(ctx, agent, swap, save, 'The conversation archive could not be reserved safely.')
      throw error
    }
  } else if (!selectedRunning && selected === codex && jsonFile(join(agent.codexHome, 'agent.json'))?.workdir !== identity.cwd) return

  if (running) {
    await confirmBinding(agent, selected)
    if (!ownsWorkspace()) return
    await services.stopUnselected(opposite)
  }
  if (selectedRunning) return true
  if (!await services.stopped(opposite) || !await services.stopped(selected)) return
  if (selected === swap.to && swap.touched) services.adoptStoppedSource(opposite)
  await confirmBinding(agent, selected)
  if (!ownsWorkspace()) return
  if (preparing) {
    swap.phase = 'prepare'
    save()
    try { prepareLaunch(agent, journal, files, note, save) } catch (error) {
      recordFailure(ctx, agent, swap, save, 'The target workspace could not be prepared.')
      throw error
    }
  }
  if (selected === swap.to && swap.phase === 'start') {
    try { await startTarget(services, swap, save) } catch (error) {
      if (!error.journalChanged) recordFailure(ctx, agent, swap, save, 'The target engine could not start.')
      throw error
    }
  } else await services.start(selected, swap.id)
  if (selected === swap.to) await checkpointLaunch(ctx, agent, services, journal, save)
  return true
}

// The final pre-start response is a snapshot. Read both pairings again after
// dispatch. Only a positive opposite binding authorizes stopping this service.
async function checkDispatched(ctx, agent, services, engine) {
  const selected = await readBinding(agent)
  if (selected === engine) return
  if (selected === other(engine)) {
    ctx.verifyLease?.()
    await services.stopUnselected(engine)
  }
  throw Object.assign(Error('The server binding changed or could not be confirmed after dispatch.'), { launchUncertain: true })
}

// Supervision calls this with the same agent lock used by discovery. Keeping
// the comparison in the command adapter covers service registration read-backs.
function guardedServices(ctx, row, agent, journal, verifyBinding = null) {
  async function verifyEngineStart(engine) {
    ctx.supervisorLock.verify()
    if (verifyBinding) await verifyBinding()
    else if (engine && agent.clients) await confirmBinding(agent, engine)
    ctx.verifyLease?.()
    if (!isDeepStrictEqual(readEngineJournal(ctx, row.stateDir), journal))
      throw Object.assign(Error('The engine binding changed before the start.'), { journalChanged: true })
  }
  function recordLaunch(engine) {
    ctx.supervisorLock.verify()
    ctx.verifyLease?.()
    if (!isDeepStrictEqual(readEngineJournal(ctx, row.stateDir), journal))
      throw Object.assign(Error('The engine journal changed before dispatch.'), { journalChanged: true })
    const launchId = randomUUID()
    journal.lastLaunch = { engine, launchId }
    const swap = journal.swap
    if (engine === swap?.to) {
      swap.dispatchId = launchId
      swap.launchId = launchId
      swap.launchAttempted = true
      delete swap.generation
    }
    privateWrite(join(row.stateDir, 'engine-swap.json'), JSON.stringify(journal), 0o600, ctx.verifyLease, false, true)
    if (engine === swap?.to) {
      privateWrite(signalPath(agent, engine, 'pending'), JSON.stringify({ swapId: swap.id,
        assistantId: agent.assistantId, engine, sessionId: swap.sessionId, launchId,
        handledUpTo: swap.handledUpTo ?? null, awaySince: journal.left?.[engine] ?? null }), 0o600, ctx.verifyLease, false, true)
    }
    return launchId
  }
  const afterEngineDispatch = engine => agent.clients && checkDispatched(ctx, agent, services, engine)
  async function verifyEngineStop(engine) {
    ctx.supervisorLock.verify()
    if (agent.clients) await confirmBinding(agent, other(engine))
    ctx.verifyLease?.()
  }
  const services = (ctx.engineServices ?? engineServices)({ ...ctx, verifyEngineStart, verifyEngineStop, afterEngineDispatch }, row, agent)
  const resumeSource = async (engine, id) => {
    const verify = () => {
      ctx.verifyLease?.()
      if (!isDeepStrictEqual(readEngineJournal(ctx, row.stateDir), journal)) throw Error('The engine journal changed during handover.')
    }
    verify()
    // The source may temporarily be unbound. The server alone routes replies.
    const fallback = (ctx.engineServices ?? engineServices)({ ...ctx, verifyEngineStart: verify }, row, agent)
    await fallback.start(engine, id, recordLaunch(engine))
  }
  return { ...services, resumeSource, recordLaunch, async start(engine, swapId) {
    await verifyEngineStart(engine)
    await services.start(engine, swapId, recordLaunch(engine))
    if (ctx.engineServices) await afterEngineDispatch(engine)
  } }
}

// Called by ordinary keep-alive, under its lease and only with owner consent.
// A first discovery can be interrupted before either pairing has answered.
export async function superviseBoundEngine(ctx, row, journal) {
  if (!ctx.supervisorLock) return { reason: 'Waiting for the Helper that holds the machine lock.' }
  ctx.supervisorLock.verify()
  const online = engineSwapEnabled(ctx.env)
  const agent = localSides(ctx, { ...row, cwd: row.cwd || journal.workspace?.cwd }, online && !!ctx.swapClient)
  if (!agent) return { reason: 'Waiting for the original agent pairings.' }
  const verifyBinding = () => online ? confirmBinding(agent, journal.engine) : undefined
  const services = guardedServices(ctx, row, agent, journal, verifyBinding)
  const afterDispatch = () => online && checkDispatched(ctx, agent, services, journal.engine)
  if (journal.discovering) {
    if (engineSwapEnabled(ctx.env) || !await services.stopped(codex)) return { reason: journalReason(journal) }
    // With the alternative supervisor positively stopped, ordinary Claude
    // installation is safe again. A new discovery must take this same lock.
    if (!isDeepStrictEqual(readEngineJournal(ctx, row.stateDir), journal)) return { reason: 'The engine binding changed during discovery.' }
    ctx.verifyLease?.()
    unlinkSync(join(row.stateDir, 'engine-swap.json'))
    return null
  }
  const engine = journal.engine
  if (![codex, claude].includes(engine) || journal.swap || journal.recovery || journal.schemaVersion !== schemaVersion)
    return { reason: journalReason(journal) || 'Waiting for engine swap recovery.' }
  const current = workspaceIdentity(ctx, agent)
  if (!current || (journal.workspace && !isDeepStrictEqual(current, journal.workspace)) ||
      (engine === codex && jsonFile(join(agent.codexHome, 'agent.json'))?.workdir !== current.cwd))
    return { reason: 'Waiting for the original engine workspace and session.' }
  const opposite = other(engine)
  const waiting = reason => ({ state: 'waiting_idle', engine, reason })
  const oppositeStopped = async () => await services.stopped(opposite) ||
    (opposite === claude && !await services.running(claude) && await services.missingClaudeRegistration?.())
  ctx.verifyLease?.()
  if (!online) {
    services.retireStartup?.(opposite)
  }
  if (await services.stopping?.(engine) || await services.stopping?.(opposite) || !await oppositeStopped())
    return waiting('Waiting for a confirmed stop of ' + opposite + ' before supervising ' + engine + '.')
  if (await services.running(engine)) {
    if (engine === claude) return { ordinaryStart: {
      verifySelection: verifyBinding, afterDispatch, recordLaunch: () => services.recordLaunch(engine),
    } }
    return await services.ready(engine) ? { state: 'supervised', engine } : waiting('Waiting for a ready ' + engine + ' generation.')
  }
  await verifyBinding()
  const repairOrStart = async () => {
    const missingRegistration = engine === claude ? services.missingClaudeRegistration : services.missingCodexRegistration
    if (await missingRegistration?.()) {
      const verifySelection = async () => {
        if (await services.stopping?.(claude) || await services.stopping?.(codex) ||
            !await oppositeStopped() || await services.running(engine))
          throw Error('The bound engine registration changed before repair.')
        await verifyBinding()
        if (!isDeepStrictEqual(readEngineJournal(ctx, row.stateDir), journal)) throw Error('The engine journal changed before repair.')
        ctx.verifyLease?.()
      }
      const verifyInstall = async () => {
        if (!await missingRegistration()) throw Error('The bound engine registration is no longer absent.')
        await verifySelection()
      }
      if (engine === claude) return { verifyInstall, verifySelection, afterDispatch, recordLaunch: () => services.recordLaunch(engine) }
      return { verifyInstall, installCodex: async () => {
        await verifyInstall()
        services.recordLaunch(engine)
        await services.installCodexRegistration(verifyInstall, verifySelection)
        if (ctx.engineServices) await afterDispatch()
      } }
    } else if (await services.stopped(engine)) await services.start(engine, journal.settled.at(-1) ?? null)
    else {
      if (!await services.wakeIdleJob?.(engine, () => services.recordLaunch(engine))) return waiting('Waiting for the pending ' + engine + ' service start.')
      if (ctx.engineServices) await afterDispatch()
    }
    return await services.running(engine) && await services.ready(engine)
      ? { state: 'restarted', engine } : waiting('Waiting for a ready ' + engine + ' generation.')
  }
  return services.withRestoredStartup ? services.withRestoredStartup(engine, repairOrStart) : repairOrStart()
}

export async function runEngineSwaps(ctx, inventory, waits = new Map(), ordinaryStarts = new Map()) {
  return withSupervisorLock(ctx, supervisorLock => discoverEngines({ ...ctx, supervisorLock }, inventory, waits, ordinaryStarts),
    () => {
      for (const row of inventory) waits.set(row.assistantId, 'Another Helper holds the machine lock.')
      return new Set(inventory.map(row => row.assistantId))
    })
}

async function discoverEngines(ctx, inventory, waits, ordinaryStarts) {
  const held = new Set()
  for (const row of inventory) {
    const key = row.stateDir, path = join(key, 'engine-swap.json')
    let release
    try {
      const agent = engineSwapEnabled(ctx.env) && ctx.swapClient ? localSides(ctx, row, true) : null
      if (!agent && !ctx.fs.exists(key)) continue
      release = await lockEngineSwap(ctx, key)
      if (!release) {
        held.add(row.assistantId)
        waits.set(row.assistantId, lockWait)
        continue
      }
      const existing = readEngineJournal(ctx, key)
      if (existing?.engine === codex || journalReason(existing)) held.add(row.assistantId)
      if (!agent) continue
      const journal = existing ?? { schemaVersion, engine: null, swap: null, edits: [], settled: [], discovering: true }
      const save = () => privateWrite(path, JSON.stringify(journal), 0o600, release.verify, false, true)
      if (!existing) save()
      const binding = await readBindingState(agent)
      const bound = binding?.engine ?? null
      if (bound === codex || journal.engine === codex || journal.swap || journal.discovering) held.add(row.assistantId)
      if (!bound && !journal.swap) continue
      release.verify?.()
      const services = guardedServices({ ...ctx, verifyLease: release.verify }, row, agent, journal)
      ordinaryStarts.set(row.assistantId, {
        verifySelection: () => confirmBinding(agent, claude),
        afterDispatch: () => checkDispatched(ctx, agent, services, claude),
      })
      const identity = bound && workspaceIdentity(ctx, agent)
      const sameWorkspace = identity && (!journal.workspace || isDeepStrictEqual(identity, journal.workspace)) &&
        (!journal.swap?.identity || isDeepStrictEqual(identity, journal.swap.identity))
      if (sameWorkspace && journal.schemaVersion === schemaVersion) {
        const opposite = other(bound)
        if (!journal.swap && (await services.running(opposite) || await services.loadedUnselected?.(opposite))) {
          await confirmBinding(agent, bound)
          await services.stopUnselected(opposite)
        }
        services.retireStartup?.(opposite)
      }
      if (journal.discovering && bound) {
        if (bound === claude && !await services.stopped(codex)) continue
        delete journal.discovering
        if (bound === claude) { release.verify?.(); unlinkSync(path) }
      }
      if (sameWorkspace && journal.swap && (journal.schemaVersion === schemaVersion || journal.schemaVersion === undefined)) {
        try {
          const repaired = await withHandoff(ctx, agent, services, journal,
            guarded => reconcileActive(ctx, agent, guarded, journal, save, bound))
          // A later sweep handles protocol acknowledgements and settlement.
          if (repaired) {
            if (!await liveGeneration(services, bound))
              waits.set(row.assistantId, 'Waiting for a ready ' + bound + ' generation with ' + other(bound) + ' stopped.')
            continue
          }
        } catch (error) {
          // A recorded failure still needs its protocol report and partial edit
          // cleanup even if retrying the selected service failed again.
          if (!journal.swap.failure || error.journalChanged) throw error
          release.verify?.()
        }
      }
      if (!await upgrade(ctx, agent, journal, binding, services, save)) continue
      if (!journal.swap && bound === journal.engine && journal.recovery === bindingWait) {
        delete journal.recovery
        save()
      }
      if (!journal.swap && bound !== journal.engine) {
        if (bound === codex || (journal.engine === codex && sameWorkspace)) {
          journal.engine = bound
          save()
        } else if (journal.engine === codex && journal.recovery !== bindingWait) {
          journal.recovery = bindingWait
          save()
        }
      }
      // Kept for the day its facts cannot be read. An agent that never moved has no journal to keep it in.
      const mark = !journal.swap && bound && bound === journal.engine ? handoverMark(agent, bound) : null
      if (mark && mark !== journal.mark) {
        journal.mark = mark
        save()
      }
      const current = await poll(agent)
      if (current.work.length || journal.swap) {
        await withHandoff(ctx, agent, services, journal,
          guarded => advance(ctx, agent, guarded, journal, save, current.work, bound))
        if (sameWorkspace) {
          const selected = await readBinding(agent)
          if (selected) services.retireStartup?.(other(selected))
        }
      }
      if (journal.engine === codex || journal.swap) held.add(row.assistantId)
      else held.delete(row.assistantId)
    } catch (error) {
      held.add(row.assistantId)
      waits.set(row.assistantId, 'The Helper could not confirm the engine binding. Discovery will retry.')
    } finally {
      await release?.()
    }
    if (!waits.get(row.assistantId)) await ctx.keepOnline?.()
  }
  return held
}
