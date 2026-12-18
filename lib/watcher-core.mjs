/**
 * watcher-core: the per-machine watcher daemon loop (design 1.5, 2.2, 7.x).
 *
 * One process per machine, installed OUT of the plugin folder
 * (~/.bgos-agent/watcher/, lib/watcher-bundle.mjs) and kept alive by an OS
 * service (lib/watcher-service.mjs). It is the machine-level restart and
 * update authority the app talks to when a machine has no terminal open:
 *
 *   transport   REST long-poll only, node fetch, zero deps, pairing auth
 *               (X-BGOS-Pairing: <watcher token>):
 *               GET  /integrations/machine-rpc/pending?wait=25   -> {frames:[{rpcId, op}]}
 *               POST /integrations/machine-rpc/:rpcId/ack
 *               GET  /integrations/machine-rpc/:rpcId             -> the job body
 *               POST /integrations/machine-rpc/:rpcId/progress    {state, steps, failedStep?, targetVersion?, message?}
 *               POST /integrations/heartbeat                      {daemonVersion, env:{platform, machineId, role:'watcher', agents, watcherHealth}}
 *               POST /integrations/update-failures                (lib/update-diagnostics.mjs, on failure)
 *               GET  /integrations/watchers/keep-alive            -> {enabled, enabledAt, assistantIds, switchState?, showAgentWindows?, agentWindows?}
 *   keep-alive  right after every heartbeat (design 5): the sweep in
 *               lib/watcher-keepalive.mjs supervises, upgrades and restarts the
 *               agents the backend cleared, only while the computer's switch is
 *               on; its per agent states ride the NEXT heartbeat. While a long
 *               sweep runs, keepOnline heartbeats when due and acks job frames
 *               (run right after the sweep), so the watcher never reads offline.
 *   health      env.watcherHealth (design 8, lib/watcher-health.mjs): status,
 *               starts in the last hour, the last fatal, the keep-alive states.
 *               Every good long-poll records lastPollOkAt, which the crash-safe
 *               entry's crash-loop rule reads (fact 5, G6). watcherHealth.bundle
 *               says which bundle runs, which plugin is installed, and stale.
 *   refresh     right after every heartbeat and before the sweep, never inside
 *               a job or a sweep: a bundle whose files differ from the CURRENT
 *               install's (installed_plugins.json for a marketplace install)
 *               is refreshed with no job (autoRefreshWatcher, board row
 *               0c659c85), bounded by state.json bundleRefresh.
 *   jobs        reconcile (intent update|reconcile|restart_only|repair):
 *               observe this machine (marketplace files via plugin-cli,
 *               clone git state via exec, the agent inventory), plan it
 *               with the PURE planner, run the plan with the executor,
 *               restart + verify each agent through lib/agent-restart /
 *               lib/agent-verify, post progress after every step, then a
 *               terminal done | failed | rolled_back with the failing step
 *               named, and refresh this watcher's own bundle when the
 *               installed plugin's copy differs (staged swap + self-restart).
 *               checkup (intent checkup, ONE agent; lib/watcher-checkup.mjs,
 *               check up plan 4.2): observe the agent, plan with the pure
 *               lib/agent-checkup.mjs, run only the planned safe steps (an
 *               update or repair as file steps only, then at most one restart
 *               through the safe table and the keep-alive budget), verify by
 *               the boot hello, all inside 75 s; the terminal progress carries
 *               findings and actions. Never a reconcile, never another agent.
 *               create_agent: folder, preseed, pair (bin/bgos-pair.mjs),
 *               launch, verify live. The launch is always hidden (board row
 *               d133ddb2): on a computer that keeps its agents running, or one
 *               never set (Kc's choice 1), the product supervisor is installed
 *               and started here (the agent task on Windows, bgos-agent
 *               install --always-on on Mac and Linux); otherwise a hidden one
 *               shot from the recipe (lib/agent-restart.mjs). Never cmd /k.
 *   windows     right after every sweep, whatever the switch says: the windows
 *               pass (lib/agent-windows.mjs) opens or closes VIEWERS beside the
 *               running agents from the owner's Show agent windows setting (the
 *               keep-alive answer's showAgentWindows; absent reads off), or, when
 *               the answer has agentWindows {"<id>": true|false}, from each
 *               agent's own value (an agent not listed stays off). It never
 *               starts, stops or restarts an agent. What this computer can show
 *               rides env.watcherHealth.windows {mode, reason}, fixed lists.
 *   safety      single-flight per machine, a hard per-job deadline, never
 *               exits on network failure (backoff 5s -> 60s), never edits an
 *               agent's credentials, never uses --continue or a session id,
 *               logs scrubbed of tokens / pair codes / home / username.
 *
 * Every effect is injected (fetch, fs, exec, spawnDetached, now, sleep,
 * platform, home, env, the lifecycle modules) so the whole loop runs in a
 * fake HOME against an in-process fake backend in the tests. Plain
 * JavaScript, node >= 18 builtins only, import-safe.
 */

import { homedir } from 'node:os'

import { claudeConfigDir, isUnderPluginsDir } from '../bin/bgos-install-method.mjs'
import {
  LAUNCH_RECIPE_FILE_NAME,
  SUPERVISOR_FILE_NAME,
  buildLaunchRecipe,
  defaultPidAlive,
  joinDir,
  listAgents,
  parseLaunchRecipe,
  readBootClock,
  readFolderPin,
  validAssistantId,
  verifyKeepaliveMarker,
  writeLaunchRecipe,
} from './agent-inventory.mjs'
import { CHOSEN_BRAIN_ASK_MS, RESTART_EXEC_TIMEOUT_MS, chosenBrainNow, liveAgentDaemonPid, proveStartRecord, restartAgent, restartTierFor, restartTierNow, serviceMadeStart, startFromRecord } from './agent-restart.mjs'
import { NO_START_RECORD, PAIRING_PATH_ENV, START_RECORD_FILE_NAME, afterStartFindings, parseStartRecord, startRecordGate } from './start-record.mjs'
import { RESTART_NOTICE_FILE_NAME, buildRestartNotice } from './restart-notice.mjs'
import { nextAccountConfigDir } from './helper-account-launch.mjs'
import { agentTaskSpec } from './agent-task-win32.mjs'
// hoai-watcher status reads each Windows agent's task back through these (board row d6198bb6): the
// entry imports only modules a 0.61.4 bundle already had, and this is one.
export { agentTaskRegistration, agentTaskStatus } from './agent-task-win32.mjs'
import { viewerMemoryForState, viewerMemoryFromState, windowsHealth } from './agent-windows-plan.mjs'
import { closeViewersForSwap, hasOlderViewer, initialWindowsReport, runWindowsPass } from './agent-windows.mjs'
import { PASS_DEADLINE_MS, checkupPass } from './agent-checkup.mjs'
import { AGENT_STATE_FILE_NAME, CHANNEL_DEAF_SEEN_GAP_MS, advanceAgentRecord, decideCreateLaunch, keepAliveSettingLabel } from './keepalive-plan.mjs'
import { VERIFY_POLL_MS, parseLiveMarker, proveLiveBefore, verifyAgent } from './agent-verify.mjs'
import { createAccountWatcher, sharedStatusReader } from './helper-account-watcher.mjs'
import { peekAccount } from './claude-account-id.mjs'
import { preseedClaudeTrust } from './claude-preseed.mjs'
import { readPublishedReleaseTag, releaseIsNewer, releaseTagRefspec, releaseTagVersion } from './published-release.mjs'
import { listProcesses, ownClaudesBelow, ownClaudesInFolder, parseCgroupProcs } from './process-tree.mjs'
import { defaultExecSync } from './service-supervision.mjs'
import { createUsagePublisher } from './subscription-usage.mjs'
import { publishSnapshotUsage } from './subscription-usage-store.mjs'
import { buildWatcherHealth, heartbeatAgentIds, readBoots, readCrash } from './watcher-health.mjs'
import {
  INSTALL_TIMEOUT_MS,
  KEEPALIVE_ENDPOINT,
  fetchKeepAliveConsent,
  installProductSupervisor,
  keepAliveLauncherAt,
  readKeepAliveReport,
  runKeepAliveSweep,
  supervisorV2At,
} from './watcher-keepalive.mjs'
import {
  BUNDLE_INCOMPLETE_CODE,
  STAGING_DIR_NAME,
  VERSION_RE,
  WATCHER_BUNDLE_FILES,
  WATCHER_ENTRY,
  bundleFingerprint,
  installWatcherBundle,
  joinRel,
  nodeExec,
  nodeFs,
  nodeSpawnDetached,
  readBundleManifest,
  readPluginVersion,
  swapStagedBundle,
  watcherHome,
  watcherLogPath,
  watcherStatePath,
} from './watcher-bundle.mjs'
import { WATCHER_HIDDEN_LAUNCHER_FILE, readWatcherCredentials } from './watcher-service.mjs'
import { defaultLimitHelperDir, limitTmuxPath } from './limit-keys.mjs'
import { freeLimitFor, limitFreeObservation, runLimitPass } from './watcher-limit.mjs'
import { LOGIN_FILE_MISSING, LOGIN_FILE_MISSING_WORDS, PAIR_AGAIN_FIX, lostLoginDetail, lostLoginHere } from './lost-login.mjs'
import { askOwnClaudesToEnd, endOldSession, ownClaudesStillThere, readLauncher, restartNotCarriedOut, rowAfterEnd, staleVersion } from './launcher-takeover.mjs'
import {
  CHECKUP_DETAIL_MAX,
  HOLDS_KEPT_SKIPPED,
  MAX_CHECKUP_ACTIONS,
  OWNER_RESTART_BY,
  SESSION_END_GRACE_MS,
  causeToken,
  checkupAlone,
  checkupTarget,
  endOldClaudes,
  heldDetail,
  isCheckupJob,
  isOwnerRestartJob,
  keepaliveIdentity,
  notFixedYetDetail,
  observeAgentForCheckup,
  observeInstall,
  ownerRestartTarget,
  readKeepAliveRecord,
  sameKeepalive,
  spendCheckupRestart,
  wakeAgentClaudes,
  wireFindings,
  writeKeepAliveRecord,
} from './watcher-checkup.mjs'

// -- Constants ------------------------------------------------------------------

export const HEARTBEAT_INTERVAL_MS = 60_000
/** While a keep-alive sweep runs, the backend is touched (a heartbeat when due,
 *  a job pickup) at most this often: inside its 60 s ack window and far inside
 *  its 3 min online window. */
export const KEEP_ONLINE_TOUCH_MS = 20_000
export const LONG_POLL_WAIT_S = 25
export const LONG_POLL_TIMEOUT_MS = 40_000
export const REQUEST_TIMEOUT_MS = 30_000
export const BACKOFF_MIN_MS = 5_000
export const BACKOFF_MAX_MS = 60_000
export const CREDENTIALS_RETRY_MS = 30_000
export const JOB_DEADLINE_MS = 20 * 60_000
export const STAGGER_MS = 10_000
/** How long a restart waits for a relaunched keepalive to declare its new claude, and how often it looks. */
export const KEEPALIVE_DECLARE_WAIT_MS = 30_000
export const KEEPALIVE_DECLARE_POLL_MS = 2_000
export const VERIFY_TIMEOUT_MS = 120_000
export const PAIR_TIMEOUT_MS = 180_000
export const GIT_TIMEOUT_MS = 120_000
/** `node <staged>/bin/hoai-watcher.mjs help` must answer inside this before a swap. */
const STAGED_BUNDLE_PROBE_TIMEOUT_MS = 30_000
export const PROGRESS_MAX_STEPS = 200
export const PROGRESS_MAX_MESSAGE = 300
export const AGENT_FOLDERS_DIR = 'hoai-agents'
/** Exit code the posix service managers restart us on after a self-refresh (EX_TEMPFAIL). */
export const EXIT_SELF_REFRESH = 75
/** No credentials file (EX_CONFIG); only surfaced in `once` mode, the loop otherwise waits. */
export const EXIT_NO_CREDENTIALS = 78
export const RECONCILE_OPS = Object.freeze(['reconcile', 'update', 'restart_only', 'repair'])
export const INTENTS = Object.freeze(['update', 'reconcile', 'restart_only', 'repair'])
export const CREATE_AGENT_STEP_IDS = Object.freeze(['folder', 'preseed', 'pair', 'launch', 'verify'])
export const MUTATING_STEP_KINDS = Object.freeze(['install_plugin', 'update_plugin', 'reinstall_plugin', 'git_fast_forward'])

// -- Small pure helpers --------------------------------------------------------

/** Mirror of bin/bgos-pair.mjs normalizeApiBase: exactly one trailing /api/v1. */
export function normalizeApiBase(url) {
  let base = String(url ?? '').trim().replace(/\/+$/, '')
  if (!base) return ''
  if (!/\/api\/v1$/.test(base)) base = `${base}/api/v1`
  return base
}

/** Backoff after a failed poll: 5s, 10s, 20s, 40s, 60s, 60s ... */
export function nextBackoff(current) {
  if (!current || current < BACKOFF_MIN_MS) return BACKOFF_MIN_MS
  return Math.min(current * 2, BACKOFF_MAX_MS)
}

function firstLine(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0) ?? ''
}

function shortError(err) {
  return firstLine(err?.message ?? err) || 'unknown error'
}

function clip(text, max = PROGRESS_MAX_MESSAGE) {
  const value = String(text ?? '')
  return value.length > max ? `${value.slice(0, max - 3)}...` : value
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** A folder name for ~/hoai-agents/<name>: one path segment, safe charset. */
export function jobFolderName(raw) {
  const value = String(raw ?? '').trim()
  if (!value) return null
  return /^[A-Za-z0-9][A-Za-z0-9._ -]{0,63}$/.test(value) && !/\.\./.test(value) && !/[. ]$/.test(value) ? value : null
}

// -- Log scrubbing (design 1.6 rules, local port) ------------------------------------

const SECRET_PATTERNS = [
  /\bsk-ant-[A-Za-z0-9-]{20,}/g,
  /\bsk-proj-[A-Za-z0-9_-]{20,}|\bsk-[A-Za-z0-9]{20,}/g,
  /\b(?:gh[posu]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\beyJ[A-Za-z0-9_=-]{8,}\.[A-Za-z0-9_=-]{8,}\.[A-Za-z0-9_=-]{8,}/g,
  /\b(?:BGOS|OC)-[A-Z0-9]{2,}(?:-[A-Z0-9]{2,})+\b/g,
]

/**
 * Redact one log line: explicit secrets (the pairing token, a pair code),
 * header values, known key shapes, JWTs, keyword=value assignments, then
 * the home dir (-> ~) and the username (-> <user>). Pure.
 * @param {string} line
 * @param {{ home?: string, username?: string, secrets?: readonly string[] }} [opts]
 */
export function scrubLine(line, { home = '', username = '', secrets = [] } = {}) {
  let out = String(line ?? '')
  for (const secret of secrets) {
    const value = String(secret ?? '')
    if (value.length < 6) continue
    out = out.split(value).join('<redacted>')
  }
  out = out.replace(/(X-BGOS-Pairing\s*[:=]\s*)\S+/gi, '$1<redacted>')
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/g, 'Bearer <redacted>')
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, '<redacted>')
  out = out.replace(
    /((?:api[_-]?key|secret|token|passwd|password|authorization|pairingToken|pairCode)["']?\s*[:=]\s*["']?)([^\s"',}]{8,})/gi,
    '$1<redacted>',
  )
  const homeValue = String(home ?? '').replace(/[\\/]+$/, '')
  if (homeValue) {
    const alt = homeValue.includes('\\') ? homeValue.split('\\').join('/') : homeValue.split('/').join('\\')
    for (const spelling of [homeValue, alt]) {
      if (!spelling) continue
      out = out.replace(new RegExp(escapeRegExp(spelling), /^[A-Za-z]:/.test(spelling) ? 'gi' : 'g'), '~')
    }
  }
  const user = String(username ?? '').trim()
  if (user.length >= 2) out = out.replace(new RegExp(`(^|[^A-Za-z0-9])${escapeRegExp(user)}(?![A-Za-z0-9])`, 'gi'), '$1<user>')
  return out
}

/**
 * An append-only line logger writing <watcherHome>/logs/watcher.log through
 * the injected fs, every line scrubbed. Never throws.
 * @param {{ path: string, fs: import('./watcher-bundle.mjs').WatcherFs, now?: () => number,
 *   scrub?: (line: string) => string, echo?: (line: string) => void }} params
 */
/**
 * How large the watcher log may grow before it is rolled over to .1 and started again.
 *
 * There was no ceiling at all. The file is written by a daemon that runs forever and retries on a
 * 30 second timer, so a machine stuck in any repeating condition grew it without limit, on the user's
 * own disk. Five megabytes is far more history than this log has ever been read for.
 */
export const WATCHER_LOG_MAX_BYTES = 5 * 1024 * 1024

/** How often the credential wait repeats itself while it waits. */
export const CREDENTIAL_NOTICE_INTERVAL_MS = 60 * 60 * 1000

/** Roll the log over when it is too big. Best effort: a failure here must never lose a line. */
function rotateIfHuge(fs, path) {
  if (typeof fs.size !== 'function' || typeof fs.rename !== 'function') return
  try {
    const bytes = fs.size(path)
    if (typeof bytes !== 'number' || bytes < WATCHER_LOG_MAX_BYTES) return
    fs.rename(path, `${path}.1`)
  } catch {
    // Cannot stat, cannot rename, or something else owns the file. Keep appending: an oversized log
    // is a smaller problem than a lost line on the path that explains why the watcher is stuck.
  }
}

export function createLogger({ path, fs, now = Date.now, scrub = (l) => l, echo }) {
  return (message) => {
    let line
    try {
      line = `${new Date(now()).toISOString()} ${scrub(String(message ?? ''))}`
    } catch {
      line = `${new Date().toISOString()} <unloggable>`
    }
    try {
      if (typeof fs.appendFile === 'function') {
        // The read-then-write below is O(n) per line, so a long-running watcher spends more and more
        // time and memory on each entry, and a 30 second retry loop makes that a real cost rather
        // than a theoretical one. Append when the filesystem can; the fallback stays for injected
        // test filesystems that cannot.
        rotateIfHuge(fs, path)
        fs.appendFile(path, `${line}\n`)
      } else {
        const existing = fs.readFile(path)
        fs.writeFile(path, `${existing ?? ''}${line}\n`)
      }
    } catch {
      // A log write failure must never stop the watcher.
    }
    if (echo) {
      try {
        echo(line)
      } catch {
        // ignore
      }
    }
  }
}

// -- REST client ----------------------------------------------------------------------

/**
 * @typedef {{ ok: boolean, status: number, json: any, text: string, error: string | null, retryAfter?: string | null }} RpcResponse
 */

/**
 * The watcher's REST client. Pairing auth on every call, a per-request
 * timeout (AbortController), never throws: a failed request resolves with
 * ok:false + error. Paths may or may not carry a leading slash.
 * @param {{ backendUrl: string, token: string, fetch: typeof fetch, now?: () => number,
 *   log?: (line: string) => void, timeoutMs?: number }} params
 */
