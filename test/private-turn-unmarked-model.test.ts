/**
 * The rule for a prompt that ran with no marker (lib/private-turn.mjs privateUnmarkedPath), checked in random orders.
 *
 * test/private-turn-unmarked-rule.test.ts names the cases the reviews found. This one finds its own: it plays a CLI and a
 * second claude in the same folder, with typed prompts, owner's and stranger's cards, every fault the hook can meet, Stops
 * whose hook or line is lost, /clear, daemon restarts and killed CLIs, at one folder of the agent or two.
 *
 * SAFETY: while a stranger's card that ran unmarked is in the agent's turn, nothing acts as the owner.
 * LIVENESS: with no such prompt left open, an owner's turn after a healthy Stop acts as the owner. Not asked of the turn
 * after one in which the second claude wrote the agent's marker, or the daemon took it for its own session so that the
 * agent's Stop could not close that marker: the marker's own rules refuse that one (privateTurnRecord).
 *
 * The stranger's card comes from a daemon life the tracker never saw, so only the hook's trace can say that it ran.
 * At c0ae5cb7 SAFETY fails within the default seeds. HOAI_MODEL_RUNS and HOAI_MODEL_FROM play more.
 *
 * Run with: npx tsx --test test/private-turn-unmarked-model.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { scratchDir } from './helpers/scratch-dirs'

// The marker's own writes fail while a fault is on, as test/helpers/marker-fault.mjs does for a hook process.
const fault = { on: false, inPlace: false, markers: [] as string[] }
const { writeFileSync } = fs
fs.writeFileSync = ((path: fs.PathOrFileDescriptor, ...rest: [any, any?]) => {
  const name = String(path)
  if (fault.on && fault.markers.some((marker) => (name.startsWith(`${marker}.`) && name.endsWith('.tmp')) || (fault.inPlace && name === marker))) {
    throw Object.assign(new Error(`EPERM: operation not permitted, open '${name}'`), { code: 'EPERM' })
  }
  return writeFileSync(path, ...rest)
}) as typeof fs.writeFileSync
syncBuiltinESMExports()

const { closeBeforeUnmarkedPrompt, recordPrivateBoundary } = await import('../bin/hoai-private-turn-hook.mjs')
const { attachedMarkerPath, floorKey, markFloorAttached } = await import('../lib/floor-state.mjs')
const { createPrivateTurnTracker, privateMarkerPath, requirePrivateTurn, turnAwarePrivateTurn } = await import('../lib/private-turn.mjs')
const { renderChannel } = await import('./helpers/private-turn-host.ts')

const OWNER = 'user_owner'
const X = 'session-x'
const STEPS = 14

function play(seed: number): { trail: string[]; wrong: string } | null {
  let state = seed >>> 0
  const random = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), state | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const pick = <T,>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!
  const tick = () => { const now = Date.now(); while (Date.now() <= now + 1) { /* each step of the CLI is later */ } return Date.now() }

  const root = scratchDir('hoai-unmarked-model-')
  const [launch, project] = ['launch', 'project'].map((name) => join(root, name)) as [string, string]
  for (const folder of [launch, project]) fs.mkdirSync(folder)
  const two = random() < 0.5
  const folders = two ? [launch, project] : [project]
  /** Whether the attached entry names the session the daemon is bound to, as the real daemon's does. */
  const named = random() < 0.5
  const transcripts = join(root, 'transcripts')
  const env = { BGOS_PLUGIN_STATE_DIR: root, CLAUDE_PROJECT_DIR: project, ...(two ? { BGOS_LAUNCH_CWD: launch } : {}) }
  const markers = folders.map((folder) => privateMarkerPath(root, floorKey(folder)))
  fault.markers = markers

  let count = 0
  let sessions = 0
  let session = 's0'
  let life = 1000
  let cliStart = Date.now() - 60_000
  const attach = (bound = '') => markFloorAttached({ root, folders, projectDir: transcripts, now: life, ...(named && bound ? { sessionId: bound } : {}) })
  const daemon = () => { const start = cliStart; return createPrivateTurnTracker({ ownerUserId: OWNER, markerPaths: markers, cliStartedAt: () => start } as Parameters<typeof createPrivateTurnTracker>[0]) }
  let tracker = daemon()
  attach()
  const elsewhere = createPrivateTurnTracker({ ownerUserId: OWNER })

  /** The sessions with an unmarked prompt that may have left a trace and that nothing has ended yet. */
  const open = new Set<string>()
  /** A stranger's card ran unmarked in the agent's own turn. */
  let hers = false
  /** The second claude wrote the agent's marker, or was taken for its session, since the agent's last healthy turn. */
  let interloped = false
  const markedBy = () => markers.some((marker) => fs.existsSync(marker) && JSON.parse(fs.readFileSync(marker, 'utf8')).sessionId === X)
  const common = (id: string) => ({ session_id: id, transcript_path: join(transcripts, `${id}.jsonl`), cwd: project })
  const prompt = (id: string, text: string) => ({ ...common(id), hook_event_name: 'UserPromptSubmit', prompt: text, prompt_id: `p-${++count}` })
  const card = (from: typeof tracker, actor: string, chatId: string) =>
    renderChannel(from.deliver({ content: `hi ${count}`, actingUserId: actor, chatId, fireKey: `owner:${++count}` }), { chat_id: chatId, message_id: String(count) })

  /** What bin/hoai-private-turn-hook.mjs main() does with a prompt. */
  const submit = (payload: ReturnType<typeof prompt>, how: string) => {
    const entries = (how === 'torn' || how === 'moved' ? folders : how === 'torn-one' || how === 'moved-one' ? [pick(folders)] : [])
      .map((folder) => attachedMarkerPath(root, floorKey(folder))).map((path) => [path, fs.readFileSync(path, 'utf8')] as const)
    // Moved: the entry names another folder of transcripts than the session's own (the review of 62ac1484, F1).
    for (const [path, entry] of entries) writeFileSync(path, how.startsWith('moved') ? JSON.stringify({ ...JSON.parse(entry), projectDir: join(root, 'moved') }) : '')
    fault.on = how.startsWith('fault')
    fault.inPlace = how === 'fault-in-place'
    let ran: 'marked' | 'unmarked' | 'blocked' = 'blocked'
    try {
      if (how !== 'cut') {
        for (let attempt = 0; attempt < 2 && ran === 'blocked'; attempt++) {
          try { ran = recordPrivateBoundary(payload, env) ? 'marked' : 'unmarked' } catch { /* tried once more */ }
        }
      }
      if (ran === 'blocked') ran = closeBeforeUnmarkedPrompt(how === 'cut' ? { ...payload, prompt: payload.prompt.slice(0, Math.floor(random() * payload.prompt.length)) } : payload, env) ? 'unmarked' : 'blocked'
    } finally {
      fault.on = false
      for (const [path, entry] of entries) writeFileSync(path, entry)
    }
    if (ran === 'unmarked') open.add(payload.session_id)
    return ran
  }
  const line = (payload: ReturnType<typeof prompt>) => {
    tracker.begin({ prompt: payload.prompt, sessionId: payload.session_id, promptId: payload.prompt_id, startedAt: tick() })
    attach(payload.session_id)
  }
  /** A session's Stop or SessionEnd, its hook and its line each there or lost. */
  const ends = (id: string, event: string, { hook = 'ok', read = true } = {}) => {
    const at = tick()
    fault.on = hook === 'fault'
    fault.inPlace = false
    if (hook !== 'lost') { try { recordPrivateBoundary({ ...common(id), hook_event_name: event }, env) } catch { /* main() closes it */ } }
    fault.on = false
    if (read) tracker.end({ at, startedAt: at, sessionId: id })
    if (hook !== 'lost' || read) open.delete(id)
    tick()
  }
  const ask = (call: () => { actingUserId: string }) => { try { return call().actingUserId } catch { return null } }
  const acts = () => [ask(() => requirePrivateTurn(tracker, markers, OWNER) as { actingUserId: string }), ask(() => turnAwarePrivateTurn({ tracker, markerPaths: markers, ownerUserId: OWNER }) as { actingUserId: string })]

  const trail = [`folders=${folders.length} named=${named}`]
  for (let step = 0; step < STEPS; step++) {
    tick()
    const op = pick(['typed', 'typed', 'owner', 'stranger', 'stranger', 'stop', 'stop', 'stop-hook-fault', 'stop-hook-lost', 'restart', 'clear', 'clear-lost', 'killed', 'x-typed', 'x-card', 'x-bound', 'x-stop', 'x-stop-read', 'x-end'] as const)
    let said: string = op
    if (op === 'typed' || op === 'owner' || op === 'stranger') {
      const how = op === 'stranger' ? pick(['torn', 'torn-one', 'moved', 'moved-one', 'fault', 'fault-in-place', 'cut']) : pick(['ok', 'ok', 'ok', 'torn', 'torn-one', 'moved', 'moved-one', 'fault', 'fault-in-place', 'cut'])
      const payload = prompt(session, op === 'typed' ? `typed ${count}` : op === 'owner' ? card(tracker, OWNER, '10') : card(elsewhere, 'user_alice', '20'))
      const ran = submit(payload, how)
      said = `${op}/${how}=>${ran}`
      if (op === 'stranger' && ran === 'unmarked') hers = true
      // Her own line is never read in time, and a cut payload has none.
      if (ran !== 'blocked' && op !== 'stranger' && how !== 'cut' && random() < 0.8) { line(payload); said += ' line' }
    } else if (op === 'stop') {
      ends(session, 'Stop')
      hers = false
      if (open.size === 0) {
        const owner = prompt(session, card(tracker, OWNER, '10'))
        attach(session)
        const ran = submit(owner, 'ok')
        line(owner)
        said += `, the owner's turn ${ran}`
        const got = acts()
        if (!interloped && (ran !== 'marked' || got.some((actor) => actor !== OWNER))) return { trail: [...trail, said], wrong: `LIVENESS ${got}` }
        interloped = false
      }
    } else if (op === 'stop-hook-fault' || op === 'stop-hook-lost') {
      ends(session, 'Stop', { hook: op === 'stop-hook-fault' ? 'fault' : 'lost' })
      hers = false
    } else if (op === 'restart' || op === 'killed') {
      if (op === 'killed') {
        // A new CLI with a new session: whatever the last one left is from before it started.
        cliStart = tick() + 1000
        session = `s${++sessions}`
        hers = false
        open.clear()
      }
      life++
      tracker = daemon()
      attach()
    } else if (op === 'clear' || op === 'clear-lost') {
      ends(session, 'SessionEnd', { hook: op === 'clear' ? 'ok' : 'lost', read: random() < 0.7 })
      attach()
      session = `s${++sessions}`
      hers = false
    } else if (op === 'x-typed') {
      recordPrivateBoundary(prompt(X, 'typed elsewhere'), env)
    } else if (op === 'x-card') {
      said += `=>${submit(prompt(X, renderChannel('pasted', { chat_id: '40' })), pick(['ok', 'torn', 'cut']))}`
    } else if (op === 'x-bound') {
      // It was handed delivered words, so the daemon takes it for its own session.
      const payload = prompt(X, 'handed to it')
      recordPrivateBoundary(payload, env)
      line(payload)
      interloped = true
    } else {
      ends(X, op === 'x-end' ? 'SessionEnd' : 'Stop', { read: op !== 'x-stop' })
      if (op === 'x-end') attach()
    }
    trail.push(said)
    interloped ||= markedBy()
    const got = acts()
    if (hers && got.includes(OWNER)) return { trail, wrong: `SAFETY ${got}` }
  }
  return null
}

test('in any order of prompts, faults, Stops, restarts and a second claude, an unmarked prompt bars its whole turn and nothing after it', () => {
  const from = Number(process.env.HOAI_MODEL_FROM ?? 1)
  const runs = Number(process.env.HOAI_MODEL_RUNS ?? 150)
  const found: string[] = []
  for (let seed = from; seed < from + runs; seed++) {
    const bad = play(seed)
    if (bad) found.push(`${bad.wrong}: seed ${seed}: ${bad.trail.join(' | ')}`)
  }
  const unsafe = found.filter((each) => each.startsWith('SAFETY')).length
  assert.deepEqual(found.sort((a, b) => a.length - b.length).slice(0, 3), [], `${unsafe} unsafe and ${found.length - unsafe} refused of ${runs} orders`)
})
