import { join, relative, resolve } from 'node:path'
import { isSessionIdLike } from '../bin/hoai-core.mjs'
import { writeTextAtomic } from './agent-state.js'
import { ACCOUNT_ANSWER_FILE, forkedFromPin, profileDirectory, readAccountRegistry } from './helper-accounts.mjs'
import { readPrivateJson } from './private-turn.mjs'

type Restart = {
  rpcId: string
  accountId: string
  assistantId: number
  sessionId: string
  switchedAt: number
  launchedAt: number
}
type RecordHook = (payload: Record<string, unknown>, at: number | undefined) => void

/** The pairing lock holder receives admitted hook events. Match both ends of one
 * prompt to the pinned transcript in this child's actual account folder. The two
 * profiles can hard-link that file, so the path carried by the hook matters. */
export function createHelperAnswerRecorder(opts: {
  env: NodeJS.ProcessEnv
  home: string
  assistantId: number | string
  stateDir: string
  projectDir: string
  cwd: string
}): RecordHook {
  const ignore = () => {}
  const raw = opts.env.HOAI_HELPER_ACCOUNT_RESTART
  if (!raw || !opts.env.CLAUDE_CONFIG_DIR) return ignore
  let restart: Restart
  try {
    restart = JSON.parse(raw)
    if (restart.assistantId !== Number(opts.assistantId) || !Number.isSafeInteger(restart.switchedAt) ||
        !Number.isSafeInteger(restart.launchedAt) || restart.switchedAt > restart.launchedAt ||
        !isSessionIdLike(restart.sessionId) || !isSessionIdLike(restart.rpcId) ||
        relative(profileDirectory(opts.home, restart.accountId), opts.env.CLAUDE_CONFIG_DIR) !== '') return ignore
  } catch { return ignore }

  // A whole turn may finish before the watcher verifies a copy. Keep first stops
  // separately until it can select the verified pin. Stay within the 1 KiB receipt.
  const first = new Map<string, number>()
  const remember = (session: string, end: number) => {
    if (end >= (first.get(session) ?? Infinity)) return false
    if (!first.has(session) && first.size >= 8) {
      // While verification runs, reserve room for the launch pin or its
      // proven copy. The watcher still reports only the pin it verifies.
      try {
        const target = readAccountRegistry(opts.home)?.targets[restart.assistantId]
        if (!target || target.rpcId !== restart.rpcId || target.choice !== restart.accountId ||
            target.switchedAt !== restart.switchedAt) return false
        const move = target.transition
        if (move) {
          if (move.rollback || move.pin !== restart.sessionId || move.desired !== restart.accountId) return false
          if (session !== move.pin && !forkedFromPin(profileDirectory(opts.home, restart.accountId), session, move.pin, opts.cwd)) return false
        } else if (target.pin !== session) return false
      } catch { return false }
      // A proven fork may answer and then yield the channel back to the
      // original pin. Keep both candidates until the watcher verifies one.
      for (const id of first.keys()) {
        if (id === restart.sessionId) continue
        first.delete(id)
        break
      }
    }
    first.set(session, end)
    return true
  }
  const file = join(opts.stateDir, ACCOUNT_ANSWER_FILE)
  const prior = readPrivateJson(file, 1024)
  if (prior?.rpcId === restart.rpcId && prior.accountId === restart.accountId &&
      prior.switchedAt === restart.switchedAt) {
    if (typeof prior.at === 'string' && Date.parse(prior.at) >= restart.launchedAt) return ignore
    for (const [session, end] of Object.entries(prior.firstBySession ?? {})) {
      if (session.length === 36 && isSessionIdLike(session) && typeof end === 'number' && end >= restart.launchedAt)
        remember(session, end)
    }
  }
  let dirty = false

  // The forwarders are asynchronous. Match by prompt ID even if Stop spools
  // first, or the next prompt is already open. Bound unmatched failed turns.
  const pending = new Map<string, { begin?: number; end?: number }>()
  return (payload, at) => {
    const { session_id: session, prompt_id: prompt } = payload
    if (typeof session === 'string' && at !== undefined && at >= restart.launchedAt &&
        at <= (first.get(session) ?? Infinity) && Number.isFinite(new Date(at).getTime())) {
      const event = payload.hook_event_name
      // Finding F5: hooks/hooks.json forwards no StopFailure (its manifest guard keeps that event
      // unregistered), so none is read here. A turn that failed at the API is refused because no
      // Stop fires for it: its prompt stays unmatched, bounded below, and is never an answer.
      if (event !== 'UserPromptSubmit' && event !== 'Stop') return
      if (typeof prompt !== 'string' || !prompt || payload.agent_id ||
          session.length !== 36 || !isSessionIdLike(session) || typeof payload.transcript_path !== 'string' ||
          relative(join(opts.projectDir, session + '.jsonl'), resolve(opts.cwd, payload.transcript_path)) !== '') return
      const id = session + ':' + prompt
      if (payload.error || payload.is_interrupt) {
        pending.delete(id)
        return
      }
      const turn = pending.get(id) ?? {}
      if (event === 'UserPromptSubmit') turn.begin = at
      else turn.end = at
      pending.set(id, turn)
      if (turn.begin !== undefined && turn.end !== undefined) {
        if (turn.end >= turn.begin && remember(session, turn.end)) dirty = true
        pending.delete(id)
      }
      if (pending.size > 32) pending.delete(pending.keys().next().value!)
    }
    if (dirty) {
      const { rpcId, accountId, switchedAt } = restart
      const receipt = { rpcId, accountId, switchedAt, firstBySession: Object.fromEntries(first) }
      if (writeTextAtomic(file, JSON.stringify(receipt))) dirty = false
    }
  }
}