export function buildRpcClient({ backendUrl, token, fetch: fetchImpl, log = () => {}, timeoutMs = REQUEST_TIMEOUT_MS }) {
  const apiBase = normalizeApiBase(backendUrl)
  if (!apiBase) throw new Error('buildRpcClient: backendUrl is required')
  if (typeof fetchImpl !== 'function') throw new Error('buildRpcClient: fetch is required (node >= 18)')
  const url = (path) => `${apiBase}/${String(path).replace(/^\/+/, '')}`

  /** @returns {Promise<RpcResponse>} */
  const request = async (method, path, body, opts = {}) => {
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    const budget = opts.timeoutMs ?? timeoutMs
    const timer = controller ? setTimeout(() => controller.abort(), budget) : null
    if (timer && typeof timer.unref === 'function') timer.unref()
    try {
      const res = await fetchImpl(url(path), {
        method,
        ...(opts.usage && { redirect: 'error' }),
        headers: {
          'X-BGOS-Pairing': token,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller ? controller.signal : undefined,
      })
      if (opts.usage) {
        void res.body?.cancel?.().catch(() => {})
        return { ok: res.ok, status: res.status, json: null, text: '', error: null, retryAfter: res.headers?.get?.('Retry-After') }
      }
      const text = typeof res.text === 'function' ? await res.text() : ''
      let json = null
      try {
        json = text ? JSON.parse(text) : null
      } catch {
        json = null
      }
      return { ok: Boolean(res.ok), status: Number(res.status ?? 0), json, text, error: null }
    } catch (err) {
      if (opts.usage) return { ok: false, status: 0, json: null, text: '', error: 'unavailable' }
      const message = err?.name === 'AbortError' ? `timeout after ${budget}ms` : shortError(err)
      log(`${method} ${path} failed: ${message}`)
      return { ok: false, status: 0, json: null, text: '', error: message }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  return {
    apiBase,
    pending: (waitS = LONG_POLL_WAIT_S) =>
      request('GET', `integrations/machine-rpc/pending?wait=${Math.min(25, Math.max(0, Number(waitS) || 0))}`, undefined, {
        timeoutMs: LONG_POLL_TIMEOUT_MS,
      }),
    ack: (rpcId) => request('POST', `integrations/machine-rpc/${encodeURIComponent(rpcId)}/ack`, {}),
    job: (rpcId) => request('GET', `integrations/machine-rpc/${encodeURIComponent(rpcId)}`),
    progress: (rpcId, body) => request('POST', `integrations/machine-rpc/${encodeURIComponent(rpcId)}/progress`, body),
    postUsage: (body) => request('POST', `vault/subscriptions/${body.subscriptionId}/usage`, body, { usage: true }),
    heartbeat: (body) => request('POST', 'integrations/heartbeat', body),
    post: (path, body) => request('POST', path, body),
    get: (path) => request('GET', path),
  }
}

// -- Step ledger ------------------------------------------------------------------------

/** The ordered step list a progress report carries: {id, kind, target?, state, message?}. */
export class StepLedger {
  constructor(steps = []) {
    this.steps = []
    this.byId = new Map()
    for (const raw of steps) this.add(raw)
  }
  add(raw) {
    const entry = {
      id: String(raw?.id ?? ''),
      kind: String(raw?.kind ?? raw?.id ?? 'unknown'),
      ...(raw?.target != null ? { target: String(raw.target) } : {}),
      state: raw?.state ?? 'pending',
      ...(raw?.message ? { message: clip(raw.message) } : {}),
    }
    if (!entry.id) return
    if (this.byId.has(entry.id)) return
    this.steps.push(entry)
    this.byId.set(entry.id, entry)
  }
  update(id, payload) {
    let entry = this.byId.get(String(id))
    if (!entry) {
      this.add({ id, kind: payload?.kind ?? id })
      entry = this.byId.get(String(id))
      if (!entry) return
    }
    if (payload?.state) entry.state = payload.state
    const message = payload?.message ?? (payload?.detail ? String(payload.detail) : undefined)
    if (message) entry.message = clip(message)
    else if (payload?.message === '') delete entry.message
  }
  begin(id) {
    this.update(id, { state: 'running' })
  }
  ok(id, message) {
    this.update(id, { state: 'ok', message })
  }
  fail(id, message) {
    this.update(id, { state: 'failed', message })
  }
  skip(id, message) {
    this.update(id, { state: 'skipped', message })
  }
  /** Absorb the executor's final records (authoritative states + messages). */
  absorb(records) {
    for (const rec of Array.isArray(records) ? records : []) {
      if (!rec?.id) continue
      this.update(rec.id, { state: rec.state, message: rec.message ?? rec.detail, kind: rec.kind })
      const entry = this.byId.get(String(rec.id))
      if (entry && rec.kind) entry.kind = String(rec.kind)
      if (entry && rec.target != null) entry.target = String(rec.target)
    }
  }
  view() {
    return this.steps.slice(0, PROGRESS_MAX_STEPS).map((s) => ({ ...s }))
  }
  find(id) {
    return this.byId.get(String(id)) ?? null
  }
}

// -- Observation ------------------------------------------------------------------------

/** A latch or a disabled flag in an agent's auto-update.json reads as latched. */
export function readRollbackLatch(pluginStateDir, fs) {
  const raw = fs.readFile(joinDir(pluginStateDir, 'auto-update.json'))
  if (raw == null) return false
  try {
    const parsed = JSON.parse(raw)
    return Boolean(parsed && typeof parsed === 'object' && (parsed.disabled === true || parsed.latched === true))
  } catch {
    return false
  }
}

/** Mirror of lib/self-update.ts: BGOS_AUTO_UPDATE=off disables; anything else enables. */
export function autoUpdateEnabledFrom(env) {
  return String(env?.BGOS_AUTO_UPDATE ?? 'on').trim().toLowerCase() !== 'off'
}

function toCliResult(res) {
  return {
    code: res?.code ?? null,
    stdout: String(res?.stdout ?? ''),
    stderr: String(res?.stderr ?? (res?.error ? `${res.error}\n` : '')),
    timedOut: Boolean(res?.timedOut),
  }
}

/**
 * The clone checkout's git state, read via exec (design 1.2 clone shape).
 * Never throws; anything unreadable is null / false.
 *
 * The target is the PUBLISHED release, the commit of the tag the marketplace
 * ref names, never the branch upstream (board row 84c23fab, see
 * lib/published-release.mjs): following `@{u}` fast-forwarded a clone to
 * whatever had been merged to main, released or not. A release that cannot be
 * read, or whose tag's package.json says another version, leaves latestVersion
 * null, and the planner then plans no fast-forward at all. `fetchRemote` false
 * reads nothing over the network, so no release is known.
 * @param {{ pluginRoot: string, exec: import('./watcher-bundle.mjs').Exec, fs: import('./watcher-bundle.mjs').WatcherFs,
 *   fetchRemote?: boolean, log?: (line: string) => void, readPublishedTag?: () => Promise<string> }} params
 */
export async function observeCloneInstall({ pluginRoot, exec, fs, fetchRemote = true, log = () => {}, readPublishedTag = () => readPublishedReleaseTag() }) {
  const git = async (args) => toCliResult(await exec('git', args, { cwd: pluginRoot, timeoutMs: GIT_TIMEOUT_MS }))
  const ok = (r) => !r.timedOut && r.code === 0
  const head = await git(['rev-parse', 'HEAD'])
  const currentCommit = ok(head) ? head.stdout.trim() : null
  const status = await git(['status', '--porcelain', '--untracked-files=no'])
  const dirty = ok(status) ? status.stdout.trim().length > 0 : false
  const currentVersion = readPluginVersion(pluginRoot, fs)
  let releaseTag = null
  if (fetchRemote && currentCommit) {
    try {
      const tag = await readPublishedTag()
      releaseTag = releaseTagVersion(tag) === null ? null : tag
      if (!releaseTag) log(`the published release is not a release tag: ${firstLine(String(tag))}`)
    } catch (err) {
      log(`the published release is unknown, so no clone update: ${firstLine(String(err?.message ?? err))}`)
    }
    // Not newer than what is installed: nothing to fetch, and the planner plans
    // nothing (a depth 1 clone past the release would otherwise pull the tag's
    // whole history for that answer).
    if (releaseTag && releaseIsNewer(releaseTag, currentVersion) === false) {
      return { latestVersion: releaseTagVersion(releaseTag), dirty, canFastForward: false, currentCommit, targetCommit: null, currentVersion }
    }
    if (releaseTag) {
      // Only that one tag, with no tag auto-following: a depth 1 clone that
      // fetched every tag would pull the history of all of them.
      const fetched = await git(['fetch', '--quiet', '--no-tags', 'origin', releaseTagRefspec(releaseTag)])
      if (!ok(fetched)) log(`git fetch of ${releaseTag} failed (rc ${fetched.code}): ${firstLine(fetched.stderr)}`)
    }
  }
  let targetCommit = null
  if (currentCommit && releaseTag) {
    const target = await git(['rev-parse', `refs/tags/${releaseTag}^{commit}`])
    const sha = ok(target) ? target.stdout.trim() : ''
    targetCommit = /^[0-9a-f]{40}$/i.test(sha) ? sha : null
  }
  let canFastForward = false
  let latestVersion = null
  if (targetCommit) {
    const ancestor = await git(['merge-base', '--is-ancestor', 'HEAD', targetCommit])
    canFastForward = ok(ancestor)
    const pkg = await git(['show', `${targetCommit}:package.json`])
    if (ok(pkg)) {
      try {
        const version = String(JSON.parse(pkg.stdout)?.version ?? '').trim()
        latestVersion = VERSION_RE.test(version) && version === releaseTagVersion(releaseTag) ? version : null
        if (latestVersion === null) log(`the published release ${releaseTag} carries package.json version ${version || 'none'}`)
      } catch {
        latestVersion = null
      }
    }
    if (latestVersion === null) {
      targetCommit = null
      canFastForward = false
    }
  }
  return { latestVersion, dirty, canFastForward, currentCommit, targetCommit, currentVersion }
}

/**
 * Observe this machine and shape it as the planner's ObservedMachineState
 * (design 1.2). Agents come from the inventory, filtered to `targets` when
 * given. Never guesses a version: unknown stays null.
 * @returns {Promise<{ state: object, configDir: string, pluginRoot: string | null, installMethod: 'marketplace'|'clone',
 *   agents: import('./agent-inventory.mjs').AgentRow[], missingTargets: string[], marketplace: any, clone: any }>}
 */
/** ~/.claude, the config dir when CLAUDE_CONFIG_DIR is unset. */
function defaultClaudeDir(home) {
  return joinDir(home, '.claude')
}

/** Same directory, tolerant of slash style, a trailing separator, and case on win32. */
export function sameDir(a, b, platform) {
  const norm = (p) => {
    let s = String(p ?? '').trim().replace(/[\\/]+/g, '/').replace(/\/+$/, '')
    if (platform === 'win32') s = s.toLowerCase()
    return s
  }
  return norm(a) === norm(b)
}

export async function observeMachine({
  home,
  env,
  platform,
  fs,
  exec,
  pidAlive = defaultPidAlive,
  modules,
  manifest = null,
  targets = [],
  intent = 'reconcile',
  refreshWatcher = false,
  pluginRootOverride = null,
  log = () => {},
  execSync = defaultExecSync,
  readPublishedTag,
}) {
  const configDir = claudeConfigDir({ env, home })
  const allAgents = listAgents({ home, env, platform, fs, pidAlive, execSync })
  const targetIds = new Set(
    (Array.isArray(targets) ? targets : [])
      .map((t) => validAssistantId(t?.assistantId ?? t))
      .filter((id) => Boolean(id)),
  )
  const agents = targetIds.size ? allAgents.filter((a) => targetIds.has(a.assistantId)) : allAgents
  const missingTargets = [...targetIds].filter((id) => !allAgents.some((a) => a.assistantId === id))
  if (missingTargets.length) log(`targets not on this machine: ${missingTargets.join(', ')}`)
  // An agent whose recipe names a DIFFERENT Claude config dir runs a
  // different plugin install; planning against this watcher's install would
  // update one and restart the other. Named, never guessed.
  const configDirMismatch = agents
    .filter((a) => a.recipe && !sameDir(a.recipe.claudeConfigDir || defaultClaudeDir(home), configDir, platform))
    .map((a) => a.assistantId)

  let pluginRoot =
    String(pluginRootOverride ?? '').trim() ||
    manifest?.pluginRoot ||
    agents.map((a) => a.recipe?.pluginRoot).find((r) => Boolean(r)) ||
    null
  const recipeMethod = agents.map((a) => a.recipe?.installMethod).find((m) => m === 'clone' || m === 'marketplace') ?? null
  let installMethod = pluginRoot ? (isUnderPluginsDir(pluginRoot, { env, home }) ? 'marketplace' : 'clone') : recipeMethod ?? 'marketplace'
  if (!pluginRoot && recipeMethod) installMethod = recipeMethod

  const readFileOrThrow = (path) => {
    const text = fs.readFile(path)
    if (text == null) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
    return text
  }
  const marketplace = await modules.observeMarketplaceInstall({ configDir, readFile: readFileOrThrow, exists: fs.exists })
  let clone = null
  let runningVersion = null
  if (installMethod === 'marketplace') {
    if (marketplace.installed?.installPath) pluginRoot = marketplace.installed.installPath
    runningVersion = marketplace.installed?.version ?? null
  } else {
    clone = pluginRoot ? await observeCloneInstall({ pluginRoot, exec, fs, log, ...(readPublishedTag ? { readPublishedTag } : {}) }) : null
    runningVersion = clone?.currentVersion ?? null
  }
  const state = {
    platform,
    installMethod,
    runningVersion,
    marketplace: { registered: Boolean(marketplace.marketplaceRegistered), latestVersion: marketplace.marketplaceLatest?.version ?? null },
    installed: {
      present: Boolean(marketplace.installed?.present),
      version: marketplace.installed?.version ?? null,
      installPath: marketplace.installed?.installPath ?? null,
    },
    ...(clone
      ? {
          clone: {
            latestVersion: clone.latestVersion,
            dirty: clone.dirty,
            canFastForward: clone.canFastForward,
            currentCommit: clone.currentCommit,
            targetCommit: clone.targetCommit,
          },
        }
      : {}),
    autoUpdateEnabled: autoUpdateEnabledFrom(env),
    rollbackLatched: agents.some((a) => readRollbackLatch(a.pluginStateDir, fs)),
    agents: agents.map((a) => ({
      assistantId: a.assistantId,
      cwd: a.cwd,
      supervisor: a.supervisor,
      recipe: Boolean(a.recipe),
      running: a.running,
      // How this agent was found at all, so the plan can state the basis of
      // its own checklist instead of implying it covers the machine.
      discoveredVia: a.discoveredVia ?? 'credentials',
    })),
    intent: INTENTS.includes(intent) ? intent : 'reconcile',
    refreshWatcher: Boolean(refreshWatcher),
  }
  return { state, configDir, pluginRoot, installMethod, agents, missingTargets, configDirMismatch, marketplace, clone }
}

// -- Watcher self refresh -------------------------------------------------------------------

/**
 * Refresh the installed watcher bundle from `pluginRoot` when its files
 * differ from what the manifest recorded: stage into next/, atomic swap. The
 * staged copy is the root's own import closure, checked complete (e2e E4); an
 * incomplete one fails by name (bundle_incomplete) and is never probed.
 * @param {{ home: string, fs: import('./watcher-bundle.mjs').WatcherFs, now: () => number,
 *   manifest: { fingerprint: string, [key: string]: unknown } | null, pluginRoot: string | null,
 *   exec?: import('./watcher-bundle.mjs').Exec | null, nodePath?: string | null, log?: (line: string) => void,
 *   beforeSwap?: (() => Promise<unknown>) | null, olderViewerOpen?: (() => Promise<boolean>) | null, sleep?: (ms: number) => Promise<unknown> }} params
 *   beforeSwap: run once the staged copy loads, right before the swap (the loop's closeViewersForSwap,
 *   so no viewer window this watcher opened holds bin on Windows); a failure there never stops the swap.
 *   sleep: the wait between the swap's retries of a busy rename.
 * @returns {Promise<{ needed: boolean, ok: boolean, message: string, fingerprint: string | null }>}
 */
export async function refreshWatcherIfStale({ home, fs, now, manifest, pluginRoot, exec = null, nodePath = null, log = () => {}, beforeSwap = null, olderViewerOpen = null, sleep = undefined }) {
  // Not knowing whether a refresh is needed is NOT the same as being current, and this used to
  // claim it was: { needed: false, ok: true }. Because runReconcileJob only records a ledger step
  // when `needed` is true, that did not merely look green, it made the state invisible. A watcher
  // permanently stuck on an old bundle, unable to see the plugin it should refresh from, reported
  // nothing at all, forever. Surface it instead. The callers render it as a SKIPPED row, not a
  // failed one, and no longer let it rewrite the job's own message: the plugin update the user asked
  // for has already succeeded, and a red row under a green headline reads as a failed update.
  // The caller still refuses to self-restart on it (that requires needed && ok), so this changes
  // what is REPORTED, not what is done.
  if (!pluginRoot) return { needed: true, ok: false, message: 'watcher_bundle_source_unknown', fingerprint: null }
  const fingerprint = bundleFingerprint(pluginRoot, fs)
  if (manifest && manifest.fingerprint === fingerprint) {
    return { needed: false, ok: true, message: 'watcher_bundle_current', fingerprint }
  }
  const stagingDir = joinDir(watcherHome(home), STAGING_DIR_NAME)
  try {
    // The agents' Claude config dir rides in the manifest only (the service env does not carry it),
    // so the new manifest must keep it: without it the refreshed watcher reads ~/.claude instead.
    const claudeConfigDir = typeof manifest?.claudeConfigDir === 'string' ? manifest.claudeConfigDir : null
    // This code's own list, minus what the root no longer ships: the installer refuses a root that
    // lacks a listed file, and this list is usually a release OLDER than the root, so one release
    // that drops a file would otherwise strand every watcher for good. What the root's code really
    // imports is still copied (its closure) and checked complete, and the copy is still probed.
    const files = WATCHER_BUNDLE_FILES.filter((rel) => fs.exists(joinRel(pluginRoot, rel)))
    const staged = await installWatcherBundle({ pluginRoot, home, fs, now, targetDir: stagingDir, claudeConfigDir, files })
    // The staged bundle must at least load under the node that will run it;
    // a swap to an unloadable bundle is a crash loop on posix and a dead
    // watcher until next logon on win32, and nothing on the machine repairs it.
    if (typeof exec === 'function' && nodePath) {
      const probe = await exec(nodePath, [joinDir(joinDir(stagingDir, 'bin'), 'hoai-watcher.mjs'), 'help'], { timeoutMs: STAGED_BUNDLE_PROBE_TIMEOUT_MS })
      if (probe?.code !== 0) {
        try {
          fs.rm(stagingDir)
        } catch {
          // leftover staging is cleared by the next attempt
        }
        log(`watcher refresh: staged bundle ${staged.version} does not load under ${nodePath} (rc ${probe?.code ?? 'null'}); keeping the current bundle`)
        return { needed: true, ok: false, message: 'watcher_refresh_failed:staged_bundle_unloadable', fingerprint }
      }
    }
    if (typeof beforeSwap === 'function') {
      try {
        await beforeSwap()
      } catch (err) {
        log(`watcher refresh: closing viewers before the swap failed: ${shortError(err)}`)
      }
    }
    const swap = await swapStagedBundle({ home, fs, sleep })
    if (!swap.ok) {
      log(`watcher refresh: swap failed: ${swap.message}`)
      if (swap.busyBin && await olderViewerOpen?.()) {
        return { needed: true, ok: false, message: 'watcher_refresh_failed:older_window_open', fingerprint }
      }
      return { needed: true, ok: false, message: `watcher_refresh_failed:${swap.message}`, fingerprint }
    }
    log(`watcher refresh: bundle ${staged.version} (${fingerprint.slice(0, 12)}) swapped in from ${pluginRoot}`)
    return { needed: true, ok: true, message: `watcher_bundle_refreshed:${staged.version}`, fingerprint }
  } catch (err) {
    // An incomplete bundle (lib/watcher-bundle.mjs completeness check) fails BY NAME and is never
    // probed or swapped in: the live bundle keeps running and the staging is cleared.
    if (err?.code === BUNDLE_INCOMPLETE_CODE) {
      try {
        fs.rm(stagingDir)
      } catch {
        // leftover staging is cleared by the next attempt
      }
      log(`watcher refresh: the bundle from ${pluginRoot} is incomplete (${err.summary}); keeping the current bundle`)
      return { needed: true, ok: false, message: `watcher_refresh_failed:bundle_incomplete:${err.summary}`, fingerprint }
    }
    log(`watcher refresh failed: ${shortError(err)}`)
    return { needed: true, ok: false, message: `watcher_refresh_failed:${shortError(err)}`, fingerprint }
  }
}

/**
 * How this process restarts itself after a bundle refresh: posix exits 75
 * and the service manager (KeepAlive / Restart=always) starts the new
 * bundle; win32 spawns a detached successor through the hidden vbs
 * launcher and exits 0 (a Scheduled Task does not restart on exit). When
 * that spawn reports no process, this one stays up on its old code (null)
 * rather than leave the machine with no watcher until the next logon.
 * @returns {number | null} the exit code to leave with, or null to go on
 */
export function selfRestartExitCode({ platform, home, spawnDetached, log = () => {} }) {
  if (platform !== 'win32') return EXIT_SELF_REFRESH
  const vbs = joinDir(watcherHome(home), WATCHER_HIDDEN_LAUNCHER_FILE)
  try {
    const child = spawnDetached('wscript.exe', ['//B', vbs], { cwd: watcherHome(home), windowsHide: true })
    if (!child?.pid) {
      log('watcher refresh: the successor did not start (no process); staying up on the old code until the next start')
      return null
    }
    log('watcher refresh: successor spawned via run-hidden.vbs; exiting')
    return 0
  } catch (err) {
    log(`watcher refresh: could not spawn the successor (${shortError(err)}); exiting for the task to relaunch at next logon`)
    return EXIT_SELF_REFRESH
  }
}

/**
 * Refresh the watcher bundle when stale and decide how this process leaves.
 * A manual `hoai-watcher reconcile` (ctx.noSelfRefresh) never swaps or
 * restarts: the SERVICE watcher owns the bundle, and a CLI spawning a
 * successor would leave two watchers long-polling side by side.
 * @returns {Promise<{ needed: boolean, ok: boolean, message: string, exitCode: number | null }>}
 */
async function maybeRefreshWatcher({ ctx, home, fs, now, manifest, pluginRoot, platform, log }) {
  if (ctx.noSelfRefresh) {
    const fingerprint = pluginRoot ? bundleFingerprint(pluginRoot, fs) : null
    if (manifest && fingerprint && manifest.fingerprint !== fingerprint) {
      log('watcher bundle is stale; run `hoai-watcher install` to refresh it (the manual reconcile never swaps the service bundle)')
      return { needed: true, ok: true, message: 'watcher_bundle_stale_manual', exitCode: null }
    }
    return { needed: false, ok: true, message: 'watcher_bundle_current', exitCode: null }
  }
  const refresh = await refreshWatcherIfStale({ home, fs, now, manifest, pluginRoot, exec: ctx.exec, nodePath: ctx.nodePath, log, beforeSwap: ctx.beforeBundleSwap, olderViewerOpen: ctx.olderViewerOpen, sleep: ctx.sleep })
  if (!refresh.needed || !refresh.ok) return { ...refresh, exitCode: null }
  return { ...refresh, exitCode: selfRestartExitCode({ platform, home, spawnDetached: ctx.spawnDetached, log }) }
}

// -- Watcher self refresh without a job (board row 0c659c85) ----------------------------------
//
// The refresh above runs only at the end of a reconcile job, and only the owner's Update or
// Reconcile sends one. A marketplace update puts the plugin in a NEW versioned cache folder and
// leaves the one the manifest names on disk, unchanged, so on a computer nobody sent a job to the
// watcher ran its old bundle for ever and said nothing (AlienAres: 0.61.1 from 2026-10-05 while
// the plugin moved to 0.63.2, without the supervisor arm of 0.62.0). The loop now checks after
// every heartbeat, between jobs, and refreshes from the CURRENT install by itself.

/** After an automatic refresh that did not swap (failed or refused), the next attempt waits this long. */
export const AUTO_REFRESH_RETRY_MS = 60 * 60_000
/** After one that swapped, the next waits this long: a hard bound on self restarts, whatever happens. */
export const AUTO_REFRESH_MIN_GAP_MS = 10 * 60_000
/** The backend clips env.watcherHealth strings to this (integrations/watcher-health.ts). */
const HEALTH_STRING_MAX = 120

/** True only when both versions parse and `a` is lower than `b` (pre-release tags ignored). */
function versionBelow(a, b) {
  const parts = (v) => /^(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? ''))?.slice(1, 4).map(Number) ?? null
  const x = parts(a)
  const y = parts(b)
  if (!x || !y) return false
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i]
  return false
}

/** The config dir of a marketplace cache folder (<configDir>/plugins/cache/hoai/hoai/<version>), or null. */
function cacheFolderConfigDir(root) {
  return /^(.+)[\\/]+plugins[\\/]+cache[\\/]+hoai[\\/]+hoai[\\/]+[^\\/]+[\\/]*$/.exec(String(root ?? ''))?.[1] ?? null
}

/**
 * The plugin root the watcher bundle should come from NOW, from files only (no CLI, no git, no
 * process table, so it is cheap enough for every heartbeat), with the precedence a job's
 * observeMachine uses: the override, else the manifest's root. A root under <configDir>/plugins/
 * is a marketplace install, whose current folder is the installPath installed_plugins.json names;
 * the manifest's folder is only the hint it was copied from. A clone is updated in place.
 *
 * A manifest a job swap wrote before 0.65.4 lost claudeConfigDir, so with no CLAUDE_CONFIG_DIR its
 * root (a cache folder of ANOTHER config dir) reads like a clone; the folder's own shape still says
 * whose it is, and that dir comes back as configDir so the next swap writes it into the manifest.
 * @returns {Promise<{ pluginRoot: string | null, reason?: string, configDir?: string }>}
 */
export async function currentPluginRoot({ manifest, pluginRootOverride = null, env, home, fs, modules }) {
  const hint = String(pluginRootOverride ?? '').trim() || manifest?.pluginRoot || null
  let configDir = claudeConfigDir({ env, home })
  let derived = null
  if (hint && !isUnderPluginsDir(hint, { env, home })) {
    derived = cacheFolderConfigDir(hint)
    if (!derived) return { pluginRoot: hint }
    configDir = derived
  }
  if (typeof modules?.observeMarketplaceInstall !== 'function') return { pluginRoot: hint }
  let marketplace
  try {
    marketplace = await modules.observeMarketplaceInstall({ configDir, readFile: executorFsFrom(fs).readFile, exists: fs.exists })
  } catch {
    return { pluginRoot: hint }
  }
  const installPath = marketplace?.installed?.installPath || null
  // No hoai entry: the folder the manifest names may still be on disk, but it is not an install.
  if (!installPath) return { pluginRoot: null, reason: 'not_installed' }
  return { pluginRoot: installPath, ...(derived ? { configDir: derived } : {}) }
}

/**
 * Is the running bundle the installed plugin's? stale is true or false, or null with a reason when
 * it cannot be told (no manifest: a checkout running its own entry; the plugin not installed; no
 * plugin root; a root without the watcher entry). Reads and hashes files only. `liveFingerprint`
 * is the bundle hashed when this process started, i.e. the code it RUNS, not what is on disk now.
 * @returns {Promise<{ bundleVersion: string | null, installedVersion: string | null, stale: boolean | null,
 *   reason?: string, pluginRoot: string | null, fingerprint: string | null, configDir?: string }>}
 */
export async function bundleFreshness({ home, manifest, pluginRootOverride = null, env, fs, modules, liveFingerprint = null }) {
  const bundleVersion = manifest?.version ?? null
  const unknown = (reason, pluginRoot = null, installedVersion = null) => ({ bundleVersion, installedVersion, stale: null, reason, pluginRoot, fingerprint: null })
  if (!manifest) return unknown('no_manifest')
  const current = await currentPluginRoot({ manifest, pluginRootOverride, env, home, fs, modules })
  const pluginRoot = current.pluginRoot
  if (!pluginRoot) return unknown(current.reason ?? 'plugin_root_unknown')
  const installedVersion = readPluginVersion(pluginRoot, fs)
  const fingerprint = bundleFingerprint(pluginRoot, fs)
  const known = (stale) => ({ bundleVersion, installedVersion, stale, pluginRoot, fingerprint, ...(current.configDir ? { configDir: current.configDir } : {}) })
  if (manifest.fingerprint === fingerprint) return known(false)
  if (!fs.exists(joinRel(pluginRoot, WATCHER_ENTRY))) return unknown('plugin_root_missing', pluginRoot, installedVersion)
  // The manifest's fingerprint is what the INSTALLER computed, and an installer a release older than
  // the root hashes another file list. The bundle's own files, hashed by this code, decide: a bundle
  // already refreshed from this root does not read stale again.
  const live = typeof liveFingerprint === 'string' ? liveFingerprint : bundleFingerprint(watcherHome(home), fs)
  return known(live !== fingerprint)
}

/**
 * Linux: the other processes in this watcher's cgroup. systemd ends the WHOLE cgroup of a unit whose
 * main process exits (KillMode=control-group, the watcher unit's default), so an agent this watcher
 * started (the recipe tier: tmux, script) would die with an automatic self restart. Null when the
 * group cannot be read, or does not hold this process.
 * @returns {number[] | null}
 */
export function cgroupCotenants(fs, pid = process.pid) {
  const self = String(fs.readFile('/proc/self/cgroup') ?? '')
  const v2 = /^0::(\/\S*)$/m.exec(self)?.[1]
  const v1 = /^\d+:name=systemd:(\/\S*)$/m.exec(self)?.[1]
  const candidates = [
    ...(v2 ? [`/sys/fs/cgroup${v2}/cgroup.procs`, `/sys/fs/cgroup/unified${v2}/cgroup.procs`] : []),
    ...(v1 ? [`/sys/fs/cgroup/systemd${v1}/cgroup.procs`] : []),
  ]
  for (const path of candidates) {
    const members = parseCgroupProcs(fs.readFile(path))
    if (members && members.includes(pid)) return members.filter((member) => member !== pid)
  }
  return null
}

/**
 * env.watcherHealth.bundle on the heartbeat: the running bundle, the installed plugin, whether they
 * differ, and the last automatic refresh. Inside watcherHealth because the backend takes that field
 * leniently (sanitized, never a 400); an unknown top level env key is stripped, or refused when its
 * validation is strict.
 */
export function bundleHealth(freshness, lastRefresh = null) {
  return {
    bundleVersion: freshness?.bundleVersion ?? null,
    installedVersion: freshness?.installedVersion ?? null,
    stale: typeof freshness?.stale === 'boolean' ? freshness.stale : null,
    ...(freshness?.reason ? { reason: freshness.reason } : {}),
    ...(lastRefresh?.at ? { lastRefresh: { at: String(lastRefresh.at), outcome: clip(lastRefresh.outcome, HEALTH_STRING_MAX) } } : {}),
  }
}

/**
 * The refresh that needs no job. The loop calls it right after a heartbeat and before the keep-alive
 * sweep, never inside a job or a sweep (their heartbeats only report), and never from a manual
 * `hoai-watcher reconcile` (noSelfRefresh). The same staged swap and probe as a job's
 * refresh_watcher step, and the same way out (selfRestartExitCode).
 *
 * Bounded: each attempt is written to state.json (bundleRefresh, which outlives the process) before
 * anything is copied, and again with its outcome BEFORE a successor is started. The next attempt
 * waits AUTO_REFRESH_MIN_GAP_MS after a swap and AUTO_REFRESH_RETRY_MS after anything else, and
 * while this process runs exactly the bundle a swap put in place, that swap's target is never swapped
 * to again (a swap that still reads stale cannot loop; it stays reported). A bundle moved away by
 * anything else (a job's swap, a hand run install) is brought back as usual. Refused by name, nothing swapped: an installed plugin OLDER than the
 * bundle (never an automatic downgrade); on win32 a watcher folder without the launcher a successor
 * starts through (exiting would leave no watcher until the next logon); on Linux a watcher cgroup
 * shared with any other process, or unreadable (systemd would kill those processes on exit).
 * @returns {Promise<number | null>} the exit code to leave with, or null to go on
 */
export async function autoRefreshWatcher({ ctx, freshness, lastRefresh, home, fs, now, manifest, platform, log, writeState, scrub = (line) => line, liveFingerprint = null }) {
  if (ctx.busy || ctx.noSelfRefresh || freshness?.stale !== true) return null
  const reached = lastRefresh?.ok === true && Boolean(lastRefresh.fingerprint) && lastRefresh.fingerprint === freshness.fingerprint
  if (reached && (!lastRefresh.bundle || lastRefresh.bundle === liveFingerprint)) return null
  const lastAt = Date.parse(String(lastRefresh?.at ?? ''))
  const wait = lastRefresh?.ok === true ? AUTO_REFRESH_MIN_GAP_MS : AUTO_REFRESH_RETRY_MS
  if (Number.isFinite(lastAt) && now() - lastAt >= 0 && now() - lastAt < wait) return null
  const at = new Date(now()).toISOString()
  const record = (ok, outcome, extra = {}) => writeState({ bundleRefresh: { at, ok, fingerprint: freshness.fingerprint, outcome: clip(scrub(String(outcome)), HEALTH_STRING_MAX), ...extra } })
  const refuse = (reason, line) => {
    log(line)
    record(false, `refused:${reason}`)
    return null
  }
  const from = manifest?.version ?? 'unknown'
  const to = freshness.installedVersion ?? 'unknown'
  if (versionBelow(freshness.installedVersion, manifest?.version)) {
    return refuse('installed_older', `watcher bundle ${from} differs from the installed plugin at ${freshness.pluginRoot}, which is older (${to}); not downgrading the watcher by itself`)
  }
  if (platform === 'win32' && !fs.exists(joinDir(watcherHome(home), WATCHER_HIDDEN_LAUNCHER_FILE))) {
    return refuse('no_successor_launcher', `watcher bundle ${from} is stale (installed ${to}), but ${WATCHER_HIDDEN_LAUNCHER_FILE} is missing, so no successor could start; not refreshing (reinstall the watcher)`)
  }
  if (platform === 'linux') {
    const others = cgroupCotenants(fs)
    if (others === null) return refuse('cgroup_unreadable', `watcher bundle ${from} is stale (installed ${to}), but this watcher's cgroup cannot be read, so a self restart could take other processes down with it; not refreshing`)
    if (others.length > 0) {
      return refuse(`cgroup_shared:${others.length}`, `watcher bundle ${from} is stale (installed ${to}), but ${others.length} other process(es) share this watcher's cgroup (pids ${others.slice(0, 8).join(', ')}), which systemd would end with it; not refreshing`)
    }
  }
  log(`watcher bundle ${from} is stale: the installed plugin at ${freshness.pluginRoot} is ${to}; refreshing between jobs`)
  record(false, 'started')
  // A manifest that lost the agents' config dir gets it back (currentPluginRoot found it).
  const source = freshness.configDir && !manifest?.claudeConfigDir ? { ...manifest, claudeConfigDir: freshness.configDir } : manifest
  const refresh = await refreshWatcherIfStale({ home, fs, now, manifest: source, pluginRoot: freshness.pluginRoot, exec: ctx.exec, nodePath: ctx.nodePath, log, beforeSwap: ctx.beforeBundleSwap, olderViewerOpen: ctx.olderViewerOpen, sleep: ctx.sleep })
  if (!refresh.needed) {
    record(true, refresh.message)
    return null
  }
  if (!refresh.ok) {
    record(false, refresh.message)
    return null
  }
  // The swapped-in bundle's own hash: the successor runs exactly this, which is what lets the
  // reached-target rule above tell "still stale after my swap" from "moved away since".
  record(true, refresh.message, { bundle: bundleFingerprint(watcherHome(home), fs) })
  const exitCode = selfRestartExitCode({ platform, home, spawnDetached: ctx.spawnDetached, log })
  if (exitCode == null) record(false, `${refresh.message}:no_successor`)
  return exitCode
}

// -- Jobs ----------------------------------------------------------------------------------

function evidenceString(evidence) {
  if (!evidence || typeof evidence !== 'object') return ''
  const parts = []
  if (evidence.via) parts.push(`via:${evidence.via}`)
  if (evidence.lastLiveAt) parts.push(`lastLiveAt:${evidence.lastLiveAt}`)
  return parts.join(' ')
}

/** The executor's fs surface from the watcher's (readdir alias, throwing readFile). */
export function executorFsFrom(fs) {
  return {
    readFile: (path) => {
      const text = fs.readFile(path)
      if (text == null) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
      return text
    },
    writeFile: (path, text) => fs.writeFile(path, text),
    exists: (path) => fs.exists(path),
    mkdir: (path) => fs.mkdir(path),
    rm: (path) => fs.rm(path),
    readdir: (path) => fs.listDir(path),
    copyFile: (src, dst) => fs.copyFile(src, dst),
  }
}

function pluginChanged(result) {
  return (Array.isArray(result?.steps) ? result.steps : []).some((s) => MUTATING_STEP_KINDS.includes(s?.kind) && s?.state === 'ok')
}

/**
 * The reconcile job: observe, plan, execute, report, refresh self.
 * @returns {Promise<{ state: string, exitCode: number | null }>}
 */
export async function runReconcileJob(ctx, rpcId, job) {
  const { client, log, now, sleep, fs, exec, env, home, platform, modules, manifest } = ctx
  const op = String(job?.op ?? '')
  const intent = INTENTS.includes(job?.intent) ? job.intent : op === 'update' || op === 'restart_only' || op === 'repair' ? op : 'reconcile'
  const post = (state, steps, extra = {}) =>
    client.progress(rpcId, { state, steps: steps.view(), ...extra, ...(extra.message ? { message: clip(extra.message) } : {}) })

  await post('planning', new StepLedger())
  let observed
  try {
    observed = await observeMachine({
      home,
      env,
      platform,
      fs,
      exec,
      pidAlive: ctx.pidAlive,
      readPublishedTag: ctx.readPublishedTag,
      modules,
      manifest,
      targets: job?.targets,
      intent,
      pluginRootOverride: ctx.pluginRootOverride,
      log,
      execSync: ctx.execSync ?? defaultExecSync,
    })
  } catch (err) {
    log(`observe failed: ${shortError(err)}`)
    await post('failed', new StepLedger(), { message: `observe_failed:${shortError(err)}` })
    return { state: 'failed', exitCode: null }
  }
  log(
    `observed: method=${observed.installMethod} running=${observed.state.runningVersion ?? 'unknown'} ` +
      `latest=${observed.state.marketplace?.latestVersion ?? observed.state.clone?.latestVersion ?? 'unknown'} ` +
      `agents=${observed.agents.map((a) => `${a.assistantId}:${a.supervisor}${a.recipe ? '+recipe' : ''}`).join(',') || 'none'} intent=${intent}`,
  )
  if (Array.isArray(observed.configDirMismatch) && observed.configDirMismatch.length) {
    const ids = observed.configDirMismatch.join(',')
    log(`config dir mismatch: agent(s) ${ids} run under a different CLAUDE_CONFIG_DIR than this watcher (${observed.configDir}); refusing to plan against the wrong install`)
    await post('failed', new StepLedger(), { message: `config_dir_mismatch:${ids}` })
    return { state: 'failed', exitCode: null }
  }
  const plan = modules.planMachine(observed.state)
  const steps = new StepLedger(plan.steps)
  log(`plan: ${plan.verdict}${plan.reason ? ` (${plan.reason})` : ''} target=${plan.targetVersion ?? 'unknown'} steps=${steps.steps.map((s) => s.id).join(',') || 'none'}`)
  if (plan.verdict === 'blocked') {
    await post('failed', steps, { message: String(plan.reason ?? 'blocked'), targetVersion: plan.targetVersion ?? undefined })
    return { state: 'failed', exitCode: null }
  }
  if (plan.verdict === 'nothing_to_do' || steps.steps.length === 0) {
    // Nothing for the agents, but the WATCHER may be behind: a daemon-side
    // update (update_rpc) moves the plugin without running this loop, and
    // an old planner/executor would otherwise stay in memory until the
    // watcher performs a later update itself.
    let exitCode = null
    const refresh = await maybeRefreshWatcher({ ctx, home, fs, now, manifest, pluginRoot: observed.pluginRoot, platform, log })
    // 'skipped' rather than 'failed', for the same reason as the other call site below: this row is
    // about the WATCHER's own bundle, not about the job the user asked for.
    if (refresh.needed) {
      steps.add({
        id: 'refresh_watcher',
        kind: 'refresh_watcher',
        state: refresh.ok ? 'ok' : 'skipped',
        message: refresh.message,
      })
    }
    if (refresh.needed && refresh.ok) exitCode = refresh.exitCode
    await post('done', steps, { message: 'nothing_to_do', targetVersion: plan.targetVersion ?? undefined })
    return { state: 'done', exitCode }
  }
  await post('running', steps, { targetVersion: plan.targetVersion ?? undefined })

  const deadlineAt = now() + ctx.jobDeadlineMs
  const pastDeadline = () => now() > deadlineAt
  const agentsById = new Map(observed.agents.map((a) => [a.assistantId, a]))
  const rowFor = (agent) => agentsById.get(String(agent?.assistantId ?? '')) ?? null
  const deps = {
    cli: (args, opts = {}) =>
      pastDeadline()
        ? Promise.resolve({ code: null, stdout: '', stderr: 'job_deadline_exceeded', timedOut: true })
        : modules.runClaudeCli(args, { timeoutMs: opts.timeoutMs, env, platform }),
    fs: typeof modules.executorFs === 'function' ? modules.executorFs() : executorFsFrom(fs),
    home,
    configDir: observed.configDir,
    platform,
    localAppData: String(env.LOCALAPPDATA ?? '').trim() || null,
    installMethod: observed.installMethod,
    pluginRoot: observed.pluginRoot,
    clone: { targetCommit: observed.state.clone?.targetCommit ?? null },
    // The marks the agents write (lib/idle-update.mjs isVersionHeldBad): a job must not take the fleet onto a build held
    // bad here. Read by hand, since that module is not in the watcher's bundle.
    heldBad: (version) =>
      /^\d+\.\d+\.\d+$/.test(String(version)) && fs.exists(joinDir(joinDir(joinDir(joinDir(home, '.bgos-agent'), 'idle-update'), String(version)), 'bad')),
    git: async (args, cwd) =>
      pastDeadline()
        ? { code: null, stdout: '', stderr: 'job_deadline_exceeded', timedOut: true }
        : toCliResult(await exec('git', args, { cwd: cwd || observed.pluginRoot, timeoutMs: GIT_TIMEOUT_MS })),
    agents: observed.agents,
    restartAgent: async (agent, { via } = {}) => {
      if (pastDeadline()) return { ok: false, how: 'none', message: 'job_deadline_exceeded' }
      let row = rowFor(agent)
      if (!row) return { ok: false, how: 'none', message: `agent_not_in_inventory:${agent?.assistantId ?? '?'}` }
      // The keepalive tier signals a claude pid, and this row was read when
      // the job started. A restart since then (the first one, before a retry
      // on a restored build) has its keepalive start a new claude, and the old
      // pid is gone or someone else's (review of #396, round 5). Verified
      // again just before every signal, the F6 rule the sweep uses; none is
      // sent when it cannot be.
      if (row.keepalive && row.supervisor !== 'launcher-live') {
        const verifyNow = () =>
          verifyKeepaliveMarker({
            platform,
            home,
            assistantId: row.assistantId,
            readFile: (path) => fs.readFile(path),
            pidAlive: ctx.pidAlive ?? defaultPidAlive,
            execSync: ctx.execSync ?? defaultExecSync,
            now: now(),
            uid: Number.isInteger(ctx.uid) ? ctx.uid : null,
            cwd: row.cwd,
            agentStatePath: joinDir(row.pluginStateDir, AGENT_STATE_FILE_NAME),
          })
        // After a restart the keepalive script exits and launchd starts a new
        // one, which declares its new claude seconds later (round 6): wait for
        // that, bounded. The last check and the signal below run with no
        // await between them, so nothing else runs in that gap.
        let again = verifyNow()
        const waitUntil = now() + KEEPALIVE_DECLARE_WAIT_MS
        // A pass cap as verifyAgent has: a clock that never reaches the end
        // (stepped back, or a sleep that does not advance it) still stops.
        const maxPasses = Math.ceil(KEEPALIVE_DECLARE_WAIT_MS / KEEPALIVE_DECLARE_POLL_MS)
        let passes = 0
        while (!again && now() < waitUntil && !pastDeadline() && passes < maxPasses) {
          passes += 1
          await sleep(KEEPALIVE_DECLARE_POLL_MS)
          again = verifyNow()
        }
        if (!again) {
          log(`restart ${row.assistantId}: its keepalive claude could not be verified just now; no signal sent`)
          return { ok: false, how: 'keepalive', message: 'keepalive_unverified_now' }
        }
        row = { ...row, keepalive: again }
      }
      const out = await restartAgent(row, {
        platform,
        pluginRoot: observed.pluginRoot,
        nodePath: ctx.nodePath,
        fs,
        exec,
        spawnDetached: ctx.spawnDetached,
        now,
        env,
        uid: ctx.uid,
        hasTmux: ctx.hasTmux,
        hasScript: ctx.hasScript,
        hasCommand: ctx.hasCommand,
        kill: ctx.kill,
        pidAlive: ctx.pidAlive,
      })
      log(`restart ${row.assistantId} via ${out.how} (planned ${via ?? 'auto'}): ${out.ok ? 'ok' : 'FAILED'} ${out.message}`)
      return out
    },
    // Asked once before anything is installed: an agent that is already deaf
    // must not roll a good install back (lib/agent-verify.mjs proveLiveBefore).
    proveLiveBefore: async (agent, { timeoutMs } = {}) => {
      if (pastDeadline()) return { live: null, detail: 'job_deadline_exceeded' }
      const row = rowFor(agent)
      if (!row) return { live: null, detail: `agent_not_in_inventory:${agent?.assistantId ?? '?'}` }
      const out = await proveLiveBefore(row, { fs, now, sleep, timeoutMs, log, pidAlive: ctx.pidAlive })
      log(`live before ${row.assistantId}: ${out.live === true ? 'answers' : out.live === false ? 'DEAF' : 'unknown'} ${out.detail}`)
      return { live: out.live, detail: out.detail }
    },
    // Read again for an agent that did not answer, so a late answer counts;
    // bootedAt lets the executor tell the old session's answer from the new boot's.
    readLastLiveAt: async (agent) => {
      const row = rowFor(agent)
      if (!row || typeof row.liveMarkerPath !== 'string' || row.liveMarkerPath === '') return null
      const marker = parseLiveMarker(fs.readFile(row.liveMarkerPath))
      return marker ? { lastLiveAt: marker.lastLiveAt ?? null, bootedAt: marker.bootedAt ?? null } : null
    },
    verifyAgent: async (agent, { restartedAtMs, timeoutMs } = {}) => {
      if (pastDeadline()) return { ok: false, evidence: '', message: 'job_deadline_exceeded' }
      const row = rowFor(agent)
      if (!row) return { ok: false, evidence: '', message: `agent_not_in_inventory:${agent?.assistantId ?? '?'}` }
      const out = await verifyAgent(row, { restartedAtMs, fs, now, sleep, timeoutMs: timeoutMs ?? ctx.verifyTimeoutMs, requestProbe: true, log })
      log(`verify ${row.assistantId}: ${out.ok ? 'live' : 'FAILED'} ${out.message} ${evidenceString(out.evidence)}`)
      return { ok: out.ok, evidence: evidenceString(out.evidence), message: out.message }
    },
    now,
    sleep,
    staggerMs: ctx.staggerMs,
    verifyTimeoutMs: ctx.verifyTimeoutMs,
    log,
  }
  const report = async (stepId, payload) => {
    steps.update(stepId, payload)
    await ctx.heartbeatIfDue()
    await post('running', steps, { targetVersion: plan.targetVersion ?? undefined })
  }
  const result = await modules.executePlan(plan, deps, report)
  steps.absorb(result.steps)
  let terminal = result.ok ? 'done' : result.rolledBack ? 'rolled_back' : 'failed'
  let exitCode = null
  let message = result.failedStep ? `${result.failedStep.kind}:${result.failedStep.message}` : terminal === 'done' ? (pluginChanged(result) ? 'updated' : 'reconciled') : undefined

  if (result.ok) {
    // Re-observe the plugin root (a marketplace update moved the cache dir).
    let currentRoot = observed.pluginRoot
    try {
      const again = await modules.observeMarketplaceInstall({ configDir: observed.configDir, readFile: deps.fs.readFile, exists: fs.exists })
      if (observed.installMethod === 'marketplace' && again.installed?.installPath) currentRoot = again.installed.installPath
    } catch {
      // keep the pre-run root
    }
    const refresh = await maybeRefreshWatcher({ ctx, home, fs, now, manifest, pluginRoot: currentRoot, platform, log })
    if (refresh.needed) {
      // 'skipped', not 'failed', when the watcher could not refresh ITSELF. The plugin update the
      // user asked for has already happened; this row is about the watcher's own bundle. A red row
      // under a green headline reads as a failed update, which it is not.
      steps.add({
        id: 'refresh_watcher',
        kind: 'refresh_watcher',
        state: refresh.ok ? 'ok' : 'skipped',
        message: refresh.message,
      })
      // And it must NEVER rewrite the job's own message when the job succeeded. That line turned a
      // successful update into one reporting a watcher-internal reason, on the one machine shape
      // where the plugin root cannot be resolved. The row above still carries the detail.
      if (!refresh.ok && !result.ok) message = refresh.message
      else if (refresh.ok) exitCode = refresh.exitCode
    }
  }
  await post(terminal, steps, {
    ...(result.failedStep ? { failedStep: { id: result.failedStep.id, kind: result.failedStep.kind, ...(result.failedStep.target ? { target: result.failedStep.target } : {}), message: clip(result.failedStep.message) } } : {}),
    targetVersion: result.targetVersion ?? plan.targetVersion ?? undefined,
    ...(message ? { message } : {}),
  })
  log(`job ${rpcId}: ${terminal}${result.failedStep ? ` at ${result.failedStep.id} (${result.failedStep.message})` : ''}`)
  // Agents a rollback could not restart on the restored version stay on the rejected build (round 6).
  if (Array.isArray(result.notRestored) && result.notRestored.length > 0) log(`job ${rpcId}: left on the rejected build: ${result.notRestored.join(', ')}`)
  if (!result.ok && typeof modules.buildFailureDiagnostics === 'function' && typeof modules.postFailureDiagnostics === 'function') {
    try {
      const diagnostics = modules.buildFailureDiagnostics({
        plan,
        result,
        state: observed.state,
        platform,
        installMethod: observed.installMethod,
        pluginVersion: observed.state.runningVersion,
        targetVersion: result.targetVersion ?? plan.targetVersion ?? null,
        cliVersion: null,
        nodeVersion: process.version,
        watcherVersion: manifest?.version ?? null,
        home,
        username: ctx.username,
      })
      await modules.postFailureDiagnostics((path, body) => client.post(path, body), diagnostics)
    } catch (err) {
      log(`diagnostics post failed: ${shortError(err)}`)
    }
  }
  return { state: terminal, exitCode }
}

// -- The checkup job (check up plan 4.2, packet P3) -------------------------------------------------

/** What the checkup's update or repair never hands the executor: it restarts and verifies through its own gate. */
const CHECKUP_PROCESS_STEP_KINDS = new Set(['restart_agent', 'verify_agent', 'manual_restart_required', 'refresh_watcher'])
/** A restart is not begun with less than this left of the pass: its verify needs the time. */
export const CHECKUP_MIN_RESTART_MS = 15_000
/** Kept back from the verify so the terminal report lands inside the pass. */
export const CHECKUP_REPORT_MARGIN_MS = 3_000

/**
 * The file half of C6 (`update`) and C7 (`repair`) for one agent: the reconcile planner's plan for
 * this agent alone, minus every step that touches a process. The checkup's own restart, gated by
 * the safe table and the budget, applies it.
 * @returns {Promise<{ ok: boolean, changed: boolean, message: string }>}
 */
async function runCheckupFileStep(ctx, { intent, assistantId, deadlineAt }) {
  const { log, now, sleep, fs, exec, env, home, platform, modules, manifest } = ctx
  let observed
  try {
    observed = await observeMachine({
      home,
      env,
      platform,
      fs,
      exec,
      pidAlive: ctx.pidAlive,
      readPublishedTag: ctx.readPublishedTag,
      modules,
      manifest,
      targets: [assistantId],
      intent,
      pluginRootOverride: ctx.pluginRootOverride,
      log,
      execSync: ctx.execSync ?? defaultExecSync,
    })
  } catch (err) {
    return { ok: false, changed: false, message: `observe_failed:${shortError(err)}` }
  }
  if (Array.isArray(observed.configDirMismatch) && observed.configDirMismatch.length) return { ok: false, changed: false, message: 'config_dir_mismatch' }
  const plan = modules.planMachine(observed.state)
  if (plan.verdict === 'blocked') return { ok: false, changed: false, message: String(plan.reason ?? 'blocked') }
  const fileSteps = (Array.isArray(plan.steps) ? plan.steps : []).filter((s) => !CHECKUP_PROCESS_STEP_KINDS.has(s?.kind))
  if (plan.verdict === 'nothing_to_do' || fileSteps.length === 0) return { ok: true, changed: false, message: 'nothing_to_install' }
  log(`checkup ${assistantId}: ${intent} ${fileSteps.map((s) => s.kind).join(',')} target=${plan.targetVersion ?? 'unknown'}`)
  const pastDeadline = () => now() > deadlineAt
  const deps = {
    cli: (args, opts = {}) =>
      pastDeadline()
        ? Promise.resolve({ code: null, stdout: '', stderr: 'job_deadline_exceeded', timedOut: true })
        : modules.runClaudeCli(args, { timeoutMs: Math.min(opts.timeoutMs ?? deadlineAt - now(), Math.max(1, deadlineAt - now())), env, platform }),
    fs: typeof modules.executorFs === 'function' ? modules.executorFs() : executorFsFrom(fs),
    home,
    configDir: observed.configDir,
    platform,
    localAppData: String(env.LOCALAPPDATA ?? '').trim() || null,
    installMethod: observed.installMethod,
    pluginRoot: observed.pluginRoot,
    clone: { targetCommit: observed.state.clone?.targetCommit ?? null },
    git: async (args, cwd) =>
      pastDeadline()
        ? { code: null, stdout: '', stderr: 'job_deadline_exceeded', timedOut: true }
        : toCliResult(await exec('git', args, { cwd: cwd || observed.pluginRoot, timeoutMs: Math.min(GIT_TIMEOUT_MS, Math.max(1, deadlineAt - now())) })),
    agents: observed.agents,
    restartAgent: async () => ({ ok: false, how: 'none', message: 'checkup_restarts_through_its_own_gate' }),
    verifyAgent: async () => ({ ok: false, evidence: '', message: 'checkup_verifies_through_its_own_gate' }),
    now,
    sleep,
    staggerMs: ctx.staggerMs,
    verifyTimeoutMs: ctx.verifyTimeoutMs,
    log,
  }
  const result = await modules.executePlan({ ...plan, steps: fileSteps }, deps, async () => {
    await ctx.heartbeatIfDue?.()
  })
  if (!result.ok) {
    return { ok: false, changed: false, message: result.failedStep ? `${result.failedStep.kind}:${result.failedStep.message}` : result.rolledBack ? 'rolled_back' : 'failed' }
  }
  const changed = pluginChanged(result)
  const version = result.targetVersion ?? plan.targetVersion ?? null
  return { ok: true, changed, message: changed ? `installed ${version ?? 'the latest'}` : 'nothing_to_install' }
}

const FREE_LIMIT_HELD = 'Not pressed (one_enter_per_hour): Enter was pressed on its usage limit screen less than an hour ago.'
// Why an approved Enter did not go out (lib/watcher-limit.mjs freeLimitFor, lib/limit-keys.mjs pressEnterOnce).
const NOT_PRESSED_WORDS = {
  screen_changed: 'Did not press: the screen changed before the key.',
  record_unsaved: 'Did not press: the Enter could not be recorded on disk first, so no key was sent.',
  // The helper was cut off after it was started: the key may or may not have gone out.
  helper_timed_out: 'The Windows helper timed out; the Enter may have reached its window. The next try is an hour away.',
  // tmux send-keys failed, or was cut off by its timeout after it started.
  inject_failed: 'The Enter could not be confirmed sent (inject_failed). The next try is an hour away.',
}

/**
 * The checkup's words for the limit watch's outcome (lib/watcher-limit.mjs freeLimitFor): the step's
 * state, the DTO outcome, and the detail the owner reads.
 * @returns {{ step: 'ok' | 'skip' | 'fail', outcome: 'fixed' | 'not_fixed' | 'skipped', detail: string }}
 */
export function freeLimitResult(out) {
  const back = out.how ? ` (usage is back: ${out.how})` : ''
  const why = out.reason ? ` (${out.reason})` : ''
  switch (out.outcome) {
    case 'freed':
      return { step: 'ok', outcome: 'fixed', detail: `Pressed Enter once on its usage limit screen${back}; it answered at ${new Date(out.answeredAtMs ?? out.pressedAtMs).toISOString()}.` }
    case 'closed':
      return { step: 'ok', outcome: 'fixed', detail: `Pressed Enter once on its usage limit screen${back}; the screen closed and it answers the next message.` }
    case 'still_limited':
      return { step: 'ok', outcome: 'not_fixed', detail: 'Pressed Enter once on its usage limit screen, but Claude still refuses on this login; the watcher now waits for the limit to reset.' }
    case 'not_taken':
      return { step: 'fail', outcome: 'not_fixed', detail: 'Pressed Enter once on its usage limit screen, but the screen did not close. Tap Restart now, or press Enter in its window.' }
    case 'not_pressed':
      return { step: 'fail', outcome: 'not_fixed', detail: NOT_PRESSED_WORDS[out.reason] ?? `Did not press${why}.` }
    case 'cannot_press':
      return { step: 'fail', outcome: 'not_fixed', detail: `Could not press Enter here${why}. Tap Restart now, or press Enter on Stop and wait for limit to reset in its window.` }
    case 'waiting':
      return { step: 'skip', outcome: 'skipped', detail: FREE_LIMIT_HELD }
    default:
      return { step: 'skip', outcome: 'skipped', detail: `Nothing pressed (${out.outcome}${out.reason ? `:${out.reason}` : ''}).` }
  }
}

/**
 * The check up of an agent whose login file is missing on this computer (board row 23415823): the
 * pass ran and found ONE cause, `login_file_missing`, which only the owner can fix by pairing again.
 * Reported like the other causes the watcher may not fix (C8 login_expired): a finding with the card
 * words as its `fix`, one `report` action, and `done`, so the server keeps the reason on the row
 * instead of a refusal. Nothing is restarted: without its login the agent cannot connect.
 */
async function reportLostLogin({ steps, post, log, rpcId, id, evidence }) {
  steps.begin('observe')
  steps.ok('observe', `found ${LOGIN_FILE_MISSING}`)
  steps.add({ id: 'a1-report', kind: 'report', target: id, state: 'ok', message: LOGIN_FILE_MISSING })
  const findings = [{ cause: LOGIN_FILE_MISSING, target: id, status: 'FAIL', detail: clip(lostLoginDetail(evidence), CHECKUP_DETAIL_MAX), fix: LOGIN_FILE_MISSING_WORDS }]
  const actions = [{ cause: LOGIN_FILE_MISSING, target: id, did: 'report', outcome: 'not_fixed', detail: clip(`${LOGIN_FILE_MISSING_WORDS} ${PAIR_AGAIN_FIX}`, CHECKUP_DETAIL_MAX) }]
  const message = `checkup: found ${LOGIN_FILE_MISSING}; fixed 0, reported 1, not fixed yet 0, failed 0`
  log(`checkup ${id}: ${LOGIN_FILE_MISSING} (no credentials-${id}.json; this computer keeps ${evidence.join(', ')})`)
  await post('done', { findings, actions, message })
  log(`checkup ${rpcId} (${id}): done; ${message}`)
  return { state: 'done', exitCode: null }
}

/**
 * The checkup job for ONE agent: observe, plan (checkupPass), execute only the planned safe steps,
 * verify by the boot hello, and post progress after every step. The terminal report carries the
 * findings and the actions in the backend's DTO shape (packet P1), inside the pass deadline.
 *   report          C8, C9 and every cause the watcher may not fix: the owner's words, not_fixed.
 *   free_limit      C9 with usage back (Kc 2026-11-01): ONE Enter on the limit screen it read, at most
 *                   once an hour, verified by a fresh turn inside the pass (lib/watcher-limit.mjs).
 *   update/repair   C6, C7: file steps only (runCheckupFileStep).
 *   restart/start   C3, C4, C5 and the restart that applies an update: through the real restart
 *                   ladder, spent on the agent's keep-alive record BEFORE the act (one per 30 min,
 *                   three attempts, shared with the sweep). A step the plan held is skipped with its
 *                   reason; a failed update takes C6 and C7 off the restart.
 *   verify          the boot hello, bounded by what is left of the pass.
 * @returns {Promise<{ state: string, exitCode: null }>}
 */
export async function runCheckupJob(ctx, rpcId, job) {
  const { client, log, now, sleep, fs, exec, env, home, platform, modules, manifest } = ctx
  const deadlineAt = now() + (ctx.checkupDeadlineMs ?? PASS_DEADLINE_MS)
  const steps = new StepLedger([{ id: 'observe', kind: 'observe' }])
  const post = (state, extra = {}) => client.progress(rpcId, { state, steps: steps.view(), ...extra, ...(extra.message ? { message: clip(extra.message) } : {}) })
  const refuse = async (message) => {
    steps.skip('observe', message)
    log(`checkup ${rpcId}: refused (${message})`)
    await post('failed', { message })
    return { state: 'failed', exitCode: null }
  }

  await post('planning')
  const target = checkupTarget(job)
  if (!target.ok) return refuse(target.message)
  const id = target.assistantId
  const row = listAgents({ home, env, platform, fs, pidAlive: ctx.pidAlive, execSync: ctx.execSync ?? defaultExecSync, now: now(), uid: Number.isInteger(ctx.uid) ? ctx.uid : null }).find(
    (a) => a.assistantId === id,
  )
  if (!row) {
    // Not listed: no login file and no loaded job runs it from a folder. A lost login (board row
    // 23415823) only when its own records are here AND the server places its pairing on this
    // computer; a login that moved to another computer, or anything the server cannot vouch for,
    // stays agent_not_on_this_machine (lib/lost-login.mjs).
    const unlisted = await lostLoginHere({ home, env, platform, fs, assistantId: id, now: now(), pidAlive: ctx.pidAlive ?? defaultPidAlive, ask: () => client.get(KEEPALIVE_ENDPOINT) })
    if (!unlisted.lost) {
      if (unlisted.server) log(`checkup ${id}: records here (${unlisted.evidence.join(', ')}), but the server does not place its pairing on this computer (${unlisted.server}); not named a lost login`)
      return refuse(`agent_not_on_this_machine:${id}`)
    }
    return reportLostLogin({ steps, post, log, rpcId, id, evidence: unlisted.evidence })
  }
  // The keep-alive a restart would SIGTERM, as listAgents just confirmed it: pid and start time of its
  // script and its claude, compared again right before the signal (review follow-up 2).
  const checkExecSync = ctx.execSync ?? defaultExecSync
  const keepaliveAtStart = keepaliveIdentity({ keepalive: row.keepalive, platform, execSync: checkExecSync })

  steps.begin('observe')
  // The limit watch, for C9: the same gates and the same one-Enter-per-hour record as the sweep's pass.
  const limitCtx = {
    home,
    env,
    platform,
    fs,
    exec,
    now,
    sleep,
    log,
    pidAlive: ctx.pidAlive,
    // The Windows console proof reads the process table (lib/watcher-limit.mjs provenConsole).
    execSync: ctx.execSync ?? defaultExecSync,
    tmuxPath: limitTmuxPath({ platform, env, home, fs, hasTmux: ctx.hasTmux }),
    helperDir: ctx.limitHelperDir ?? null,
    // Which Claude account is signed in (lib/claude-account-id.mjs); injected by tests.
    readAccount: ctx.readClaudeAccount,
    keepOnline: ctx.heartbeatIfDue,
  }
  let install
  let seen
  try {
    install = await observeInstall({ row, env, home, fs, modules, manifest, pluginRootOverride: ctx.pluginRootOverride })
    seen = await observeAgentForCheckup({ row, install, home, env, platform, fs, exec, now: now(), pidAlive: ctx.pidAlive, uid: Number.isInteger(ctx.uid) ? ctx.uid : null, realpath: ctx.realpath })
    if (seen.observation.transcriptError?.kind === 'rate_limit') seen.observation.limitFree = limitFreeObservation(row, limitCtx)
  } catch (err) {
    steps.fail('observe', shortError(err))
    await post('failed', { message: `observe_failed:${shortError(err)}` })
    return { state: 'failed', exitCode: null }
  }
  // Lone repair: an agent its owner switched off is never started by the Helper alone.
  // For a check up the app's Helper started with nobody pressing, this watcher asks the server's own
  // keep-alive list itself: an agent not on it (Always on off, the switch off, or no answer at all) gets
  // no start and no restart, and the check up says why. Only the server's answer now counts: on an error
  // or a slow reply the saved list, however young, cannot say the owner did not switch the agent off
  // since. The owner's press is never marked alone.
  if (checkupAlone(job)) {
    let kept = false
    let why = 'the keep-alive list could not be read'
    try {
      const consent = await fetchKeepAliveConsent({ fetchKeepAlive: () => client.get(KEEPALIVE_ENDPOINT), fs, home, now: now() })
      kept = consent.source === 'live' && consent.enabled === true && consent.assistantIds.includes(String(id))
      why = `switch ${consent.switchState}, list from ${consent.source}`
    } catch {
      kept = false
    }
    if (!kept) {
      seen.observation.notKeptAlone = true
      log(`checkup ${id}: started by the Helper alone, and this agent is not kept running here (${why}); nothing is started or restarted`)
    }
  }
  const pass = checkupPass(seen.observation)
  const obs = seen.observation
  const found = pass.findings.map((f) => causeToken(f.cause))
  steps.ok('observe', found.length ? `found ${found.join(', ')}` : 'no cause found')
  log(
    `checkup ${id}: claude=${obs.claudeAlive} daemon=${obs.daemonAlive} fresh=${obs.stateFresh} findings=${pass.findings.map((f) => `${f.cause}:${f.code}`).join(',') || 'none'} ` +
      `plan=${pass.actions.map((a) => `${a.action}:${a.outcome}${a.reason ? `(${a.reason})` : ''}`).join(',') || 'none'}`,
  )

  const kindOf = (a) => (a.action === 'restart' ? 'restart_agent' : a.action === 'start' ? 'start_agent' : a.action === 'verify' ? 'verify_agent' : a.action)
  const rows = pass.actions.map((action, i) => ({ action, kind: kindOf(action), id: `a${i + 1}-${kindOf(action)}` }))
  for (const r of rows) {
    const held = r.action.outcome === 'skipped'
    steps.add({ id: r.id, kind: r.kind, target: id, state: held ? 'skipped' : 'pending', ...(held ? { message: r.action.reason } : {}) })
  }
  await post('running')

  const wire = []
  const record = (causes, did, outcome, detail) => {
    for (const cause of causes) wire.push({ cause: causeToken(cause), target: id, did, outcome, detail: clip(detail, 400) })
  }
  let failedStep = null
  const failAt = (r, message) => {
    steps.fail(r.id, message)
    failedStep ??= { id: r.id, kind: r.kind, target: id, message: clip(message) }
  }
  const onlineSleep = async (ms) => {
    await sleep(ms)
    try {
      await ctx.heartbeatIfDue?.()
    } catch {
      // staying online is best effort
    }
  }
  let fileFailed = false
  let restarted = null
  /** @type {string[]} why a fix the pass found was held */
  const heldReasons = []

  for (const r of rows) {
    const a = r.action
    if (a.action === 'report') {
      steps.ok(r.id, a.code)
      record(a.causes, 'report', 'not_fixed', a.ownerAction?.text ?? a.code)
      continue
    }
    if (a.action === 'free_limit') {
      if (a.outcome === 'skipped') {
        record(a.causes, 'free_limit', 'skipped', FREE_LIMIT_HELD)
        continue
      }
      steps.begin(r.id)
      await post('running')
      const out = await freeLimitFor(row, limitCtx, { deadlineAt: deadlineAt - CHECKUP_REPORT_MARGIN_MS })
      log(`checkup ${id}: free_limit ${out.outcome}${out.reason ? ` (${out.reason})` : ''}`)
      const done = freeLimitResult(out)
      if (done.step === 'ok') steps.ok(r.id, out.outcome)
      else if (done.step === 'skip') steps.skip(r.id, out.outcome)
      else failAt(r, `${out.outcome}${out.reason ? `:${out.reason}` : ''}`)
      record(a.causes, 'free_limit', done.outcome, done.detail)
      await post('running')
      continue
    }
    if (a.action === 'update' || a.action === 'repair') {
      steps.begin(r.id)
      await post('running')
      const out = await runCheckupFileStep(ctx, { intent: a.action, assistantId: id, deadlineAt })
      if (!out.ok) {
        fileFailed = true
        failAt(r, out.message)
        record(a.causes, a.action, 'not_fixed', `The ${a.action} did not land (${out.message}).`)
      } else if (!out.changed) {
        steps.ok(r.id, out.message)
        record(a.causes, a.action, 'skipped', `Nothing to install (${out.message}); the restart picks up what is installed.`)
      } else {
        steps.ok(r.id, out.message)
        record(a.causes, a.action, 'fixed', a.action === 'repair' ? `Repaired the stalled update (${out.message}).` : `Updated the connector (${out.message}).`)
      }
      await post('running')
      continue
    }
    if (a.action === 'restart' || a.action === 'start') {
      if (a.outcome === 'skipped') {
        // A fix the pass found and did not run is NOT FIXED YET (helperwedge finding 2). Only the holds
        // the app shows as their own state stay a skipped step (HOLDS_KEPT_SKIPPED).
        heldReasons.push(a.reason)
        if (HOLDS_KEPT_SKIPPED.includes(a.reason)) record(a.causes, r.kind, 'skipped', heldDetail(a.reason, a.state))
        else record(a.causes, r.kind, 'not_fixed', notFixedYetDetail(a.reason))
        continue
      }
      // A restart planned to apply an update that did not land is no longer owed for it.
      const dropped = fileFailed ? a.causes.filter((c) => c === 'C6' || c === 'C7') : []
      const causes = a.causes.filter((c) => !dropped.includes(c))
      if (dropped.length) record(dropped, r.kind, 'skipped', heldDetail('update_not_applied', 'blocked'))
      if (causes.length === 0) {
        steps.skip(r.id, 'update_not_applied')
        continue
      }
      if (deadlineAt - now() < CHECKUP_MIN_RESTART_MS) {
        steps.skip(r.id, 'pass_deadline')
        heldReasons.push('pass_deadline')
        record(causes, r.kind, 'not_fixed', notFixedYetDetail('pass_deadline'))
        continue
      }
      steps.begin(r.id)
      await post('running')
      // The keep-alive tier SIGTERMs the claude this job confirmed when it began, and the update steps above
      // may have run for minutes since. It is confirmed again now, pid AND start time of its script and its
      // claude, with no await between this check and the signal; one that changed meanwhile (relaunched,
      // its pid taken by another process, a start no longer readable) is never signalled.
      if (restartTierFor(row, { platform, uid: Number.isInteger(ctx.uid) ? ctx.uid : null }) === 'keepalive') {
        const again = verifyKeepaliveMarker({
          platform,
          home,
          assistantId: id,
          readFile: (path) => fs.readFile(path),
          pidAlive: ctx.pidAlive ?? defaultPidAlive,
          execSync: checkExecSync,
          now: now(),
          uid: Number.isInteger(ctx.uid) ? ctx.uid : null,
          cwd: row.cwd,
          agentStatePath: joinDir(row.pluginStateDir, AGENT_STATE_FILE_NAME),
        })
        const kept = sameKeepalive(keepaliveAtStart, keepaliveIdentity({ keepalive: again, platform, execSync: checkExecSync }))
        if (!kept.same) {
          log(`checkup ${id}: its keep-alive changed since the check up began (${kept.why}); no signal sent`)
          failAt(r, 'keepalive_changed')
          record(causes, r.kind, 'not_fixed', `The ${a.action} was not sent: its keep-alive changed since the check up began (${kept.why}).`)
          continue
        }
      }
      // Spent BEFORE the act, on the record the sweep reads, so a watcher killed mid restart keeps it.
      const acted = spendCheckupRestart(readKeepAliveRecord(home, fs, id), now())
      writeKeepAliveRecord(home, fs, id, acted, now())
      // A wedged claude may be stopped or deaf to signals: woken first, ended if it outlives the grace.
      const wedge = causes.includes('C5') && a.action === 'restart' ? seen.claudes : []
      wakeAgentClaudes({ claudes: wedge, kill: ctx.kill, log, id, platform })
      const restartedAtMs = now()
      const out = await restartAgent(row, {
        platform,
        pluginRoot: install.pluginRoot,
        nodePath: ctx.nodePath,
        fs,
        exec,
        spawnDetached: ctx.spawnDetached,
        now,
        env,
        uid: ctx.uid,
        hasTmux: ctx.hasTmux,
        hasScript: ctx.hasScript,
        hasCommand: ctx.hasCommand,
        kill: ctx.kill,
        pidAlive: ctx.pidAlive,
      })
      log(`checkup ${id}: ${a.action} via ${out.how}: ${out.ok ? 'ok' : 'FAILED'} ${out.message}`)
      if (!out.ok) {
        failAt(r, out.message)
        record(causes, r.kind, 'not_fixed', `The ${a.action} failed (${out.message}).`)
        writeKeepAliveRecord(home, fs, id, advanceAgentRecord(acted, { state: 'failed', reason: clip(`restart_failed:${out.message}`, 120) }, now()), now())
        continue
      }
      if (wedge.length > 0) {
        await endOldClaudes({ claudes: wedge, kill: ctx.kill, pidAlive: ctx.pidAlive, sleep: onlineSleep, now, relist: relistFor(ctx), log, id, platform })
      }
      steps.ok(r.id, `via ${out.how}`)
      restarted = { causes, kind: r.kind, how: out.how, acted, restartedAtMs, verb: a.action === 'start' ? 'Started' : 'Restarted' }
      await post('running')
      continue
    }
    if (a.action === 'verify') {
      if (!restarted) {
        steps.skip(r.id, 'nothing_restarted')
        continue
      }
      steps.begin(r.id)
      await post('running')
      const timeoutMs = Math.max(0, Math.min(ctx.verifyTimeoutMs, deadlineAt - now() - CHECKUP_REPORT_MARGIN_MS))
      const verified = await verifyAgent(row, { restartedAtMs: restarted.restartedAtMs, fs, now, sleep: onlineSleep, timeoutMs, requestProbe: true, log })
      log(`checkup ${id}: verify ${verified.ok ? 'live' : 'FAILED'} ${verified.message} ${evidenceString(verified.evidence)}`)
      if (verified.ok) {
        steps.ok(r.id, `live ${evidenceString(verified.evidence)}`.trim())
        const at = verified.evidence?.lastLiveAt || new Date(now()).toISOString()
        record(restarted.causes, restarted.kind, 'fixed', `${restarted.verb} it (via ${restarted.how}); it answered at ${at}.`)
        writeKeepAliveRecord(home, fs, id, advanceAgentRecord(restarted.acted, { state: 'restarted', reason: clip(`checkup:${restarted.how}`, 120) }, now()), now())
      } else {
        failAt(r, verified.message)
        record(restarted.causes, restarted.kind, 'not_fixed', `${restarted.verb} it (via ${restarted.how}), but it did not answer: ${verified.message}.`)
        writeKeepAliveRecord(home, fs, id, advanceAgentRecord(restarted.acted, { state: 'failed', reason: clip(verified.message, 120) }, now()), now())
      }
      restarted = null
    }
  }

  const actions = wire.slice(0, MAX_CHECKUP_ACTIONS)
  const count = (outcome, did) => actions.filter((a) => a.outcome === outcome && (did ? a.did === did : a.did !== 'report')).length
  const notYet = heldReasons.length
  const failedCount = count('not_fixed') - actions.filter((a) => a.outcome === 'not_fixed' && a.did !== 'report' && a.detail.startsWith('Not fixed yet')).length
  const message = found.length
    ? `checkup: found ${found.join(', ')}; fixed ${count('fixed')}, reported ${count('not_fixed', 'report')}, not fixed yet ${notYet}` +
      `${notYet ? ` (held: ${[...new Set(heldReasons)].join(', ')})` : ''}, failed ${failedCount}`
    : 'checkup: no cause found'
  const terminal = failedStep ? 'failed' : 'done'
  await post(terminal, { findings: wireFindings(pass.findings, pass.actions, id), actions, message, ...(failedStep ? { failedStep } : {}) })
  log(`checkup ${rpcId} (${id}): ${terminal}; ${message}`)
  return { state: terminal, exitCode: null }
}

/** A fresh process listing for the restart's last check before a SIGKILL; null when it cannot be read. */
function relistFor(ctx) {
  return async () => {
    const snap = await listProcesses({ platform: ctx.platform, exec: ctx.exec, env: ctx.env })
    return snap.ok ? snap.processes : null
  }
}

// -- The owner's Restart (helperwedge item 5) --------------------------------------------------------

/** The whole Restart: the first verify, a start if the agent stayed down, its verify, and the report. */
export const OWNER_RESTART_DEADLINE_MS = 170_000
/** The first verify's share: a launcher relaunch answers in seconds, a cold start in under a minute. */
export const OWNER_RESTART_FIRST_VERIFY_MS = 75_000
/**
 * After the start the server is asked once more which service the agent runs on, only with at least
 * this much of the job's time left for the answer (RESTARTFIX7): a question that could not be answered
 * in so little is not asked, and the job's last word is never late for it.
 */
export const CHOSEN_BRAIN_ASK_MIN_MS = 500
/**
 * The least the first verify gets on a computer so slow that replacing a launcher afterwards would not
 * fit beside the whole of it: a launcher that acts answers well inside this, and that it does is far
 * the commoner case than one that has to be replaced.
 */
export const OWNER_RESTART_FIRST_VERIFY_MIN_MS = 45_000
/**
 * How long the agent's own service or task gets to bring it up before its launch record is tried: its
 * hoai claims the agent within seconds of a start, long before the agent answers. One that has come up
 * by then is waited for; the rest of the time is the launch record's.
 */
export const OWNER_RESTART_SUPERVISOR_MS = 20_000

/**
 * The owner's Restart for ONE agent (KC, msg 1048 220142): end its session and start it again,
 * resuming the same conversation, whatever its health. No check up, no safe moment, no turn hold,
 * no restart budget: the owner pressed it, and an agent that looks healthy can still be stuck where
 * nothing can be typed (a usage limit screen with no window). Only the owner's job (`requestedBy:
 * 'owner'`, which only the backend's owner route sets) for exactly one agent on this computer.
 *
 * RESTARTFIX5: it works from the agent's OWN start record and from nothing else (lib/start-record.mjs
 * says why). Nothing here works out how the agent was started: no shell start file, no environment read
 * out of `ps`, no service read back to guess what it would do.
 *
 *   observe   the agent's row and its own claude processes (proven by pin, folder or state; the check
 *             up's observer), never another agent's.
 *   record    the record the agent wrote of its own start (startRecordGate). None, or one older than
 *             what runs now: the owner is told so, and NOTHING is done. Unknown never counts as yes.
 *   prove     that the record still works now, before anything is ended (agent-restart.mjs
 *             proveStartRecord): its folder is there, its node and its claude run, the plugin is on disk,
 *             and the account the Helper's own start would have is COMPARED with the recorded one. A no
 *             on folder, node, claude or plugin: nothing is done and the owner is told which.
 *   ask       a live launcher first (it is the record's writer: the gate held it to that). It starts its
 *             own claude again with the account it holds in memory, resuming the pinned session. Its
 *             claude is woken (SIGCONT), and ended with SIGKILL if it is still the same process after
 *             the grace AND something proven can start the agent again.
 *
 * With nobody to ask, or when the one asked did not carry it out:
 *
 *   end       its proven launcher, claude and daemon (lib/launcher-takeover.mjs), only when the start
 *             that follows is proven: by the Helper from the record (the whole proof held), or by the
 *             service or task the record says made this start, unchanged since (serviceMadeStart). A
 *             service that did NOT make this start would start the agent in the Helper's place under an
 *             account nobody recorded: what runs is then left as it is, and the owner is told.
 *   start     that service or task, when it made the recorded start; else the start that was proven
 *             (startFromRecord), with the launcher of the CURRENT plugin. A service or task that accepted
 *             the start is no proof: nothing of the agent up in OWNER_RESTART_SUPERVISOR_MS leaves the
 *             start to the record, which always keeps CHECKUP_MIN_RESTART_MS of the job's time. Two
 *             starts never make two sessions: only one launcher can claim an agent (bin/hoai-core.mjs
 *             decideSupervisorArming).
 *   check     `done` only when the agent answered AND the record it wrote at its new start names the
 *             same folder and account (afterStartDifferences). Else `failed`, saying what differs.
 *
 * An agent found down after it was asked goes straight to the start: there is nothing left to end.
 * The job ends `done` only on that check, else `failed` with the step and a plain reason.
 *
 * The keep-alive record gets the restart (so the sweep does not add its own on top), or that it
 * failed, and none of the Helper's budget is spent: attempts are left as they were.
 * @returns {Promise<{ state: string, exitCode: null }>}
 */
export async function runOwnerRestartJob(ctx, rpcId, job) {
  const { client, log, now, sleep, fs, exec, env, home, platform, modules, manifest } = ctx
  const startedAt = now()
  const deadlineAt = startedAt + (ctx.ownerRestartDeadlineMs ?? OWNER_RESTART_DEADLINE_MS)
  const steps = new StepLedger([{ id: 'observe', kind: 'observe' }])
  const post = (state, extra = {}) => client.progress(rpcId, { state, steps: steps.view(), ...extra, ...(extra.message ? { message: clip(extra.message) } : {}) })
  // The job's last word: the step that failed and why, which machine_job_state hands the app. The app's
  // server reads the first words of a message to tell "not back" from "nothing was touched"
  // (helper-state.ts OWNER_RESTART_STILL_DOWN_PREFIXES), so those stay exactly as they are.
  const fail = async (message, stepId = 'observe') => {
    log(`restart ${rpcId}: ${message}`)
    const step = steps.find(stepId)
    await post('failed', { failedStep: { id: step.id, kind: step.kind, ...(step.target ? { target: step.target } : {}), message: clip(message) }, message })
    return { state: 'failed', exitCode: null }
  }
  await post('planning')
  const target = ownerRestartTarget(job)
  if (!target.ok) {
    steps.skip('observe', target.message)
    return fail(target.message)
  }
  const id = target.assistantId
  const uid = Number.isInteger(ctx.uid) ? ctx.uid : null
  const rowNow = () =>
    listAgents({ home, env, platform, fs, pidAlive: ctx.pidAlive, execSync: ctx.execSync ?? defaultExecSync, now: now(), uid }).find((a) => a.assistantId === id) ?? null
  const row = rowNow()
  if (!row) {
    // A lost login file is named as such (board row 23415823), by the same rule as the check up: its
    // records here AND the server placing its pairing on this computer. A restart cannot bring an
    // agent back without its login, so nothing is touched either way.
    const unlisted = await lostLoginHere({ home, env, platform, fs, assistantId: id, now: now(), pidAlive: ctx.pidAlive ?? defaultPidAlive, ask: () => client.get(KEEPALIVE_ENDPOINT) })
    if (!unlisted.lost && unlisted.server) log(`restart ${id}: records here, but the server does not place its pairing on this computer (${unlisted.server}); not named a lost login`)
    const lost = unlisted.lost
    const why = lost ? `${LOGIN_FILE_MISSING}:${id}` : `agent_not_on_this_machine:${id}`
    steps.skip('observe', why)
    return fail(why)
  }
  steps.begin('observe')
  let install
  let seen
  // How long this computer took to list its processes, just now: what every later listing is budgeted at.
  let listMs = 0
  try {
    install = await observeInstall({ row, env, home, fs, modules, manifest, pluginRootOverride: ctx.pluginRootOverride })
    const listedAt = now()
    seen = await observeAgentForCheckup({ row, install, home, env, platform, fs, exec, now: now(), pidAlive: ctx.pidAlive, uid, realpath: ctx.realpath })
    listMs = Math.max(0, now() - listedAt)
  } catch (err) {
    steps.fail('observe', shortError(err))
    return fail(`observe_failed:${shortError(err)}`)
  }
  steps.ok('observe', `claude ${seen.claudes.map((c) => c.pid).join(',') || 'none'}`)
  log(`restart ${id}: owner restart; claude=${seen.claudes.map((c) => c.pid).join(',') || 'none'} daemon=${seen.daemonPid ?? 'none'}`)
  steps.add({ id: 'restart', kind: 'restart_agent', target: id, state: 'pending' })
  steps.add({ id: 'verify', kind: 'verify_agent', target: id, state: 'pending' })
  await post('running')

  const onlineSleep = async (ms) => {
    await sleep(ms)
    try {
      await ctx.heartbeatIfDue?.()
    } catch {
      // staying online is best effort
    }
  }
  const execSync = ctx.execSync ?? defaultExecSync
  const restartDeps = () => ({
    platform,
    pluginRoot: install.pluginRoot,
    nodePath: ctx.nodePath,
    fs,
    exec,
    spawnDetached: ctx.spawnDetached,
    now,
    env,
    uid: ctx.uid,
    hasTmux: ctx.hasTmux,
    hasScript: ctx.hasScript,
    hasCommand: ctx.hasCommand,
    kill: ctx.kill,
    pidAlive: ctx.pidAlive,
    // The launcher's cap of three an hour is for self updates, never for a person's press.
    requestedBy: OWNER_RESTART_BY,
  })
  const note = (how, atMs) => {
    const prev = readKeepAliveRecord(home, fs, id)
    writeKeepAliveRecord(home, fs, id, advanceAgentRecord({ ...(prev ?? {}), lastRestartAt: new Date(atMs).toISOString() }, { state: 'restarted', reason: 'owner_restart' }, now()), now())
    log(`restart ${id}: owner restart via ${how}`)
  }
  // The heartbeat carries this record: an agent that did not come back is never left there as restarted.
  const noteFailed = (reason) => writeKeepAliveRecord(home, fs, id, advanceAgentRecord(readKeepAliveRecord(home, fs, id), { state: 'failed', reason: clip(reason, 120) }, now()), now())
  const verifyFor = async (r, stepId, restartedAtMs, timeoutMs) => {
    steps.begin(stepId)
    await post('running')
    // Never 0, which verifyAgent takes for its own default of two minutes.
    const out = await verifyAgent(r, { restartedAtMs, fs, now, sleep: onlineSleep, timeoutMs: Math.max(1, timeoutMs), requestProbe: true, log })
    log(`restart ${id}: verify ${out.ok ? 'live' : 'FAILED'} ${out.message} ${evidenceString(out.evidence)}`)
    return out
  }

  /** What a `done` adds when the agent that answered does not run the plugin on disk. */
  const stillOld = (p) => {
    const old = staleVersion({ ...p, install, fs, now: now(), pidAlive: ctx.pidAlive })
    return old ? `; still on plugin ${old.running}, not ${old.installed}` : ''
  }

  steps.begin('restart')
  await post('running')
  const claimNow = () => fs.readFile(joinDir(row.stateDir, SUPERVISOR_FILE_NAME))
  const oldClaim = claimNow()
  /** The old session's own launcher, claude or daemon still runs. */
  const oldRuns = () => seen.claudes.some((c) => ctx.pidAlive(c.pid)) || (seen.daemonPid !== null && ctx.pidAlive(seen.daemonPid)) || (claimNow() === oldClaim && (rowNow()?.launcherLive ?? false))
  const leftAsItIs = (why) => (oldRuns() ? `${why}, so its old session was left as it is` : why)
  const notRestarted = (why) => {
    steps.fail('restart', why)
    steps.skip('verify', 'nothing_restarted')
    return fail(`not back: the restart failed (${why})`, 'restart')
  }
  // The owner reads WHY (lib/restart-notice.mjs): the app has one sentence for every Restart that failed,
  // so the reason is left for the agent's own daemon to say in the owner's chat. Tokens and the names of
  // settings only. A note of an earlier press goes first: only this press is worth a word.
  const noticePath = joinDir(row.stateDir, RESTART_NOTICE_FILE_NAME)
  let told = false
  const tell = (reason, what = [], names = [], touched = false) => {
    told = true
    try {
      const key = String(rpcId).replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 80) || 'restart'
      fs.writeFile(noticePath, `${JSON.stringify(buildRestartNotice({ key, at: now(), reason, what, names, touched }))}\n`, { mode: 0o600 })
    } catch {
      // the owner still has the app's sentence
    }
  }
  const untell = () => {
    try {
      if (fs.exists(noticePath)) fs.rm(noticePath)
    } catch {
      // a note that cannot be removed is said once and removed by the daemon
    }
    told = false
  }
  untell()

  // Rule 2: the agent's own record of how it was started, held to what runs now. None, and nothing is done.
  const readRecord = () => parseStartRecord(fs.readFile(joinDir(row.stateDir, START_RECORD_FILE_NAME)), id)
  const record = readRecord()
  const launcherNow = readLauncher({ row, platform, fs, execSync, now: now(), pidAlive: ctx.pidAlive })
  const noRecord = startRecordGate({
    record,
    launcher: launcherNow,
    claudes: seen.claudes,
    daemonAlive: seen.daemonPid !== null,
    listed: seen.listed,
    // The launch note as it was written, not as the list of agents kept it: that list drops one whose
    // folder is gone, names another agent, or names none beside a second paired agent, and WHEN the
    // note was written says a later start made no record whatever its folder looks like now.
    recipe: row.recipe ?? parseLaunchRecipe(fs.readFile(joinDir(row.stateDir, LAUNCH_RECIPE_FILE_NAME))),
    // Linux: a clock set since the agent started moves every start the process list reports, not the record.
    clock: { nowMs: now(), boot: readBootClock({ platform, readFile: fs.readFile }) },
  })
  if (noRecord) {
    steps.fail('restart', noRecord)
    steps.skip('verify', 'nothing_restarted')
    tell(noRecord === NO_START_RECORD ? 'no_record' : 'unsure')
    return fail(noRecord, 'restart')
  }
  // Rule 3: the record is proven to work now, before anything is ended or even asked. The agent's own
  // processes are named, so that a claude in its folder that is NOT its own is seen for what it is.
  const ownPids = [launcherNow?.pid, ...seen.claudes.map((c) => c.pid), seen.daemonPid].filter((pid) => Number.isInteger(pid))
  /**
   * The claudes the agent itself started that run in its own folder, as one look at this computer shows
   * them: each with its pid, its command and its start, while it is still its parent's child. Such a one
   * outlives the session and would keep the next launcher waiting, so it is ended with the session, each
   * only when it is still the same process then (RESTARTFIX7, the review's finding 4). Nothing else that
   * runs below the agent is (RESTARTFIX8, the review's finding 1): not another person's lane, which the
   * agent's connector starts, not another agent it started, and not a claude in another folder, which
   * no start waits for. None on Windows either, where no start waits for another claude at all
   * (lib/process-tree.mjs ownClaudesInFolder holds all of it).
   * Null when this computer, asked twice, does not say where one of them runs (RESTARTFIX9, the review's
   * finding 2). `known`: the ones an earlier look was told of, which are not asked about again.
   */
  const launcherRow = (seen.processes ?? []).find((p) => p.pid === launcherNow?.pid) ?? null
  const rootsIn = (look) => {
    const named = [...look.claudes.map((c) => c.pid), look.daemonPid]
    return [...(launcherRow ? [launcherRow] : []), ...(look.processes ?? []).filter((p) => named.includes(p.pid))]
  }
  const ownBelowIn = (look, later = {}) =>
    ownClaudesInFolder({ processes: look.processes, roots: rootsIn(look), cwd: record.cwd, platform, exec, realpath: ctx.realpath, pidAlive: ctx.pidAlive, ...later })
  const FOLDER_UNTOLD = 'this computer did not say in which folder a Claude Code the agent started itself runs, and one in its own folder would keep the new start waiting'
  const ownAtFirst = await ownBelowIn(seen)
  /**
   * Which service the owner's choice gives the agent now, asked of the server as its launcher asks it,
   * with the agent's own pairing (agent-restart.mjs chosenBrainNow): a provider's fingerprint, or its
   * Claude account. Asked before anything is ended, because a launcher of a provider agent that gets no
   * answer starts nothing; and what its claude is held to afterwards. No answer is no answer, never a yes.
   * `timeoutMs`: how long this answer may take, for a question asked late in the job.
   */
  const askChosenBrain = (timeoutMs = CHOSEN_BRAIN_ASK_MS) =>
    (ctx.chosenBrainNow ?? chosenBrainNow)({ assistantId: id, home, pairingPath: record.logins?.pairingPath ?? null, fs, fetch: ctx.fetch, env, timeoutMs })
  let chosenBrain = await askChosenBrain()
  if (!chosenBrain.ok) log(`restart ${id}: the server did not say which service it runs on (${chosenBrain.reason}${chosenBrain.denied ? ', refused' : ''})`)
  const graceMs = ctx.sessionEndGraceMs ?? SESSION_END_GRACE_MS
  const firstMs = ctx.ownerRestartFirstVerifyMs ?? OWNER_RESTART_FIRST_VERIFY_MS
  const leftMs = () => deadlineAt - now() - CHECKUP_REPORT_MARGIN_MS
  /**
   * What ending an old session can take (endOldSession): its grace, and four looks at this computer's
   * processes (which programs are its own, twice; who is left after the grace; who after SIGKILL). On a
   * computer that takes ten seconds for one look that is fifty, not ten: budgeted at the grace alone,
   * a job with a service command that hung and a launcher that would not end ran to 192 s of its 170
   * (RESTARTFIX6, the review's item 10). Nothing that takes this long is begun without the time for it.
   * The one question where the agent's own claudes run (ownBelowIn) is left out: set aside as well, it
   * kept agents down for want of time that would have come back, and no job ran past its time without it.
   */
  const endCostMs = graceMs + 4 * listMs
  /**
   * The second question where everybody else's claudes run (proveStartRecord), before anything is ended,
   * takes only time that bringing the agent back does not need (RESTARTFIX10, the review's finding 1):
   * ending its session, the first verify's whole share, one more look at this computer, which meets the
   * same question and can wait as long as the first one did, and one start. Round 9 asked without a look
   * at the clock: after a question that hung for its 30 s, the start that follows a launcher that did not
   * bring the agent back no longer fitted, and an agent that round 8 brought back stayed down.
   */
  const spareForOthersMs = (firstTookMs) => leftMs() - (endCostMs + firstMs + 2 * VERIFY_POLL_MS + firstTookMs + CHECKUP_MIN_RESTART_MS)
  const proof = await proveStartRecord(row, record, {
    ...restartDeps(),
    processes: seen.processes ?? null,
    ownPids,
    realpath: ctx.realpath,
    home,
    checkAccountStart: ctx.checkAccountStart,
    chosenBrain,
    spareMs: spareForOthersMs,
  })
  /** The part of the proof that did not hold, as the owner's note names it. */
  const unproven = proof.ok ? null : { what: proof.failed === 'unnamed' ? 'folder_unnamed' : proof.failed, names: proof.names ?? [] }
  if (!proof.ok) log(`restart ${id}: its start record does not prove a start by the Helper (${proof.failed}): ${proof.why}`)
  if (!proof.base) {
    tell('not_started', [unproven.what], unproven.names)
    return notRestarted(leftAsItIs(proof.why))
  }
  // Not known is not "elsewhere": one of its own claudes may sit in its folder, and every start would wait
  // for it. Nothing is ended, and its launcher is not asked either: a healthy one starts its claude again
  // without that wait, but whether it hangs or goes down instead shows only after (RESTARTFIX9).
  if (ownAtFirst === null) {
    tell('not_started', ['claude_folder'])
    return notRestarted(leftAsItIs(FOLDER_UNTOLD))
  }
  const ownBelow = ownAtFirst
  const toldAtFirst = ownClaudesBelow(seen.processes, rootsIn(seen))
  // The service or task that made the recorded start, unchanged since, makes the same start again. One
  // that did not would start the agent the moment its session ends, as an account nobody recorded.
  const byService = serviceMadeStart(row, record, { fs })
  const rival = Boolean(row.service) && !byService
  const uidNow = ctx.uid === undefined ? (typeof process.getuid === 'function' ? process.getuid() : null) : ctx.uid
  const stoppedTier = restartTierFor({ ...row, launcherLive: false, supervisor: row.service ? 'service' : 'none' }, { platform, uid: uidNow })
  /** What starts the agent once nothing of it runs: its own service or task, else the Helper from the record. */
  const via = byService && (stoppedTier === 'service' || stoppedTier === 'task') ? stoppedTier : 'record'
  /** Why the Helper's own start from the record is not proven, in plain words, or null. */
  const noRecordStart = proof.ok ? null : proof.why
  /**
   * Why what runs may not be ended, or the agent not started by `via`, in plain words, or null. Something
   * that runs is ended only when the Helper itself could start the agent as recorded: its own service is
   * then the first way, never the only one. Another claude open in its folder holds up EVERY start, its
   * own service's too (its run.sh waits for that one, and so does the launcher it starts), and so does
   * a provider the server does not name: whoever starts the launcher, it gets no answer and starts nothing.
   * `blockedBy` is the same answer as the owner's note names it.
   */
  let blockedBy = null
  const takeoverBlocker = () => {
    blockedBy = { what: 'keepalive', names: [] }
    if (stoppedTier === 'marker' || stoppedTier === 'keepalive') return 'a keep-alive script of its own runs it'
    const runs = oldRuns()
    blockedBy = { what: 'service_rival', names: [] }
    if (rival && runs) return 'its background service did not make this start and would start it in place of the Helper, as an account nothing recorded'
    blockedBy = unproven
    return via === 'record' || runs || proof.failed === 'other_claude' || proof.failed === 'provider' ? noRecordStart : null
  }
  const tellBlocked = (touched) => blockedBy && tell('not_started', [blockedBy.what], blockedBy.names, touched)

  wakeAgentClaudes({ claudes: seen.claudes, kill: ctx.kill, log, id, platform })
  const restartedAtMs = now()
  const supervisorMs = ctx.ownerRestartSupervisorMs ?? OWNER_RESTART_SUPERVISOR_MS
  const tier = await restartTierNow(row, restartDeps())
  // A live launcher is asked itself, never restarted through a service that did not provably start it.
  // Nor through one that did while the Helper could not start the agent itself should that service then
  // bring nothing up: asking ends nothing but its claude, and the launcher holds its account in memory.
  const asked = tier === 'marker' || tier === 'keepalive' || (row.launcherLive && (!byService || !proof.ok))
  /**
   * What the agent's claude is MEANT to run as from this start on, which is not what it ran as before:
   * the owner choosing another login and pressing Restart is what the button is most often for.
   *   login      the Claude folder the owner's choice gives the next start of this launcher, asked of
   *              the saved logins themselves (lib/helper-account-launch.mjs nextAccountConfigDir, the
   *              account switch's own source of truth, so the two never disagree), as a launcher
   *              started the way the RECORD says would ask: with the saved logins switched off or not,
   *              and the pairing file, that the agent was started with (`logins`). Not as the launcher
   *              that came back says: round 6 asked that one, which agreed with whatever it had been
   *              handed by mistake (the review's finding 2). Only a record that says nothing of them
   *              (RESTARTFIX5) leaves it to the new launcher's word. One for which they are switched
   *              off runs its claude as itself. Undefined when that start would refuse its login, or
   *              nothing can be read: then what it had before is what it is held to.
   *   provider   the one the server names for the agent now (`chosenBrain`, asked before anything was
   *              ended). Undefined when it did not say: then the provider it ran on before, from the
   *              record it is restarted from, is what it is held to.
   */
  const meantFor = (after) => {
    if (!after) return {}
    const logins = record.logins ?? after.logins
    let configDir
    if (logins?.off) configDir = after.own.configDir
    else {
      const launch = {
        ...(after.own.configDir ? { CLAUDE_CONFIG_DIR: after.own.configDir } : {}),
        ...(logins?.pairingPath ? { [PAIRING_PATH_ENV]: logins.pairingPath } : {}),
      }
      try {
        configDir = (ctx.nextAccountConfigDir ?? nextAccountConfigDir)({ home, env: launch, assistantId: id, launchEnv: launch })
      } catch {
        configDir = undefined
      }
    }
    return { configDir, provider: chosenBrain.ok ? chosenBrain.provider : undefined }
  }
  /**
   * Rule 4: `done` only when the start made since this Restart began recorded the same folder, the same
   * account for its launcher, and for its claude what it is meant to run as now. `differsNow` says what
   * differs; `notAsBefore` is the job's failed end for it.
   * The server is asked once more after the start, in two cases:
   *   it did not say before   its launcher has asked since, and may have been answered. Held to the
   *                           provider it ran on before, an agent whose launcher read a choice the
   *                           Helper could not read would be "not as started" for doing what was asked;
   *   a provider that differs from the one it named   the owner may have chosen another one in the
   *                           seconds between, and the launcher then read the newer choice.
   * Only with time left for the answer: the job's last word is never held up for it. Where the server
   * still does not say, nobody on this computer can read what was chosen since, and the agent is held
   * to the provider it ran on (the rule of a login that cannot be asked: never a guess).
   */
  const askChosenBrainAgain = async () => {
    const ms = Math.min(CHOSEN_BRAIN_ASK_MS, leftMs())
    return ms >= CHOSEN_BRAIN_ASK_MIN_MS ? askChosenBrain(ms) : null
  }
  const differsNow = async () => {
    const after = readRecord()
    const findings = () => afterStartFindings({ before: record, after, sinceMs: restartedAtMs, platform, meant: meantFor(after) })
    if (!chosenBrain.ok) {
      const said = await askChosenBrainAgain()
      if (said?.ok) chosenBrain = said
      return findings()
    }
    const first = findings()
    if (!first.some((d) => d.what === 'provider')) return first
    const again = await askChosenBrainAgain()
    if (!again?.ok || again.provider === chosenBrain.provider) return first
    chosenBrain = again
    return findings()
  }
  const notAsBefore = (stepId, differs) => {
    const why = `it came back, but not as it was started (${differs.map((d) => d.words).join('; ')})`
    steps.fail(stepId, clip(why, 200))
    noteFailed(why)
    tell('not_as_started', differs.map((d) => d.what), differs.flatMap((d) => d.names), true)
    return fail(`not back: ${why}`, stepId)
  }
  const observeNow = () =>
    observeAgentForCheckup({ row: rowNow() ?? row, install, home, env, platform, fs, exec, now: now(), pidAlive: ctx.pidAlive, uid, realpath: ctx.realpath }).catch(() => null)
  const endSession = async (current) => {
    const look = await observeNow()
    // Asked again only with time that ending the session and starting the agent do not need.
    const spareMs = () => leftMs() - endCostMs - CHECKUP_MIN_RESTART_MS
    const startedSince = look ? await ownBelowIn(look, { known: toldAtFirst, spareMs }) : []
    // The same rule as at the first look, while there is a session to keep. With its claude ended already
    // (a launcher that hangs), stopping here would only leave the agent down.
    if (startedSince === null && look.claudes.length > 0) {
      tell('not_started', ['claude_folder'], [], asked)
      return { ended: false, signalled: false, why: FOLDER_UNTOLD }
    }
    return endOldSession({
      row: current,
      claudes: look?.claudes ?? [],
      // The ones noted at the first look, whose parent may be gone by now, and any the agent started since.
      ownBelow: [...ownBelow, ...(startedSince ?? [])],
      platform,
      fs,
      execSync,
      relist: relistFor(ctx),
      kill: ctx.kill,
      pidAlive: ctx.pidAlive,
      now,
      sleep: onlineSleep,
      graceMs,
      log,
    })
  }
  let taken = null
  let undone = null
  /** @type {Array<{ what: string, words: string, names: string[] }>} */
  let alsoDiffers = []
  let takenAtMs = restartedAtMs
  let verified = { ok: false, message: 'not_verified', evidence: null }
  let out = null

  if (asked) {
    // 1. Ask the launcher or the keep-alive script that runs the agent, and end what does not end, only
    // with a proven start to follow: most launchers end with their claude.
    out = await restartAgent(row, { ...restartDeps(), launcherServiceChild: false })
    log(`restart ${id}: restart via ${out.how}: ${out.ok ? 'ok' : 'FAILED'} ${out.message}`)
    let spared = false
    // A claude that did not end for its launcher is ended by the Helper only with a proven start to
    // follow. That its launcher is a `hoai --keep-alive` is no proof: one that hangs brings nothing back.
    const mayEnd = async () => {
      if (out.how === 'keepalive' || (rowNow() ?? row).keepalive) return true
      const blocked = takeoverBlocker()
      spared = Boolean(blocked)
      if (spared) log(`restart ${id}: its old claude was not ended: ${blocked}`)
      return !spared
    }
    if (out.ok && seen.claudes.length > 0) {
      await endOldClaudes({ claudes: seen.claudes, kill: ctx.kill, pidAlive: ctx.pidAlive, sleep: onlineSleep, now, relist: relistFor(ctx), log, id, platform, mayEnd })
    }
    if (out.ok) {
      steps.ok('restart', `via ${out.how}`)
      note(out.how, restartedAtMs)
      // The boot hello, bounded so a start still fits when the agent stayed down: after it, what is left
      // has to cover ending the old session (endCostMs, which a slow computer makes long) and one start.
      // A verify ends on its own poll, which can be one poll past the time it was given.
      const forTakeover = endCostMs + CHECKUP_MIN_RESTART_MS + (via === 'record' ? 0 : supervisorMs) + 2 * VERIFY_POLL_MS
      verified = await verifyFor(row, 'verify', restartedAtMs, Math.min(firstMs, Math.max(Math.min(firstMs, OWNER_RESTART_FIRST_VERIFY_MIN_MS), leftMs() - forTakeover), leftMs()))
    } else {
      steps.fail('restart', out.message)
      verified = { ...verified, message: out.message }
    }

    // 2. The marker only asks. A launcher that did not act on it (past its three an hour), or that brought
    // the old version back, is replaced, and only by a start that is proven: then its session is ended.
    const notCarriedOut = out.ok && out.how === 'marker' ? restartNotCarriedOut({ row, install, answered: verified.ok, oldDaemonPid: seen.daemonPid, fs, now: now(), pidAlive: ctx.pidAlive }) : null
    undone = notCarriedOut ?? (spared && !verified.ok && seen.claudes.some((c) => ctx.pidAlive(c.pid)) ? 'its old session still runs' : null)
    takenAtMs = now()
    if (undone) {
      log(`restart ${id}: not carried out: ${undone}`)
      const blocked = takeoverBlocker()
      if (blocked) {
        taken = { ended: false, signalled: false, why: `${blocked}, so its old session was left as it is` }
        tellBlocked(true)
      }
      // A service or task that does not bring it up has to leave time for the start from the record.
      else if (leftMs() < endCostMs + CHECKUP_MIN_RESTART_MS + (via === 'record' ? 0 : supervisorMs)) taken = { ended: false, signalled: false, why: 'there was no time left to start it again' }
      else taken = await endSession(rowNow() ?? row)
      if (!taken.ended) log(`restart ${id}: its launcher was not replaced: ${taken.why}`)
    }
    if (verified.ok && !taken?.ended && !taken?.signalled) {
      // Rule 4. An agent that answers and wrote no record since was never started again: that is the
      // launcher that did not act, told below in its own words when that is known.
      const differs = await differsNow()
      if (differs.length === 0) {
        steps.ok('verify', `live ${evidenceString(verified.evidence)}`.trim())
        const message = `restarted ${id} via ${out.how}; it answered at ${verified.evidence?.lastLiveAt || new Date(now()).toISOString()}${undone ? stillOld({ row }) : ''}`
        // It is back as it is meant to run: why its launcher was not replaced as well is no failure to tell.
        untell()
        await post('done', { message })
        log(`restart ${rpcId} (${id}): done; ${message}`)
        return { state: 'done', exitCode: null }
      }
      if (!taken) return notAsBefore('verify', differs)
      // Its launcher could not be replaced, AND what it brought back is not what the agent is meant to
      // run as: both are told (the pairs of conditions, RESTARTFIX6). That it wrote no record is the
      // launcher that did not act, which `undone` says already.
      alsoDiffers = differs.filter((d) => d.what !== 'no_report')
    }
  } else {
    // 1. Nobody to ask. Nothing is ended unless the start that follows is proven. A service that runs the
    // agent ends the old session in the restart it is asked for; for any other way it is ended here.
    const blocked = takeoverBlocker()
    if (blocked) {
      tellBlocked(false)
      return notRestarted(leftAsItIs(blocked))
    }
    if (via !== 'service' && oldRuns()) {
      taken = await endSession(row)
      if (!taken.ended) {
        if (taken.signalled) noteFailed(taken.why)
        return notRestarted(taken.why)
      }
    }
  }

  // 3. Nothing of the agent runs any more, or its own service replaces what does: start it, each proven
  // way once, and verify it.
  const again = !asked || taken ? null : await observeNow()
  // Down is what a readable listing proves: none of the agent's claude processes and no live daemon.
  const down = again !== null && again.listed && again.claudes.length === 0 && again.daemonPid === null
  // It went down after it was asked, a claude it started itself still holds its folder, and a service
  // that did not make this start waits behind that one (its run.sh waits for every claude in the folder
  // to go): ending it would hand the agent to that service, as an account nothing recorded. The rule of
  // takeoverBlocker, for the one thing of the agent's that is left (RESTARTFIX7, the pairs of conditions).
  const heldByOwnClaude = asked && !taken && down && rival && ownBelow.length > 0 && ownClaudesStillThere(ownBelow, await relistFor(ctx)()).length > 0
  const rivalWaits = heldByOwnClaude
    ? 'a Claude Code it started itself is still open in its folder, and its background service, which did not make this start, would start it the moment that one ends, as an account nothing recorded'
    : null
  // An agent that went down after it was asked, and that the Helper cannot start as it was started.
  const cannotStart = rivalWaits ?? (asked && !taken && down && via === 'record' ? noRecordStart : null)
  if (!cannotStart && (!asked || taken?.ended || (down && leftMs() >= CHECKUP_MIN_RESTART_MS))) {
    // The first start of an agent nobody was asked about IS its restart; any other one is a step of its own.
    let startId = 'restart'
    let verifyId = 'verify'
    const nextStart = async () => {
      if (startId === 'restart') {
        steps.add({ id: 'start', kind: 'start_agent', target: id, state: 'running' })
        steps.add({ id: 'verify-start', kind: 'verify_agent', target: id, state: 'pending' })
        startId = 'start'
        verifyId = 'verify-start'
      } else {
        steps.update(verifyId, { state: 'pending' })
        steps.begin(startId)
      }
      await post('running')
    }
    if (asked) {
      steps.skip('verify', undone ? clip(undone, 80) : `no_answer:${clip(verified.message, 80)}`)
      await nextStart()
    }
    // The old session's files and numbers outlive it: what names one of them names nobody now.
    let gone = taken?.gone ?? null
    const stoppedRow = () => {
      const r = rowNow() ?? row
      return gone ? rowAfterEnd(r, { gone, fs }) : r
    }
    // A session that is not the old one is up. Its own service may have brought it back the moment the old
    // one ended: never a second one.
    const isBack = (r) => {
      if (r.launcherLive && (asked || claimNow() !== oldClaim)) return true
      const daemon = liveAgentDaemonPid(r, { fs, now: now(), pidAlive: ctx.pidAlive, gone })
      return daemon !== null && (asked || gone !== null || daemon !== seen.daemonPid)
    }
    const itself = { ok: true, how: 'service', message: 'its own supervisor started it again' }
    /** One start: by the service or task that made the recorded start, or the proven one from the record. */
    const startBy = async (way, r, came) => {
      let res = itself
      if (!came && way === 'record') res = await startFromRecord(r, proof.start, { ...restartDeps(), gone })
      else if (!came) {
        // A command that hangs never takes the record's time, nor runs past the job's own. Only a service
        // that still has to stop the old session gets longer: systemd gives that 90 s.
        const stops = !asked && way === 'service' && startId === 'restart'
        // With no start of the Helper's own to follow it gets what is left, less the time to read back
        // what it did and say so: the job never runs past its own time.
        const execTimeoutMs = !proof.ok
          ? Math.max(CHECKUP_MIN_RESTART_MS, leftMs() - supervisorMs)
          : stops ? Math.min(RESTART_EXEC_TIMEOUT_MS, leftMs() - supervisorMs - endCostMs - CHECKUP_MIN_RESTART_MS) : supervisorMs
        // Only ever the service or the task: were it gone by now, the ladder would go on to guess a start.
        const tierNow = await restartTierNow(r, { ...restartDeps(), launcherServiceChild: stops })
        res =
          tierNow === way
            ? await restartAgent(r, { ...restartDeps(), launcherServiceChild: stops, gone, execTimeoutMs })
            : { ok: false, how: way, message: `${way}_not_there: the ladder would take ${tierNow}`, plain: `${way === 'task' ? 'its own Windows task' : 'its own service'} is not there any more` }
        // What the service left of the old session: its run.sh waits for that claude to go, and for a
        // second one the agent itself started, which nobody else ends (RESTARTFIX7, finding 4). Asked
        // to end only now that the service took the restart, and given the one grace with the rest.
        if (stops && res.ok) {
          const below = await askOwnClaudesToEnd({ recorded: ownBelow, relist: relistFor(ctx), kill: ctx.kill, log, id, platform })
          await endOldClaudes({ claudes: [...seen.claudes, ...below], kill: ctx.kill, pidAlive: ctx.pidAlive, sleep: onlineSleep, now, relist: relistFor(ctx), graceMs, log, id, platform })
        }
      }
      log(`restart ${id}: start via ${res.how}: ${res.ok ? 'ok' : 'FAILED'} ${res.message}`)
      return res
    }
    // A second claude the agent itself started outlives the session it was started in, and whatever
    // starts the agent next waits for it to go: the launcher, and its service's run.sh (RESTARTFIX7,
    // the review's finding 4). Where the Helper ended the session, it was ended with it (endOldSession).
    // Where its own service still has to end the session, it is ended once that service took the
    // restart (startBy). Left is the session that went down by itself when its launcher was asked: its
    // second claude is ended here, before the start, by the pid and the start noted at the first look.
    // One that is not the same process any more is nobody the Helper knows, and is left.
    /** Ends the ones that still run: asked, given the grace, then SIGKILL. Null when none is left, else why one is. */
    const endOwnBelow = async () => {
      const below = await askOwnClaudesToEnd({ recorded: ownBelow, relist: relistFor(ctx), kill: ctx.kill, log, id, platform })
      if (below.length === 0) return null
      const ended = await endOldClaudes({ claudes: below, kill: ctx.kill, pidAlive: ctx.pidAlive, sleep: onlineSleep, now, relist: relistFor(ctx), graceMs, log, id, platform })
      return ended.ended ? null : 'a Claude Code the agent itself started would not end, and a new start of it would wait for that one'
    }
    const serviceStops = !asked && via === 'service'
    const belowLeft = taken?.ended || serviceStops ? null : await endOwnBelow()
    if (belowLeft) {
      steps.fail(startId, clip(belowLeft, 200))
      if (startId === 'restart') steps.skip('verify', 'nothing_restarted')
      noteFailed(belowLeft)
      return fail(`not back: ${belowLeft}`, startId)
    }
    let fresh = stoppedRow()
    const startedAtMs = asked && !taken ? now() : takenAtMs
    let started = await startBy(via, fresh, Boolean(taken) && isBack(fresh))
    let answer = null
    // Its own service or task, once that was asked and nothing of the agent came up; `stuck` is that the
    // old session would not end for the start from the record after it.
    let idle = null
    let stuck = null
    for (;;) {
      const bySupervisor = started.how === 'service' || started.how === 'task'
      const second = bySupervisor && proof.ok && leftMs() >= CHECKUP_MIN_RESTART_MS
      if (started.ok) {
        steps.ok(startId, `via ${started.how}`)
        note(started.how, startedAtMs)
        // With the start from the record still to try: in short waits, so that one that never comes up, or
        // goes away again, is seen in time.
        answer = await verifyFor(fresh, verifyId, startedAtMs, second ? Math.min(supervisorMs, leftMs() - CHECKUP_MIN_RESTART_MS) : leftMs())
        if (answer.ok) break
      }
      if (!bySupervisor) break
      fresh = stoppedRow()
      if (isBack(fresh)) {
        // Up, whatever its command said, and only slow to answer: never a second start beside it.
        if (leftMs() <= 0) break
        if (!started.ok) started = itself
        continue
      }
      if (started.ok || second) idle = started.how === 'task' ? 'its own Windows task' : 'its own service'
      if (!second) break
      // A service that refused, or was cut off, can leave the old session running: that goes first.
      if (!asked && !gone && oldRuns()) {
        const ended = leftMs() < endCostMs + CHECKUP_MIN_RESTART_MS ? { ended: false, why: 'there was no time left to start it again' } : await endSession(fresh)
        if (!ended.ended) {
          stuck = ended.why
          break
        }
        gone = ended.gone
        fresh = stoppedRow()
      } else if (!asked && !gone && ownBelow.length > 0) {
        // Its service ended the session and brought nothing up, whatever its command said. A second
        // claude the agent itself started may be all that is left in its folder, and the launcher
        // started from the record would wait for that one (RESTARTFIX7, the pairs of conditions).
        const left = leftMs() < endCostMs + CHECKUP_MIN_RESTART_MS ? 'there was no time left to start it again' : await endOwnBelow()
        if (left) {
          stuck = left
          break
        }
      }
      log(`restart ${id}: ${idle} did not bring it up; starting it from its start record`)
      if (!asked && startId === 'restart') {
        if (!started.ok) steps.fail('restart', started.message)
        steps.skip('verify', 'no_answer')
      }
      await nextStart()
      started = await startBy('record', fresh, isBack(fresh))
    }
    const first = startId === 'restart'
    if (answer?.ok) {
      // Rule 4: it answered, and it has to be the agent the record describes.
      const differs = await differsNow()
      if (differs.length > 0) return notAsBefore(verifyId, differs)
      steps.ok(verifyId, `live ${evidenceString(answer.evidence)}`.trim())
      const message = `restarted ${id}${first ? '' : ': started again'} via ${started.how}; it answered at ${answer.evidence?.lastLiveAt || new Date(now()).toISOString()}${stillOld({ row: fresh, gone })}`
      await post('done', { message })
      log(`restart ${rpcId} (${id}): done; ${message}`)
      return { state: 'done', exitCode: null }
    }
    if (started.ok) {
      steps.fail(verifyId, answer.message)
      noteFailed(answer.message)
      const viaRecord = started.how !== 'service' && started.how !== 'task'
      if (idle && stuck) return fail(`not back: ${idle} did not bring it up, and ${stuck}`, verifyId)
      if (idle && viaRecord) return fail(`not back: ${idle} did not bring it up; started from its start record, but it did not answer`, verifyId)
      if (idle && noRecordStart) {
        // The reason the Helper could not start it itself is the one the owner can do something about.
        tell('not_started', [unproven.what], unproven.names, true)
        return fail(`not back: ${idle} did not bring it up, and ${noRecordStart}`, verifyId)
      }
      return fail(`not back: ${first ? 'restarted' : 'started again'} via ${started.how}, but it did not answer`, verifyId)
    }
    steps.fail(startId, started.message)
    if (first) steps.skip('verify', 'nothing_restarted')
    if (!first || !oldRuns()) noteFailed(`restart_failed:${started.message}`)
    // The owner reads words; the command that failed is in the step and the log.
    const words = stuck ?? started.plain ?? started.message
    if (first) return fail(`not back: the restart failed (${words})`, startId)
    // Its service or task did not start it, and the Helper may not start it itself: the owner is told
    // why not, which is what there is to mend (its own launcher went down when it was asked).
    const noOther = !idle && !stuck && noRecordStart && started.how !== 'record' ? `, and ${noRecordStart}` : ''
    if (noOther) tell('not_started', [unproven.what], unproven.names, true)
    return fail(`not back: ${idle ? `${idle} did not bring it up, and the start from its start record failed (${words})` : `the start failed (${words})${noOther}`}`, startId)
  }
  if (!out.ok) {
    steps.skip('verify', 'nothing_restarted')
    return fail(`not back: the restart failed (${out.plain ?? out.message})`, 'restart')
  }
  // An agent that answered is here only because its old session would not end or could not be replaced:
  // that is the reason, never the text of the check it passed.
  const why = cannotStart ? `it went down, and ${cannotStart}` : verified.ok ? taken.why : verified.message
  steps.fail('verify', clip(why, 200))
  noteFailed(why)
  if (rivalWaits) tell('not_started', ['service_rival'], [], true)
  else if (cannotStart) tell('not_started', [unproven.what], unproven.names, true)
  const also = !cannotStart && taken && alsoDiffers.length > 0 ? `; and it came back, but not as it was started (${alsoDiffers.map((d) => d.words).join('; ')})` : ''
  // Why its launcher was not replaced is the note when there is one: mending that mends the other too.
  if (also && !told) tell('not_as_started', alsoDiffers.map((d) => d.what), alsoDiffers.flatMap((d) => d.names), true)
  return fail(`not back: restarted via ${out.how}, but ${cannotStart ? why : taken ? `${undone}, and ${taken.why}${also}` : 'it did not answer'}`, 'verify')
}

