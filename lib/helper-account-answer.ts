import { join, relative, resolve } from 'node:path'
import { isSessionIdLike } from '../bin/hoai-core.mjs'
import { writeTextAtomic } from './agent-state.js'
import { ACCOUNT_ANSWER_FILE, profileDirectory, readAccountRegistry } from './helper-accounts.mjs'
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

  // The child inherits the launch pin before the watcher can verify a copy. Consult
  // the completed move when the turn ends, including for a prompt spooled during boot.
  function sessionOfMove(): string {
    try {
      const target = readAccountRegistry(opts.home)?.targets[restart.assistantId]
      if (target?.rpcId === restart.rpcId && target.choice === restart.accountId &&
          target.switchedAt === restart.switchedAt && !target.transition && target.status === 'back_online' &&
          isSessionIdLike(target.pin)) return target.pin
    } catch { /* Only the launch pin is known. */ }
    return restart.sessionId
  }
  const file = join(opts.stateDir, ACCOUNT_ANSWER_FILE)
  const prior = readPrivateJson(file, 1024)
  let firstAt = Infinity
  if (prior?.rpcId === restart.rpcId && prior.accountId === restart.accountId &&
      prior.switchedAt === restart.switchedAt && typeof prior.at === 'string' && Date.parse(prior.at) >= restart.launchedAt) {
    firstAt = Date.parse(prior.at)
  }
  let writtenAt = firstAt

  // The forwarders are asynchronous. Match by prompt ID even if Stop spools
  // first, or the next prompt is already open. Bound unmatched failed turns.
  const pending = new Map<string, { begin?: number; end?: number }>()
  return (payload, at) => {
    if (at !== undefined && at >= restart.launchedAt && at <= firstAt && Number.isFinite(new Date(at).getTime())) {
      const event = payload.hook_event_name
      // Finding F5: hooks/hooks.json forwards no StopFailure (its manifest guard keeps that event
      // unregistered), so none is read here. A turn that failed at the API is refused because no
      // Stop fires for it: its prompt stays unmatched, bounded below, and is never an answer.
      if (event !== 'UserPromptSubmit' && event !== 'Stop') return
      const { session_id: session, prompt_id: prompt } = payload
      if (typeof prompt !== 'string' || !prompt || payload.agent_id ||
          typeof session !== 'string' || !isSessionIdLike(session) || typeof payload.transcript_path !== 'string' ||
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
        if (turn.end >= turn.begin && session === sessionOfMove()) firstAt = Math.min(firstAt, turn.end)
        pending.delete(id)
      }
      if (pending.size > 32) pending.delete(pending.keys().next().value!)
    }
    if (firstAt < writtenAt) {
      const { rpcId, accountId, switchedAt } = restart
      const receipt = { rpcId, accountId, switchedAt, at: new Date(firstAt).toISOString() }
      if (writeTextAtomic(file, JSON.stringify(receipt))) writtenAt = firstAt
    }
  }
}