/**
 * Keep the watcher online through a long command inside a job: a heartbeat when due, on a tick,
 * for as long as the work may take (the sweep's whileOnline, for a job). Without it a 10 minute
 * supervisor install would read the watcher offline after 3.
 */
async function whileJobOnline(ctx, work, limitMs) {
  if (typeof ctx.heartbeatIfDue !== 'function') return work
  let settled = false
  const done = Promise.resolve(work).finally(() => {
    settled = true
  })
  const ticks = Math.ceil(limitMs / KEEP_ONLINE_TOUCH_MS) + 1
  for (let tick = 0; tick < ticks; tick++) {
    await Promise.race([done.then(noop, noop), ctx.sleep(KEEP_ONLINE_TOUCH_MS)])
    if (settled) return done
    try {
      await ctx.heartbeatIfDue()
    } catch {
      // staying online is best effort
    }
  }
  return done
}

function noop() {}

/**
 * create_agent on a computer that keeps its agents running: install and start this platform's
 * product supervisor for the new agent (board row d133ddb2), so it is kept running from its first
 * minute and its launch is the supervisor's own, hidden one. Never a second session:
 *   win32   the agent task, started only when nothing of this agent runs. A re-create of a running
 *           agent registers the task without starting it (`started: false`): the caller restarts
 *           the running session in place through the ladder, as before. A task that could not even
 *           be registered leaves no file it wrote behind (its launcher file alone reads as a
 *           supervisor to the inventory); files that were there before are kept.
 *   posix   bgos-agent install --always-on: it starts the service, whose run.sh waits behind a
 *           running agent (D4), so a re-create is again `started: false`. One that failed after the
 *           service was installed counts as the launch: never a one shot beside it.
 * `ok: false` means nothing was installed or started; the caller launches a hidden one shot.
 * @returns {Promise<{ ok: true, how: 'task' | 'service', started: boolean } | { ok: false, message: string }>}
 */
async function startSupervisedAgent(ctx, { agent, assistantId, folder, pluginRoot }) {
  const { platform, fs, exec, env, home, now } = ctx
  const base = { platform, assistantId, cwd: folder, pluginRoot, home, env, fs, exec, nodePath: ctx.nodePath, recipe: agent.recipe ?? null }
  const running = Boolean(agent.launcherLive) || liveAgentDaemonPid(agent, { fs, now: now(), pidAlive: ctx.pidAlive ?? defaultPidAlive }) !== null
  if (platform === 'win32') {
    if (!keepAliveLauncherAt(pluginRoot, fs)) return { ok: false, message: 'supervisor_v2_unavailable' }
    let taskFiles = []
    try {
      taskFiles = agentTaskSpec({ assistantId, home, nodePath: ctx.nodePath, pluginRoot, cwd: folder }).files.map((f) => f.path)
    } catch {
      // installProductSupervisor reports the same refusal by name
    }
    const existedBefore = new Set(taskFiles.filter((path) => fs.exists(path)))
    const res = await installProductSupervisor({ ...base, start: !running })
    // A task its owner disabled is registered disabled and never started (lib/agent-task-win32.mjs).
    if (res.ok) return { ok: true, how: 'task', started: typeof res.started === 'boolean' ? res.started : !running }
    const registered = (res.ran ?? []).some((r) => r.args?.includes('install') && r.code === 0)
    if (!registered) {
      for (const path of taskFiles) {
        try {
          if (!existedBefore.has(path) && fs.exists(path)) fs.rm(path)
        } catch {
          // left for the sweep to report; the one shot below still runs
        }
      }
    }
    return { ok: false, message: res.message }
  }
  if (!supervisorV2At(pluginRoot, fs)) return { ok: false, message: 'supervisor_v2_unavailable' }
  const res = await installProductSupervisor({ ...base, run: (work) => whileJobOnline(ctx, work, INSTALL_TIMEOUT_MS) })
  if (res.ok) return { ok: true, how: 'service', started: !running }
  const row = listAgents({ home, env, platform, fs, pidAlive: ctx.pidAlive, execSync: ctx.execSync ?? defaultExecSync }).find((a) => a.assistantId === assistantId)
  if (row?.supervisor === 'service') return { ok: true, how: 'service', started: !running }
  return { ok: false, message: res.message }
}

/**
 * The create_agent job: folder, preseed, pair, launch, verify.
 * @returns {Promise<{ state: string, exitCode: number | null }>}
 */
export async function runCreateAgentJob(ctx, rpcId, job) {
  const { client, log, now, sleep, fs, exec, env, home, platform, manifest, credentials } = ctx
  const steps = new StepLedger(CREATE_AGENT_STEP_IDS.map((id) => ({ id, kind: id })))
  const post = (state, extra = {}) => client.progress(rpcId, { state, steps: steps.view(), ...extra })
  const fail = async (id, message) => {
    steps.fail(id, message)
    log(`create_agent ${rpcId}: failed at ${id}: ${message}`)
    await post('failed', { failedStep: { id, kind: id, message: clip(message) }, message: clip(message) })
    return { state: 'failed', exitCode: null }
  }

  const assistantId = validAssistantId(job?.assistantId)
  if (!assistantId) return fail('folder', 'invalid_assistant_id')
  const pairCode = String(job?.pairCode ?? '').trim()
  if (!pairCode) return fail('pair', 'missing_pair_code')
  ctx.secrets.push(pairCode)
  const folderName = job?.folderName == null || String(job.folderName).trim() === '' ? `agent-${assistantId}` : jobFolderName(job.folderName)
  if (!folderName) return fail('folder', 'invalid_folder_name')
  const folder = joinDir(joinDir(home, AGENT_FOLDERS_DIR), folderName)
  const configDir = claudeConfigDir({ env, home })
  let pluginRoot = String(ctx.pluginRootOverride ?? '').trim() || manifest?.pluginRoot || null
  try {
    const marketplace = await ctx.modules.observeMarketplaceInstall({ configDir, readFile: executorFsFrom(fs).readFile, exists: fs.exists })
    if (marketplace.installed?.installPath && (!pluginRoot || isUnderPluginsDir(pluginRoot, { env, home }))) pluginRoot = marketplace.installed.installPath
  } catch {
    // keep the manifest root
  }
  if (!pluginRoot) return fail('pair', 'plugin_root_unknown')
  const installMethod = isUnderPluginsDir(pluginRoot, { env, home }) ? 'marketplace' : 'clone'
  await post('running')

  // folder
  steps.begin('folder')
  const pin = readFolderPin(folder, fs.readFile)
  if (pin && pin !== assistantId) return fail('folder', `folder_pinned_to_other_agent:${pin}`)
  try {
    fs.mkdir(folder)
  } catch (err) {
    return fail('folder', `mkdir_failed:${shortError(err)}`)
  }
  steps.ok('folder', `~/${AGENT_FOLDERS_DIR}/${folderName}`)
  await post('running')

  // preseed
  steps.begin('preseed')
  try {
    // Pass rename when the injected fs has it, so this takes the write-then-rename branch. Without
    // it the watcher writes settings.json in place, and a `claude` reading at that moment sees a
    // truncated file and treats it as corrupt. The optional chaining keeps a test fs without rename
    // valid, which is why the branch is opt-in rather than required.
    preseedClaudeTrust({
      configDir,
      // The env this job resolved its config dir from, and the home it runs under: the config FILE
      // is $CLAUDE_CONFIG_DIR/.claude.json or $HOME/.claude.json, which is not the same answer as
      // the config DIR (claudeConfigFilePath). Passing them keeps the seed on the file the agents
      // launched from here will actually read.
      env,
      home,
      cwd: folder,
      fs: {
        readFile: fs.readFile,
        writeFile: (p, t) => fs.writeFile(p, t),
        ...(typeof fs.rename === 'function' ? { rename: (a, b) => fs.rename(a, b) } : {}),
        ...(typeof fs.remove === 'function' ? { remove: (a) => fs.remove(a) } : {}),
        // Without exists() a null read means "no file yet", and the seed would replace an owner
        // config it merely failed to read. Without chmod() the rename widens a 0600 file.
        ...(typeof fs.exists === 'function' ? { exists: (a) => fs.exists(a) } : {}),
        ...(typeof fs.chmod === 'function' ? { chmod: (a, m) => fs.chmod(a, m) } : {}),
        ...(typeof fs.modeOf === 'function' ? { modeOf: (a) => fs.modeOf(a) } : {}),
      },
    })
    steps.ok('preseed', 'trust + prompt acceptance seeded')
  } catch (err) {
    steps.skip('preseed', `preseed_failed:${shortError(err)}`)
    log(`create_agent: preseed failed (continuing): ${shortError(err)}`)
  }
  await post('running')

  // pair
  steps.begin('pair')
  await post('running')
  const pairScript = joinRel(pluginRoot, 'bin/bgos-pair.mjs')
  // --no-install-cli: pairing puts the `hoai` command on PATH for the owner who
  // asked for it and is watching it happen. THIS caller is a background daemon
  // (KC's ruling, 2026-09-21). A daemon writing ~/.zshrc and ~/.bashrc with
  // nobody at a terminal to read the notes buys little, because hoai already
  // repairs its own launch, and costs trust: on a machine whose shell profiles
  // are generated (nix home-manager, a managed image) the write fails or is
  // reverted and the only record is in this daemon's scrubbed log. Ask or
  // announce, never silently replace.
  const pairArgs = [
    pairScript,
    pairCode,
    '--assistant-id',
    assistantId,
    '--backend',
    credentials.backendUrl,
    '--no-install-cli',
  ]
  const paired = await exec(ctx.nodePath, pairArgs, { cwd: folder, env, timeoutMs: PAIR_TIMEOUT_MS })
  if (paired.code !== 0 && paired.code !== 3) {
    const reason = firstLine(paired.stderr) || firstLine(paired.stdout) || String(paired.error ?? '')
    return fail('pair', `pair_exit_${paired.code ?? 'spawn'}${reason ? `:${reason}` : ''}`)
  }
  const pinAfter = readFolderPin(folder, fs.readFile)
  const credsPath = joinDir(joinDir(home, '.bgos-agent'), `credentials-${assistantId}.json`)
  if (pinAfter !== assistantId || !fs.exists(credsPath)) {
    return fail('pair', `pair_exit_${paired.code}_unverified: folder pin or credentials missing after pairing`)
  }
  steps.ok('pair', paired.code === 3 ? 'paired (folder pin resolves the identity)' : 'paired')
  await post('running')

  // launch
  steps.begin('launch')
  await post('running')
  const recipe = buildLaunchRecipe({
    assistantId,
    cwd: folder,
    argv: [],
    installMethod,
    pluginRoot,
    node: ctx.nodePath,
    startedAt: new Date(now()).toISOString(),
    pid: null,
  })
  if (!writeLaunchRecipe({ home, assistantId, recipe, writeFile: (p, t) => (fs.writeFile(p, t), true) })) {
    log('create_agent: recipe write failed (continuing, hoai-core rewrites it at launch)')
  }
  const agent = listAgents({ home, env, platform, fs, pidAlive: ctx.pidAlive, execSync: ctx.execSync ?? defaultExecSync }).find((a) => a.assistantId === assistantId)
  if (!agent) return fail('launch', 'agent_not_on_disk_after_pair')
  if (!agent.recipe) return fail('launch', `recipe_rejected:${agent.notes.join(',') || 'unknown'}`)
  // Read the computer's startup switch after pairing. With no answer, use a hidden one shot.
  let consent = null
  try {
    consent = await fetchKeepAliveConsent({ fetchKeepAlive: () => client.get(KEEPALIVE_ENDPOINT), fs, home, now: now() })
  } catch (err) {
    log(`create_agent: keep-alive answer unreadable (${shortError(err)}); a hidden one shot launch`)
  }
  const decision = decideCreateLaunch(consent)
  const restartedAtMs = now()
  let launchedVia = null
  let supervisorNote = ''
  let installedBeside = null
  if (decision.mode === 'supervised') {
    const supervised = await startSupervisedAgent(ctx, { agent, assistantId, folder, pluginRoot })
    if (supervised.ok && supervised.started) launchedVia = supervised.how
    else if (supervised.ok) installedBeside = supervised.how
    else {
      supervisorNote = `; supervisor not installed: ${supervised.message}`
      log(`create_agent: agent ${assistantId}: supervisor not installed (${supervised.message}); a hidden one shot launch instead`)
    }
  }
  // Nothing started yet: a hidden one shot, or, for an agent that already runs (a re-create), the
  // ladder restarts it in place (its live launcher's marker), as it always did.
  if (!launchedVia) {
    const launched = await restartAgent(agent, {
      platform,
      pluginRoot,
      nodePath: ctx.nodePath,
      fs,
      exec,
      spawnDetached: ctx.spawnDetached,
      now,
      env,
      uid: ctx.uid,
      hasTmux: ctx.hasTmux,
      hasScript: ctx.hasScript,
      hasCommand: ctx.hasCommand,
      kill: ctx.kill,
      pidAlive: ctx.pidAlive,
    })
    if (!launched.ok) return fail('launch', `launch_failed:${launched.how}:${launched.message}`)
    launchedVia = installedBeside ? `${installedBeside}, restarted via ${launched.how}` : launched.how
  }
  steps.ok('launch', clip(`launched via ${launchedVia} (${keepAliveSettingLabel(platform)}: ${decision.reason}${supervisorNote})`))
  await post('running')

  // verify (a NEW pairing proves itself with the boot hello; the probe is harmless)
  steps.begin('verify')
  await post('running')
  const verified = await verifyAgent(agent, { restartedAtMs, fs, now, sleep, timeoutMs: ctx.verifyTimeoutMs, requestProbe: true, log })
  if (!verified.ok) return fail('verify', verified.message)
  steps.ok('verify', `live ${evidenceString(verified.evidence)}`.trim())
  await post('done', { message: `agent ${assistantId} live in ~/${AGENT_FOLDERS_DIR}/${folderName}` })
  log(`create_agent ${rpcId}: done (assistant ${assistantId})`)
  return { state: 'done', exitCode: null }
}

/** Dispatch one pending frame: ack, fetch the job body, run it single-flight. */
export async function handleFrame(ctx, frame, { acked = false } = {}) {
  const { client, log } = ctx
  const rpcId = String(frame?.rpcId ?? '').trim()
  if (!rpcId) return null
  const op = String(frame?.op ?? '')
  log(`frame ${rpcId} op=${op || 'unknown'}`)
  // A frame picked up while a keep-alive sweep ran was acked then (the
  // backend gives a job 60 s to be acked), and runs now.
  if (!acked) await ackFrame(ctx, rpcId)
  const jobRes = await client.job(rpcId)
  if (!jobRes.ok || !jobRes.json || typeof jobRes.json !== 'object') {
    log(`job ${rpcId} fetch failed (status ${jobRes.status})`)
    await client.progress(rpcId, { state: 'failed', steps: [], message: `job_fetch_failed:${jobRes.status}` })
    return null
  }
  const job = jobRes.json
  if (ctx.busy) {
    await client.progress(rpcId, { state: 'failed', steps: [], message: 'job_in_flight' })
    return null
  }
  ctx.busy = true
  const kind = String(job.op ?? op)
  let outcome = { state: 'failed', exitCode: null }
  try {
    if (kind === 'helper_accounts') {
      // Only the pairing-authenticated job authorizes an account change.
      // A frame by itself cannot name an owner, a profile or an agent.
      if (!ctx.accounts || job.op !== kind) throw new Error('accounts_unavailable')
      await client.progress(rpcId, { state: 'running', steps: [] })
      await ctx.accounts.run(rpcId, job)
      const status = ctx.accounts.lastStatus()
      await ctx.publishAccounts?.()
      const failed = ['failed', 'restored'].includes(status)
      outcome = { state: failed ? 'failed' : 'done', exitCode: null }
      await client.progress(rpcId, { state: outcome.state, steps: [], message: status })
    } else if (kind === 'create_agent') outcome = await runCreateAgentJob(ctx, rpcId, job)
    // Before the reconcile ops: a checkup arrives as op `reconcile` with intent `checkup`, and must
    // never run as a reconcile (an intent it did not know used to update and restart every agent).
    else if (isCheckupJob(job, kind)) outcome = await runCheckupJob(ctx, rpcId, job)
    // The owner's Restart: its own op; a reconcile frame carrying its intent is never widened into a reconcile.
    else if (isOwnerRestartJob(job, kind)) outcome = await runOwnerRestartJob(ctx, rpcId, job)
    else if (RECONCILE_OPS.includes(kind)) outcome = await runReconcileJob(ctx, rpcId, { ...job, op: kind })
    else {
      await client.progress(rpcId, { state: 'failed', steps: [], message: `unknown_op:${clip(kind, 40)}` })
      outcome = { state: 'failed', exitCode: null }
    }
  } catch (err) {
    const reason = kind === 'helper_accounts' ? 'account_change_failed' : shortError(err)
    log(`job ${rpcId} threw: ${reason}`)
    if (kind === 'helper_accounts') {
      // Review #10: the owner's Accounts view reads outcomes from the heartbeat, not from the job
      // event, so a job that threw is recorded there as failed under its own id, then published.
      try {
        ctx.accounts?.recordFailure?.(rpcId, job, err)
        await ctx.publishAccounts?.()
      } catch {
        // The job event below still says failed.
      }
    }
    await client.progress(rpcId, { state: 'failed', steps: [], message: `internal_error:${reason}` })
  } finally {
    ctx.busy = false
    ctx.writeState({ lastJob: { rpcId, op: kind, state: outcome.state, at: new Date(ctx.now()).toISOString() } })
  }
  return outcome.exitCode
}

/** Ack a job frame; a failed ack is logged, never fatal (the job body still decides). */
async function ackFrame(ctx, rpcId) {
  const ack = await ctx.client.ack(rpcId)
  if (!ack.ok) ctx.log(`ack ${rpcId} failed (status ${ack.status}${ack.error ? `, ${ack.error}` : ''})`)
}

// -- Module loading ----------------------------------------------------------------------------

/** The lifecycle modules the loop needs (siblings in the bundle), loaded lazily
 *  so tests can inject fakes and a partial bundle fails by name at run time. */
export async function loadLifecycleModules() {
  const [planner, executor, cli, diagnostics] = await Promise.all([
    import('./update-planner.mjs'),
    import('./update-executor.mjs'),
    import('./plugin-cli.mjs'),
    import('./update-diagnostics.mjs'),
  ])
  return {
    planMachine: planner.planMachine,
    executePlan: executor.executePlan,
    executorFs: executor.nodeFs,
    runClaudeCli: cli.runClaudeCli,
    observeMarketplaceInstall: cli.observeMarketplaceInstall,
    buildFailureDiagnostics: diagnostics.buildFailureDiagnostics,
    postFailureDiagnostics: diagnostics.postFailureDiagnostics,
  }
}

// -- The loop -----------------------------------------------------------------------------------

/**
 * Run the watcher. Resolves only when `once` is set (after one poll cycle)
 * or when a self-refresh asks the process to exit (the returned code).
 * @param {{
 *   home?: string, env?: Record<string, string | undefined>, platform?: string,
 *   fetch?: typeof fetch, fs?: import('./watcher-bundle.mjs').WatcherFs,
 *   exec?: import('./watcher-bundle.mjs').Exec, spawnDetached?: import('./watcher-bundle.mjs').SpawnDetached,
 *   now?: () => number, sleep?: (ms: number) => Promise<unknown>, log?: (line: string) => void,
 *   echo?: (line: string) => void, once?: boolean, modules?: object, nodePath?: string,
 *   uid?: number | null, username?: string, pidAlive?: (pid: number) => boolean,
 *   hasTmux?: boolean, hasScript?: boolean, hasCommand?: (name: string) => boolean,
 *   pluginRootOverride?: string | null, jobDeadlineMs?: number, staggerMs?: number,
 *   verifyTimeoutMs?: number, checkupDeadlineMs?: number, heartbeatIntervalMs?: number, credentialsRetryMs?: number,
 *   execSync?: (file: string, args: string[]) => { code: number, stdout: string },
 *   kill?: (pid: number, signal: string) => unknown, keepAliveSweep?: typeof runKeepAliveSweep,
 *   windowsPass?: typeof runWindowsPass, viewerDir?: string,
 *   readClaudeAccount?: ReturnType<typeof import('./claude-account-id.mjs').peekAccount>,
 * }} [deps]
 * @returns {Promise<number>}
 */
export async function runWatcher(deps = {}) {
  const home = deps.home ?? homedir()
  const env = deps.env ?? process.env
  const platform = deps.platform ?? process.platform
  const fetchImpl = deps.fetch ?? globalThis.fetch
  const fs = deps.fs ?? nodeFs()
  const exec = deps.exec ?? nodeExec()
  const spawnDetached = deps.spawnDetached ?? nodeSpawnDetached()
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const once = Boolean(deps.once)
  const username = String(deps.username ?? env.USER ?? env.USERNAME ?? '').trim()
  const secrets = []
  const log =
    deps.log ??
    createLogger({
      path: watcherLogPath(home),
      fs,
      now,
      scrub: (line) => scrubLine(line, { home, username, secrets }),
      echo: deps.echo,
    })
  const manifest = readBundleManifest(home, fs)
  // The agents' Claude config dir (recorded at install) is the watcher's too:
  // every `claude plugin` call, the marketplace index read and every recipe
  // relaunch must see the same install the agents use, not ~/.claude.
  if (manifest?.claudeConfigDir) {
    const fromEnv = String(env.CLAUDE_CONFIG_DIR ?? '').trim()
    if (fromEnv && !sameDir(fromEnv, manifest.claudeConfigDir, platform)) {
      log(`CLAUDE_CONFIG_DIR in the service env (${fromEnv}) disagrees with the manifest (${manifest.claudeConfigDir}); the manifest wins, it is what the agents were installed with`)
    }
    env.CLAUDE_CONFIG_DIR = manifest.claudeConfigDir
  }
  const heartbeatIntervalMs = deps.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS
  const statePath = watcherStatePath(home)
  let state = {}
  // lastPollOkAt outlives this process: the crash-safe entry's crash-loop rule
  // asks whether a poll succeeded BETWEEN starts (lib/watcher-health.mjs), and a
  // restart that wiped it would turn one self-refresh plus two quick failures
  // into a "loop" that never had a failing run of three.
  try {
    const previous = JSON.parse(fs.readFile(statePath) ?? 'null')
    if (typeof previous?.lastPollOkAt === 'string') state.lastPollOkAt = previous.lastPollOkAt
    // The last bundle self repair (bin/hoai-watcher.mjs, e2e E4) outlives this process too: it
    // bounds the repair to one attempt per 10 minutes, and a restart must not reset that bound.
    if (previous?.bundleRepair && typeof previous.bundleRepair === 'object') state.bundleRepair = previous.bundleRepair
    // So is the last automatic bundle refresh: it bounds the next one (autoRefreshWatcher), and the
    // process it restarted is exactly the one that must not try again at once.
    if (previous?.bundleRefresh && typeof previous.bundleRefresh === 'object') state.bundleRefresh = previous.bundleRefresh
    // Usage pace and Retry-After survive a watcher restart.
    if (previous?.usageNextAt && typeof previous.usageNextAt === 'object') state.usageNextAt = previous.usageNextAt
    // And the windows pass's memory (board row d133ddb2): a viewer the owner closed stays closed
    // across this watcher's own restarts (a bundle refresh, a crash), for that agent session.
    if (previous?.viewers && typeof previous.viewers === 'object') state.viewers = previous.viewers
  } catch {
    // no previous state
  }
  const writeState = (patch) => {
    state = { ...state, ...patch }
    try {
      fs.writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`)
    } catch {
      // state is advisory
    }
  }

  log(`watcher starting: bundle ${manifest?.version ?? 'unknown'} (${manifest?.fingerprint?.slice(0, 12) ?? 'no manifest'}) platform ${platform} pid ${process.pid}`)
  writeState({ startedAt: new Date(now()).toISOString(), pid: process.pid, bundleVersion: manifest?.version ?? null })
  if (typeof fetchImpl !== 'function') {
    log('fatal: no fetch available (node >= 18 required)')
    return 1
  }

  let credentials = readWatcherCredentials(home, fs)
  // Said once, then at most hourly. This loop runs every 30 seconds and never gives up, so on a
  // machine that is never enrolled it wrote 2,880 identical lines a day into a log the logger
  // rewrites in full on every append. The information is worth having; repeating it 120 times an
  // hour is not.
  let lastCredentialNotice = 0
  while (!credentials) {
    const at = now()
    if (lastCredentialNotice === 0 || at - lastCredentialNotice >= CREDENTIAL_NOTICE_INTERVAL_MS) {
      lastCredentialNotice = at
      log('no watcher credentials yet (enroll writes ~/.bgos-agent/watcher/credentials.json); waiting')
    }
    if (once) return EXIT_NO_CREDENTIALS
    await sleep(deps.credentialsRetryMs ?? CREDENTIALS_RETRY_MS)
    credentials = readWatcherCredentials(home, fs)
  }
  secrets.push(credentials.token)
  const modules = deps.modules ?? (await loadLifecycleModules())
  const client = buildRpcClient({ backendUrl: credentials.backendUrl, token: credentials.token, fetch: fetchImpl, log })

  const execSync = deps.execSync ?? defaultExecSync
  // The last sweep's per agent states; before the first sweep of this process,
  // whatever the previous one persisted (so a restart does not blank the app).
  // Advisory, so never a reason not to start: a throw here was a fatal at every
  // start (a crash loop only a sweep, never reached, could have repaired).
  let keepAliveReport = { enabled: false, agents: [] }
  // When the sweep whose `looked` list keepAliveReport carries returned; null before the first one of
  // this process and after one that failed (the boot read never names an agent as looked at).
  let lookedAtMs = null
  try {
    keepAliveReport = readKeepAliveReport({ home, fs, now: now() })
  } catch (err) {
    log(`keep-alive state unreadable, starting without it: ${shortError(err)}`)
  }
  // Show agent windows (board row d133ddb2): the owner's setting from the last sweep's keep-alive
  // answer (off until one says otherwise), the windows pass's memory, and what it last reported.
  let showAgentWindows = false
  // Each agent's own value from the same answer, or null when the server sends no map (an older
  // server): then every agent follows showAgentWindows, as before.
  /** @type {Record<string, boolean> | null} */
  let agentWindows = null
  let windowsMemory = viewerMemoryFromState(state.viewers)
  let windowsReport = { mode: 'none', reason: 'unsupported' }
  try {
    windowsReport = initialWindowsReport({ platform, env, home, fs, hasTmux: deps.hasTmux, hasCommand: deps.hasCommand })
  } catch (err) {
    log(`windows: capability unreadable: ${shortError(err)}`)
  }
  let lastHeartbeatAt = 0
  // Said once per process: a computer over the heartbeat's bound stays over it.
  let agentsCapLogged = false
  // What the last heartbeat found about this bundle against the installed plugin (bundleFreshness),
  // judged on the bundle as this process loaded it, not on whatever is on disk later.
  let freshness = null
  const liveFingerprint = manifest ? bundleFingerprint(watcherHome(home), fs) : null
  const checkFreshness = async () => {
    try {
      return await bundleFreshness({ home, manifest, pluginRootOverride: deps.pluginRootOverride ?? null, env, fs, modules, liveFingerprint })
    } catch (err) {
      log(`bundle freshness check failed: ${shortError(err)}`)
      return { bundleVersion: manifest?.version ?? null, installedVersion: null, stale: null, reason: 'check_failed', pluginRoot: null, fingerprint: null }
    }
  }
  const publishUsage = createUsagePublisher({
    now, log, post: client.postUsage, previous: state.usageNextAt,
    save: usageNextAt => writeState({ usageNextAt }),
  })
  let accountsRefresh = null
  let lastAccounts = null
  const accountSnapshot = async () => {
    if (!accountsRefresh) {
      accountsRefresh = ctx.accounts.snapshot()
        .then(value => {
          lastAccounts = value
          publishSnapshotUsage(home, credentials, value, publishUsage)
        }, () => { lastAccounts = null })
        .finally(() => { accountsRefresh = null })
    }
    // A slow desktop or several CLI status probes must never hold up a
    // heartbeat. The one in-flight refresh can finish between beats.
    let timer
    try {
      await Promise.race([accountsRefresh, new Promise(done => { timer = setTimeout(done, 100) })])
    } finally {
      clearTimeout(timer)
    }
    return lastAccounts
  }
  const heartbeat = async () => {
    const inventory = listAgents({ home, env, platform, fs, pidAlive: deps.pidAlive ?? defaultPidAlive, execSync }).map((a) => a.assistantId)
    const reported = [...(Array.isArray(keepAliveReport?.agents) ? keepAliveReport.agents : []), ...(Array.isArray(keepAliveReport?.watched) ? keepAliveReport.watched : [])]
    const agents = heartbeatAgentIds(inventory, reported.map((a) => a?.id))
    if (agents.length < inventory.length && !agentsCapLogged) {
      agentsCapLogged = true
      log(`heartbeat: this computer has ${inventory.length} agents and the server takes at most ${agents.length}; the heartbeat names the kept and watched ones first`)
    }
    const version = manifest?.version && VERSION_RE.test(manifest.version) ? manifest.version : '0.0.0'
    freshness = await checkFreshness()
    // The agents the last sweep looked at ride only while that sweep is younger than the gap between two
    // looks: after a sleep or a long job nobody has looked lately, and the Helper must not act as if it had.
    const { looked: _looked, ...unlooked } = keepAliveReport ?? {}
    const lookedFresh = lookedAtMs !== null && now() - lookedAtMs <= CHANNEL_DEAF_SEEN_GAP_MS
    const watcherHealth = {
      ...buildWatcherHealth({ boots: readBoots(home, fs), crash: readCrash(home, fs), now: now(), keepAlive: lookedFresh ? keepAliveReport : unlooked }),
      bundle: bundleHealth(freshness, state.bundleRefresh),
      windows: windowsHealth(windowsReport),
    }
    if (ctx.accounts) {
      const snapshot = await accountSnapshot()
      if (snapshot) watcherHealth.helperAccounts = snapshot
    }
    const res = await client.heartbeat({
      daemonVersion: version,
      env: { platform, machineId: credentials.machineId, role: 'watcher', agents, watcherHealth },
    })
    lastHeartbeatAt = now()
    writeState({ lastHeartbeatAt: new Date(lastHeartbeatAt).toISOString(), lastHeartbeatOk: res.ok, lastHeartbeatStatus: res.status })
    if (!res.ok) log(`heartbeat failed (status ${res.status}${res.error ? `, ${res.error}` : ''})`)
    return res
  }
  const heartbeatIfDue = async () => {
    if (now() - lastHeartbeatAt >= heartbeatIntervalMs) await heartbeat()
  }

  const ctx = {
    client,
    log,
    now,
    sleep,
    fs,
    exec,
    spawnDetached,
    env,
    home,
    platform,
    modules,
    manifest,
    credentials,
    secrets,
    username,
    nodePath: deps.nodePath ?? process.execPath,
    uid: deps.uid === undefined ? (typeof process.getuid === 'function' ? process.getuid() : null) : deps.uid,
    pidAlive: deps.pidAlive ?? defaultPidAlive,
    // Which release a clone may update to (lib/published-release.mjs); injected by tests, the network read otherwise.
    readPublishedTag: deps.readPublishedTag,
    execSync,
    kill: deps.kill ?? ((pid, signal) => process.kill(pid, signal)),
    hasTmux: deps.hasTmux,
    hasScript: deps.hasScript,
    hasCommand: deps.hasCommand,
    // Which Claude folder the owner's choice of login gives an agent's next start (the owner's Restart).
    nextAccountConfigDir: deps.nextAccountConfigDir ?? nextAccountConfigDir,
    // Whether that start can use that login at all (lib/agent-restart.mjs has the real one).
    checkAccountStart: deps.checkAccountStart,
    // Which service the owner's choice gives an agent now, asked of the server with the agent's own
    // pairing, as its launcher asks it (the owner's Restart; lib/agent-restart.mjs chosenBrainNow).
    fetch: fetchImpl,
    chosenBrainNow: deps.chosenBrainNow,
    pluginRootOverride: deps.pluginRootOverride ?? null,
    jobDeadlineMs: deps.jobDeadlineMs ?? JOB_DEADLINE_MS,
    staggerMs: deps.staggerMs ?? STAGGER_MS,
    verifyTimeoutMs: deps.verifyTimeoutMs ?? VERIFY_TIMEOUT_MS,
    checkupDeadlineMs: deps.checkupDeadlineMs ?? PASS_DEADLINE_MS,
    // The limit watch: where the Windows console helper is (lib/limit-keys.mjs).
    limitHelperDir: deps.limitHelperDir ?? defaultLimitHelperDir(),
    // The signed in Claude account, the only login proof a limit press may stand on (lib/claude-account-id.mjs).
    // The account reads of the limit watch: the process's one status reader (a folder at most once a
    // minute, shared with the switcher), peeked so a sweep never waits for the CLI.
    readClaudeAccount: deps.readClaudeAccount ?? peekAccount(sharedStatusReader),
    heartbeatIfDue,
    publishAccounts: heartbeat,
    writeState,
    busy: false,
  }
  if (env.HOAI_HELPER_ACCOUNTS !== 'false') ctx.accounts = createAccountWatcher(ctx, deps.accountPorts)

  // F8: the sweep runs inline, and one sweep can install (up to 10 min) and
  // restart plus verify (up to 2 min). Without a touch in between the backend
  // saw nothing for that long: the watcher read offline after 3 min (the app
  // then offered to set it up again, and an agent heartbeat could ask for a
  // reinstall over this live watcher), and an owner's job was not acked inside
  // its 60 s window and failed as "unreachable". The sweep calls keepOnline
  // between agents, through verify and on a tick during a long command; here it
  // heartbeats when due and picks up job frames, acking them at once and
  // running them right after the sweep (one job or sweep at a time).
  const deferredFrames = []
  let lastTouchAt = 0
  const keepOnline = async () => {
    if (now() - lastTouchAt < KEEP_ONLINE_TOUCH_MS) return
    lastTouchAt = now()
    await heartbeatIfDue()
    const res = await client.pending(0)
    const polledAt = new Date(now()).toISOString()
    writeState({ lastPollAt: polledAt, lastPollStatus: res.status, ...(res.ok ? { lastPollOkAt: polledAt } : {}) })
    if (!res.ok) return
    for (const frame of Array.isArray(res.json?.frames) ? res.json.frames : []) {
      const rpcId = String(frame?.rpcId ?? '').trim()
      if (!rpcId) continue
      // The backend returns a frame on every poll until an ack lands, so one
      // whose ack was lost comes back on the next touch: acked again, but it
      // is already deferred and runs once (a second run would repeat the job).
      const already = deferredFrames.some((f) => String(f?.rpcId ?? '').trim() === rpcId)
      if (!already) log(`frame ${rpcId} picked up during the keep-alive sweep; acked now, run after it`)
      await ackFrame(ctx, rpcId)
      if (!already) deferredFrames.push(frame)
    }
  }

  const keepAliveSweep = deps.keepAliveSweep ?? runKeepAliveSweep
  const sweep = async () => {
    lastTouchAt = now()
    try {
      const report = await keepAliveSweep({
        home,
        env,
        platform,
        fs,
        exec,
        execSync,
        spawnDetached,
        kill: ctx.kill,
        now,
        sleep,
        log,
        scrub: (line) => scrubLine(line, { home, username, secrets }),
        pidAlive: ctx.pidAlive,
        nodePath: ctx.nodePath,
        uid: ctx.uid,
        manifest,
        pluginRootOverride: ctx.pluginRootOverride,
        fetchKeepAlive: () => client.get(KEEPALIVE_ENDPOINT),
        hasTmux: ctx.hasTmux,
        hasScript: ctx.hasScript,
        hasCommand: ctx.hasCommand,
        verifyTimeoutMs: ctx.verifyTimeoutMs,
        keepOnline,
      })
      // `agents` stays the cleared list (the limit watch below presses a key for those ids and no others); a
      // deaf agent the sweep only watches rides `watched`, a list of its own, to the heartbeat.
      keepAliveReport = {
        enabled: Boolean(report?.enabled),
        agents: Array.isArray(report?.agents) ? report.agents : [],
        ...(Array.isArray(report?.watched) ? { watched: report.watched } : {}),
        ...(Array.isArray(report?.looked) ? { looked: report.looked } : {}),
      }
      lookedAtMs = Array.isArray(report?.looked) ? now() : null
      showAgentWindows = report?.showAgentWindows === true
      agentWindows = report?.agentWindows && typeof report.agentWindows === 'object' ? report.agentWindows : null
    } catch (err) {
      // A sweep must never stop the job loop: the app's own jobs still need answering. It looked at nobody.
      lookedAtMs = null
      log(`keep-alive sweep failed: ${shortError(err)}`)
    }
  }

  // The limit watch (lib/watcher-limit.mjs): right after the sweep, for the agents it cleared, ONE
  // Enter on an agent stuck on the usage limit screen once usage is back. Never when the switch is off.
  const limitPass = deps.limitPass ?? runLimitPass
  const freeLimits = async () => {
    if (!keepAliveReport.enabled) return
    const ids = keepAliveReport.agents.map((a) => String(a?.id ?? '')).filter((id) => /^\d{1,16}$/.test(id))
    if (ids.length === 0) return
    try {
      await limitPass({
        home,
        env,
        platform,
        fs,
        exec,
        execSync,
        now,
        sleep,
        log,
        pidAlive: ctx.pidAlive,
        uid: ctx.uid,
        assistantIds: ids,
        tmuxPath: limitTmuxPath({ platform, env, home, fs, hasTmux: ctx.hasTmux }),
        helperDir: ctx.limitHelperDir,
        readAccount: ctx.readClaudeAccount,
        keepOnline,
      })
    } catch (err) {
      // Like the sweep: never a reason to stop answering jobs.
      log(`limit watch failed: ${shortError(err)}`)
    }
  }

  // Viewers beside the running agents, never the agents themselves (lib/agent-windows.mjs).
  const windowsPass = deps.windowsPass ?? runWindowsPass
  const viewerContext = { platform, env, exec, viewerDir: deps.viewerDir }
  if (platform === 'win32') ctx.olderViewerOpen = () => hasOlderViewer(viewerContext)
  const showWindows = async () => {
    try {
      const out = await windowsPass({
        ...viewerContext,
        home,
        fs,
        spawnDetached,
        now,
        log,
        show: showAgentWindows,
        agentWindows,
        memory: windowsMemory,
        pidAlive: ctx.pidAlive,
        execSync,
        uid: ctx.uid,
        hasTmux: deps.hasTmux,
        hasCommand: deps.hasCommand,
      })
      windowsMemory = out.memory
      windowsReport = out.report
      writeState({ viewers: viewerMemoryForState(windowsMemory) })
    } catch (err) {
      // Like the sweep: a window is never a reason to stop answering jobs.
      log(`windows pass failed: ${shortError(err)}`)
    }
  }

  // Both job and automatic refresh use this after the staged load succeeds.
  // Persist the release before the swap so either watcher can reopen the windows.
  ctx.beforeBundleSwap = async () => {
    const out = await closeViewersForSwap({ ...viewerContext, home, now, memory: windowsMemory })
    if (out.memory === windowsMemory) return
    windowsMemory = out.memory
    writeState({ viewers: viewerMemoryForState(windowsMemory) })
  }

  let backoff = 0
  for (;;) {
    if (now() - lastHeartbeatAt >= heartbeatIntervalMs) {
      await heartbeat()
      // Between jobs, right after the heartbeat that reported it: a bundle the installed plugin has
      // moved past is refreshed with no job (board row 0c659c85). Before the sweep, so the sweep runs
      // the new code; no frame is held here (the deferred ones were all run last round).
      let refreshExit = null
      try {
        refreshExit = await autoRefreshWatcher({ ctx, freshness, lastRefresh: state.bundleRefresh, home, fs, now, manifest, platform, log, writeState, scrub: (line) => scrubLine(line, { home, username, secrets }), liveFingerprint })
      } catch (err) {
        log(`watcher self refresh failed: ${shortError(err)}`)
      }
      if (refreshExit != null) {
        log(`exiting with ${refreshExit} for the service manager to restart the refreshed bundle`)
        return refreshExit
      }
      // Right after the heartbeat, once per interval (design 5); never inside a
      // job (a job's own heartbeatIfDue does not sweep), and its states ride the
      // NEXT heartbeat.
      await sweep()
      try {
        await ctx.accounts?.tick()
      } catch {
        log('helper account change unavailable')
      }
      await freeLimits()
      await showWindows()
      while (deferredFrames.length > 0) {
        const exitCode = await handleFrame(ctx, deferredFrames.shift(), { acked: true })
        if (exitCode != null) {
          log(`exiting with ${exitCode} for the service manager to restart the refreshed bundle`)
          return exitCode
        }
      }
    }
    const res = await client.pending(LONG_POLL_WAIT_S)
    const polledAt = new Date(now()).toISOString()
    writeState({ lastPollAt: polledAt, lastPollStatus: res.status, ...(res.ok ? { lastPollOkAt: polledAt } : {}) })
    if (!res.ok) {
      backoff = nextBackoff(backoff)
      log(`poll failed (status ${res.status}${res.error ? `, ${res.error}` : ''}); retrying in ${backoff / 1000}s`)
      if (once) return 1
      await sleep(backoff)
      continue
    }
    backoff = 0
    const frames = Array.isArray(res.json?.frames) ? res.json.frames : []
    for (const frame of frames) {
      const exitCode = await handleFrame(ctx, frame)
      if (exitCode != null) {
        log(`exiting with ${exitCode} for the service manager to restart the refreshed bundle`)
        return exitCode
      }
    }
    if (once) return 0
  }
}
