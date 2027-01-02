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
 *               GET  /vault/subscriptions/usage-links             -> {links:[{subscriptionId, provider, accountLabel}]}
 *               POST /vault/subscriptions/:id/usage               one measured reading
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

import { homedir, uptime } from 'node:os'

import { claudeConfigDir, isUnderPluginsDir } from '../bin/bgos-install-method.mjs'
import {
  buildLaunchRecipe,
  defaultPidAlive,
  joinDir,
  listAgents,
  readFolderPin,
  validAssistantId,
  verifyKeepaliveMarker,
  writeLaunchRecipe,
} from './agent-inventory.mjs'
import { relaunchAgent, relaunchOnNewLogin } from './agent-relaunch.mjs'
import { PLUGIN_SKIPPED_HOLD, liveAgentDaemonPid, pluginSkipped, restartAgent, restartTierFor } from './agent-restart.mjs'
import { agentTaskSpec } from './agent-task-win32.mjs'
// hoai-watcher status reads each Windows agent's task back through these (board row d6198bb6): the
// entry imports only modules a 0.61.4 bundle already had, and this is one.
export { agentTaskRegistration, agentTaskStatus } from './agent-task-win32.mjs'
import { viewerMemoryForState, viewerMemoryFromState, windowsHealth } from './agent-windows-plan.mjs'
import { closeViewersForSwap, hasOlderViewer, initialWindowsReport, runWindowsPass } from './agent-windows.mjs'
import { PASS_DEADLINE_MS, checkupPass } from './agent-checkup.mjs'
import { AGENT_STATE_FILE_NAME, CHANNEL_DEAF_SEEN_GAP_MS, advanceAgentRecord, decideCreateLaunch, isOwnerAskedOutcome, keepAliveSettingLabel } from './keepalive-plan.mjs'
import { WAITING_FOR_OWNER, parseLiveMarker, proveLiveBefore, verifyAgent } from './agent-verify.mjs'
import { createAccountWatcher, sharedStatusReader } from './helper-account-watcher.mjs'
import { peekAccount } from './claude-account-id.mjs'
import { preseedClaudeTrust } from './claude-preseed.mjs'
import { readPublishedReleaseTag, releaseIsNewer, releaseTagRefspec, releaseTagVersion } from './published-release.mjs'
import { listProcesses, parseCgroupProcs } from './process-tree.mjs'
import { defaultExecSync } from './service-supervision.mjs'
import { atUsageDeadline, createUsageDiscovery, createUsagePublisher } from './subscription-usage.mjs'
import { createUsageReader } from './claude-usage.mjs'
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
  writeWatcherState,
} from './watcher-bundle.mjs'
import { WATCHER_HIDDEN_LAUNCHER_FILE, readWatcherCredentials } from './watcher-service.mjs'
import { defaultLimitHelperDir, limitTmuxPath } from './limit-keys.mjs'
import { COULD_NOT_RESTART, HELD_BY_OTHER_LIMIT, noticeWhyForScreen } from './limit-screen.mjs'
import { observeAccountStop, readAccountStop, runAccountPass } from './watcher-account.mjs'
import { freeLimitFor, limitFreeObservation, limitHeldFor, runLimitPass } from './watcher-limit.mjs'
import { LOGIN_FILE_MISSING, LOGIN_FILE_MISSING_WORDS, PAIR_AGAIN_FIX, lostLoginDetail, lostLoginHere } from './lost-login.mjs'
import {
  CHECKUP_DETAIL_MAX,
  HOLDS_KEPT_SKIPPED,
  MAX_CHECKUP_ACTIONS,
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

// At most 32 saved accounts. Bound the decoded body even on a chunked response.
async function usageLinksJson(res) {
  const reader = res.body?.getReader()
  if (!reader) return null
  const chunks = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return JSON.parse(Buffer.concat(chunks).toString('utf8'))
    size += value.byteLength
    if (size > 16_384) {
      void reader.cancel().catch(() => {})
      return null
    }
    chunks.push(value)
  }
}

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
        ...(opts.usage && { redirect: 'error', cache: 'no-store' }),
        headers: {
          'X-BGOS-Pairing': token,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller ? controller.signal : undefined,
      })
      if (opts.usage) {
        let json = null
        if (method === 'GET' && res.ok) json = await usageLinksJson(res)
        else void res.body?.cancel?.().catch(() => {})
        return { ok: res.ok, status: res.status, json, text: '', error: null, retryAfter: res.headers?.get?.('Retry-After') }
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
    usageLinks: () => request('GET', 'vault/subscriptions/usage-links', undefined, { usage: true }),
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
      const out = await verifyAgent(row, { restartedAtMs, fs, now, sleep, timeoutMs: timeoutMs ?? ctx.verifyTimeoutMs, requestProbe: true, pidAlive: ctx.pidAlive ?? defaultPidAlive, log })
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

const FREE_LIMIT_HELD = 'Nothing pressed: the Helper already tried Enter on its usage limit screen less than an hour ago, and it does that at most once an hour.'
/** The same limit answered the check up's Enter. */
const STILL_SHOWED_LIMIT = 'The Helper pressed Enter once. Claude still showed the limit. '
/** A restart that is due and was not made here: only an agent the Helper keeps running gets a later look of its own. */
const RESTART_LATER = 'Tap Restart, or wait a few minutes if the Helper keeps this agent running: it then restarts it by itself.'
const FREE_LIMIT_LATE = `Not fixed yet: ${STILL_SHOWED_LIMIT}This check up had no time left to restart it on the new login. ${RESTART_LATER}`
/** Why no other Claude login counts for a restart right now (lib/watcher-limit.mjs loginNow), and what the owner can do. `own`:
 *  the agent has a Claude folder, so a login, of its own, and signing in on the computer does not help it. */
const noOtherLoginWords = (why, own = false) => {
  const forIt = own ? ' for this agent' : ''
  if (why === 'the_same_login') return `The Claude login that hit the limit is the one signed in${forIt} right now, so it was not restarted. Sign in to another Claude login${forIt} and tap Restart, or wait for the limit to reset.`
  if (Object.hasOwn(HELD_BY_OTHER_LIMIT, why)) return HELD_BY_OTHER_LIMIT[why]
  if (why === 'signed_out' || why === 'no_login_in_account_file') return `Nobody is signed in to Claude ${own ? 'for this agent' : 'on this computer'} right now, so it was not restarted. Sign in${forIt} and tap Restart.`
  if (why === 'login_moved') return `The Claude login${forIt} changed again just now, so it was not restarted yet. Tap Restart if it is still stopped in a few minutes.`
  if (why === 'history_unreadable') return "The Helper could not read this agent's history right now, so it was not restarted. Tap Restart if it is still stopped in a few minutes."
  if (why === 'stop_login_not_kept') return `The Helper cannot tell which Claude login hit the limit, so it did not restart it. If another one is signed in${forIt} now, tap Restart.`
  return `The Helper could not read which Claude login is signed in${forIt} right now, so it did not restart it. Tap Restart if it is still stopped in a few minutes.`
}
/** An agent that is up and stands on Claude Code's account question: every result that names it. */
const ASKS_OWNER_WORDS = 'it is up, and asks you in its chat which Claude account to go on with'
/** A restart the check up had planned is not made after the limit step restarted the agent in the same check up. */
const RESTARTED_ON_NEW_LOGIN = 'restarted_on_new_login'
// Why an approved Enter did not go out (lib/watcher-limit.mjs freeLimitFor, lib/limit-keys.mjs pressEnterOnce).
const NOT_PRESSED_WORDS = {
  account_held: "Did not restart: at its start Claude Code asks which Claude account to go on with, and only you can answer that. In a terminal, open the agent's folder, run hoai and choose.",
  account_pending: 'Did not press or restart: Claude Code asks which Claude account to go on with, and only you can answer that. Its card is in the agent\'s chat.',
  screen_changed: 'Did not press: the screen changed before the key.',
  record_unsaved: 'Did not press: the Enter could not be recorded on disk first, so no key was sent.',
  // The helper was cut off after it was started: the key may or may not have gone out.
  helper_timed_out: 'The Windows helper timed out; the Enter may have reached its window. The next try is an hour away.',
  // tmux send-keys failed, or was cut off by its timeout after it started.
  inject_failed: 'The Enter could not be confirmed sent. The next try is an hour away.',
}
/** Why no key can be pressed in its window, for a notice's `why` (lib/limit-screen.mjs noticeWhyForScreen). */
const CANNOT_PRESS_WORDS = {
  no_tmux: 'the Helper cannot press keys in its window on this computer',
  no_console: 'the Helper could not reach its window',
  screen_unreadable: 'the Helper could not read its screen',
  screen_unclear: 'its screen does not show the limit choices clearly',
  selection_elsewhere: 'another choice than Stop and wait for limit to reset is marked on its screen',
  unsupported: 'the Helper cannot press keys on this computer',
}
const cannotPressWords = (reason) => CANNOT_PRESS_WORDS[reason] ?? CANNOT_PRESS_WORDS[noticeWhyForScreen(reason)]
/** Why usage is back (usageBackFrom). */
const BACK_WORDS = { login_changed: ' (another Claude login is signed in now)', reset_passed: ' (its limit has reset)' }

/**
 * The checkup's words for the limit watch's outcome (lib/watcher-limit.mjs freeLimitFor): the step's
 * state, the DTO outcome, and the detail the owner reads.
 * @returns {{ step: 'ok' | 'skip' | 'fail', outcome: 'fixed' | 'not_fixed' | 'skipped', detail: string, held?: string }}
 *   `held`: why nothing was tried yet, for the job's count of what is not fixed yet
 */
export function freeLimitResult(out) {
  const back = BACK_WORDS[out.how] ?? ''
  // A reason ends on a name from the code, for the log.
  const why = out.reason ? ` (${String(out.reason).replace(/ \([\w:]+\)/g, '')})` : ''
  switch (out.outcome) {
    case 'freed':
      return { step: 'ok', outcome: 'fixed', detail: `Pressed Enter once on its usage limit screen${back}; it answered at ${new Date(out.answeredAtMs ?? out.pressedAtMs).toISOString()}.` }
    case 'closed':
      return { step: 'ok', outcome: 'fixed', detail: `Pressed Enter once on its usage limit screen${back}; the screen closed and it answers the next message.` }
    case 'restarted':
      if (out.asksOwner) return { step: 'ok', outcome: 'fixed', detail: `Restarted it on the new login at ${new Date(out.restartedAtMs).toISOString()}; ${ASKS_OWNER_WORDS}.` }
      return { step: 'ok', outcome: 'fixed', detail: `Restarted it on the new login at ${new Date(out.restartedAtMs).toISOString()}, and it is back.` }
    case 'restart_failed':
      return { step: 'fail', outcome: 'not_fixed', detail: 'Restarted it on the new login, but it has not answered yet. Tap Restart now if it stays quiet.' }
    case 'cannot_restart':
      // Every try of that restart was made and none went out (lib/watcher-limit.mjs couldNotRestart). Its owner's own may.
      return { step: 'fail', outcome: 'not_fixed', detail: `Not fixed yet: ${out.pressedAtMs ? STILL_SHOWED_LIMIT : ''}${COULD_NOT_RESTART} Tap Restart now.` }
    case 'restart_due':
      // Claude Code leaves HOAI out: the restart step's own words for that (runCheckupJob), and nothing failed.
      if (out.held) return { step: 'skip', outcome: 'not_fixed', held: PLUGIN_SKIPPED_HOLD, detail: `Not fixed yet: ${out.pressedAtMs ? 'The Helper pressed Enter once, and ' : ''}${out.held}` }
      // The same limit answered the Enter with no time left in this check up for the restart (restartLate). Only an agent
      // the Helper keeps running gets a later look of its own, so the words end on the Restart button.
      if (out.late) return { step: 'skip', outcome: 'not_fixed', held: 'pass_deadline', detail: FREE_LIMIT_LATE }
      // The same limit answered the Enter, and no other login than at the stop is signed in at this moment (loginNow).
      if (out.noLogin) return { step: 'skip', outcome: 'not_fixed', held: 'no_other_login', detail: `Not fixed yet: ${STILL_SHOWED_LIMIT}${noOtherLoginWords(out.noLogin, out.ownLogin)}` }
      // The last restart, before that Enter or after it, did not go out; the next try is half an hour later (triesAhead).
      if (out.failed) return { step: 'fail', outcome: 'not_fixed', detail: `Not fixed yet: ${STILL_SHOWED_LIMIT}The last restart did not work. Tap Restart, or wait up to half an hour if the Helper keeps this agent running: it then tries again by itself.` }
      // The try of that restart could not be written down, so it was not made (restartOnNewLogin).
      if (out.unsaved) return { step: 'skip', outcome: 'not_fixed', held: 'record_unsaved', detail: `Not fixed yet: ${out.pressedAtMs ? STILL_SHOWED_LIMIT : ''}The Helper could not save the restart request, so it was not restarted. ${RESTART_LATER}` }
      if (out.pressedAtMs) return { step: 'skip', outcome: 'skipped', detail: `Pressed Enter once on its usage limit screen${back || ' (usage is back)'}; ${out.moved ? 'something happened in its window right after that' : 'its screen could not be read after that'} and it may be at work now, so nothing was restarted.` }
      // Somebody restarted it a moment ago (startedJustNow): it was not at work, it is starting.
      if (out.starting) return { step: 'skip', outcome: 'skipped', detail: `The login changed, but it was restarted a moment ago and may still be starting${why}; nothing was restarted on top of that.` }
      return { step: 'skip', outcome: 'skipped', detail: `The login changed and it may be coming back by itself${why}; it was at work a moment ago, so nothing was restarted.` }
    case 'still_limited':
      if (out.restartedAtMs) return { step: 'ok', outcome: 'not_fixed', detail: 'Restarted it on the new login, but Claude still refuses on this login; the watcher now waits for the limit to reset.' }
      return { step: 'ok', outcome: 'not_fixed', detail: 'Pressed Enter once on its usage limit screen, but Claude still refuses on this login; the watcher now waits for the limit to reset.' }
    case 'not_taken':
      return { step: 'fail', outcome: 'not_fixed', detail: 'Pressed Enter once on its usage limit screen, but the screen did not close. Tap Restart now, or press Enter in its window.' }
    case 'not_pressed':
      return { step: 'fail', outcome: 'not_fixed', detail: NOT_PRESSED_WORDS[out.reason] ?? (Object.hasOwn(CANNOT_PRESS_WORDS, out.reason ?? '') ? `Did not press: ${CANNOT_PRESS_WORDS[out.reason]}.` : 'Did not press Enter. The next look tries again.') }
    case 'cannot_press':
      return { step: 'fail', outcome: 'not_fixed', detail: `Could not press Enter here (${cannotPressWords(out.reason)}). Tap Restart now, or choose Stop and wait for limit to reset in its window.` }
    case 'waiting':
      // What was done before could not be read at that look, so it did nothing (freeLimitFor).
      if (out.unread) return { step: 'skip', outcome: 'not_fixed', held: 'record_unread', detail: 'Not fixed yet: The Helper could not read its own notes about this agent just now, so it did nothing. Try again in a minute.' }
      return { step: 'skip', outcome: 'skipped', detail: FREE_LIMIT_HELD }
    case 'limited':
      // Its restart was due, and the login read right before it was no other than at the stop (restartOnNewLogin).
      if (out.noLogin) return { step: 'skip', outcome: 'not_fixed', held: 'no_other_login', detail: `Not fixed yet: ${noOtherLoginWords(out.noLogin, out.ownLogin)}` }
      return { step: 'skip', outcome: 'skipped', detail: 'Nothing pressed: its usage limit is not over yet.' }
    case 'none':
      // Restarted since Claude last refused it, with its connector live: that refusal was the session's before.
      if (out.reason === 'restarted_since') return { step: 'skip', outcome: 'skipped', detail: 'Nothing pressed: it was restarted after Claude last refused it, and it is connected again. Send it a message to see it work.' }
      return { step: 'skip', outcome: 'skipped', detail: 'Nothing pressed: the Helper sees no usage limit that stops it right now.' }
    case 'no_picker':
      return { step: 'skip', outcome: 'skipped', detail: 'Nothing pressed: the Helper does not see the choices of its usage limit screen. Tap Restart now if it is still stopped.' }
    default:
      return { step: 'skip', outcome: 'skipped', detail: 'Nothing pressed.' }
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
 *   report          C8, C9, C10 and every cause the watcher may not fix: the owner's words, not_fixed.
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
    spawnImpl: ctx.spawnImpl,
    // Which Claude account is signed in (lib/claude-account-id.mjs); injected by tests.
    readAccount: ctx.readClaudeAccount,
    keepOnline: ctx.heartbeatIfDue,
    // Never for a check up the Helper started alone: an agent that is kept running has the sweep's own pass
    // for this, and one that is not is not the Helper's to restart.
    ...(checkupAlone(job) ? {} : { restart: (r, opts) => relaunchOnNewLogin(ctx, r, opts) }),
  }
  let install
  let seen
  try {
    install = await observeInstall({ row, env, home, fs, modules, manifest, pluginRootOverride: ctx.pluginRootOverride })
    seen = await observeAgentForCheckup({ row, install, home, env, platform, fs, exec, now: now(), pidAlive: ctx.pidAlive, uid: Number.isInteger(ctx.uid) ? ctx.uid : null, realpath: ctx.realpath, bootedAtMs: ctx.bootedAtMs?.() ?? null, alone: checkupAlone(job), limitHeld: limitHeldFor({ home, fs, assistantId: row.assistantId }) })
    // A live pane outranks a stale transcript. As in the sweep, only the owner can answer it.
    const obs = seen.observation
    if (obs.claudeAlive === true) {
      const known = obs.stateFresh ? obs.agentState?.claudePid : null
      const pid = known ?? (seen.claudes.length === 1 ? seen.claudes[0].pid : null)
      const pane = await observeAccountStop(row, { ...limitCtx, checkup: true }, pid).catch(() => null)
      // Only a live recovery clears a stop. A read failure, blank frame or missing
      // tmux path is not proof that this same Claude process has resumed.
      const pending = readAccountStop(fs, row.stateDir)
      obs.accountScreen = !!pane?.account || (pid !== null && pending?.claudePid === pid)
      // Its start left the question up, and the chat is back or the question is over: that look has put the line right.
      if ((pane?.live || pane?.over) && isOwnerAskedOutcome(obs.launchStatus?.outcome)) obs.launchStatus = { ...obs.launchStatus, outcome: 'live' }
    }
    if (!obs.accountScreen && obs.transcriptError?.kind === 'rate_limit') obs.limitFree = limitFreeObservation(row, limitCtx)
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
  /** The limit step restarted the agent on the new login in this check up; `back`: and proved it back. */
  let limitRestart = null
  /** A file step of this check up installed something. It runs after the limit step, so after that restart. */
  let filesChanged = false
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
      const out = await freeLimitFor(row, limitCtx, { deadlineAt: deadlineAt - CHECKUP_REPORT_MARGIN_MS, asked: true })
      log(`checkup ${id}: free_limit ${out.outcome}${out.reason ? ` (${out.reason})` : ''}`)
      if (typeof out.restartedAtMs === 'number') limitRestart = { back: out.outcome === 'restarted' }
      const done = freeLimitResult(out)
      if (done.held) heldReasons.push(done.held)
      if (done.step === 'ok') steps.ok(r.id, out.outcome)
      else if (done.step === 'skip') steps.skip(r.id, done.held ?? out.outcome)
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
        filesChanged = true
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
      // One check up, one restart. The limit step restarted the agent on the new login a moment ago, and what this
      // step was planned for was seen before that. The new session is looked at again and never ended on what the old
      // one showed. A cause counts as fixed only when that restart proved the agent back AND this look sees a connector
      // that is alive and is not the old session's (a claude in its first minutes is not named for a connector that is
      // down, so a cause that is merely not named proves nothing) AND the cause is gone. What this check up installed after
      // that restart is not in the session that runs, so a restart planned to apply it is still owed. Whatever is
      // left is for the owner's Restart: this check up's own next restart is held for half an hour by the one made
      // (the keep-alive record's lastRestartAt).
      if (limitRestart) {
        const again = await observeAgentForCheckup({ row, install, home, env, platform, fs, exec, now: now(), pidAlive: ctx.pidAlive, uid: Number.isInteger(ctx.uid) ? ctx.uid : null, realpath: ctx.realpath, bootedAtMs: ctx.bootedAtMs?.() ?? null, alone: checkupAlone(job) }).catch(() => null)
        const obsNow = again?.listed === true ? again.observation : null
        const foundNow = obsNow ? checkupPass(obsNow).findings.map((f) => f.cause) : null
        const up = obsNow !== null && again.daemonPid !== null && again.daemonPid !== seen.daemonPid
        const owed = (c) => filesChanged && (c === 'C6' || c === 'C7')
        const gone = limitRestart.back && up ? causes.filter((c) => !foundNow.includes(c) && !owed(c)) : []
        const still = causes.filter((c) => !gone.includes(c))
        log(`checkup ${id}: restarted on the new login in this check up; looked again, ${obsNow === null ? 'could not see it' : `${up ? 'it is up' : 'its connector is not seen'}, no longer found: ${gone.join(', ') || 'none'}`}; no second restart`)
        steps.skip(r.id, RESTARTED_ON_NEW_LOGIN)
        if (gone.length > 0) record(gone, r.kind, 'fixed', 'Fixed by the restart on the new login; no second restart was made.')
        if (still.length > 0) {
          heldReasons.push(RESTARTED_ON_NEW_LOGIN)
          record(still, r.kind, 'not_fixed', 'Not fixed yet: it was restarted on the new login just now, and one check up restarts an agent only once. Give it a few minutes; if it is still not right, tap Restart.')
        }
        await post('running')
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
      // A claude started now would leave the plugin out: not restarted into that, nothing spent.
      const skipped = pluginSkipped(row, { fs, now: now(), env })
      if (skipped) {
        steps.skip(r.id, skipped.reason)
        heldReasons.push(skipped.reason)
        record(causes, r.kind, 'not_fixed', `Not fixed yet: ${skipped.why}`)
        continue
      }
      // Spent BEFORE the act, on the record the sweep reads, so a watcher killed mid restart keeps it.
      const acted = spendCheckupRestart(readKeepAliveRecord(home, fs, id), now(), { deafAlone: checkupAlone(job) && causes.includes('C3') })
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
      // It went out: the mark beside its stamp comes off (spendCheckupRestart), before the wait for the old claude.
      const { restartNotSentAt: _went, ...sent } = acted
      writeKeepAliveRecord(home, fs, id, sent, now())
      if (wedge.length > 0) {
        await endOldClaudes({ claudes: wedge, kill: ctx.kill, pidAlive: ctx.pidAlive, sleep: onlineSleep, now, relist: relistFor(ctx), log, id, platform })
      }
      steps.ok(r.id, `via ${out.how}`)
      restarted = { causes, kind: r.kind, how: out.how, acted: sent, restartedAtMs, verb: a.action === 'start' ? 'Started' : 'Restarted' }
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
      const verified = await verifyAgent(row, { restartedAtMs: restarted.restartedAtMs, fs, now, sleep: onlineSleep, timeoutMs, requestProbe: true, pidAlive: ctx.pidAlive ?? defaultPidAlive, log })
      log(`checkup ${id}: verify ${verified.ok ? 'live' : 'FAILED'} ${verified.message} ${evidenceString(verified.evidence)}`)
      if (verified.ok) {
        steps.ok(r.id, `live ${evidenceString(verified.evidence)}`.trim())
        const at = verified.evidence?.lastLiveAt || new Date(now()).toISOString()
        const came = verified.message === WAITING_FOR_OWNER ? ASKS_OWNER_WORDS : `it answered at ${at}`
        record(restarted.causes, restarted.kind, 'fixed', `${restarted.verb} it (via ${restarted.how}); ${came}.`)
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

/**
 * The owner's Restart for ONE agent (KC, msg 1048 220142): end its session and start it again,
 * resuming the same conversation, whatever its health. No check up, no safe moment, no turn hold,
 * no restart budget: the owner pressed it, and an agent that looks healthy can still be stuck where
 * nothing can be typed (a usage limit screen with no window). Only the owner's job (`requestedBy:
 * 'owner'`, which only the backend's owner route sets) for exactly one agent on this computer.
 *
 *   observe   the agent's row and its own claude processes (proven by pin, folder or state; the
 *             check up's observer), never another agent's.
 *   restart   wake its claude (SIGCONT: a stopped process keeps every stop signal pending), hand
 *             the restart to its own authority (the launcher's marker, the service, the keepalive
 *             script, the task, or its recipe; each resumes the pinned session), and end the old
 *             claude with SIGKILL if it is still the same process after the grace.
 *   verify    the boot hello: the new session itself acts on a channel event; or a real turn of it
 *             (back, catching up); or Claude's own refusal at the usage limit, said as that. While
 *             anything of the agent runs it has the whole time (lib/agent-relaunch.mjs).
 *   start     only when the verify did not answer AND nothing of the agent runs any more (the
 *             launcher stood down, or used its relaunches this hour): its row is read again and it
 *             is started through whatever authority is left, then verified once more.
 *
 * The keep-alive record gets the restart (so the sweep does not add its own on top), and none of the
 * Helper's budget is spent: attempts are left as they were.
 * @returns {Promise<{ state: string, exitCode: null }>}
 */
/**
 * When the agent was last restarted at or after `sinceMs`, by this watcher's keep-alive sweep (its record says
 * restarted) or by the agent's own idle update (its record's last requested attempt, on a record the daemon wrote), or null.
 * @returns {number | null}
 */
function lastRestartSince(ctx, row, id, sinceMs) {
  const stamps = []
  const kept = readKeepAliveRecord(ctx.home, ctx.fs, id)
  // An update restart is stamped on its own field (lastUpdateRestartAt), a recovery on lastRestartAt.
  if (kept?.state === 'restarted') stamps.push(Date.parse(kept.lastRestartAt), Date.parse(kept.lastUpdateRestartAt))
  try {
    // lib/idle-update.mjs IDLE_UPDATE_FILE_NAME, beside the agent's other records.
    const idle = JSON.parse(ctx.fs.readFile(joinDir(row.stateDir, 'idle-update.json')) ?? 'null')
    // A record the watcher's own deadline claim wrote (`by: 'watcher'`) is the keep-alive record's to speak for, and
    // that counts its restart only once it restarted: one whose command failed, or whose session never came up live,
    // left the record asked for and restarted nobody, so a person's Restart after it still restarts.
    const attempts = Array.isArray(idle?.attempts) && idle?.by !== 'watcher' ? idle.attempts : []
    const asked = [...attempts].reverse().find((a) => a?.outcome === 'requested')
    if (asked) stamps.push(Date.parse(asked.at))
  } catch {
    // no record, or not one this can read: no restart of its own
  }
  const after = stamps.filter((ms) => Number.isFinite(ms) && ms >= sinceMs)
  return after.length > 0 ? Math.max(...after) : null
}

export async function runOwnerRestartJob(ctx, rpcId, job, { askedAtMs = null } = {}) {
  const { client, log, now, fs, exec, env, home, platform, modules, manifest } = ctx
  const startedAt = now()
  const deadlineAt = startedAt + (ctx.ownerRestartDeadlineMs ?? OWNER_RESTART_DEADLINE_MS)
  const steps = new StepLedger([{ id: 'observe', kind: 'observe' }])
  const post = (state, extra = {}) => client.progress(rpcId, { state, steps: steps.view(), ...extra, ...(extra.message ? { message: clip(extra.message) } : {}) })
  const fail = async (message) => {
    log(`restart ${rpcId}: ${message}`)
    await post('failed', { message })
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
  const row = listAgents({ home, env, platform, fs, pidAlive: ctx.pidAlive, execSync: ctx.execSync ?? defaultExecSync, now: now(), uid }).find((a) => a.assistantId === id) ?? null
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
  // One restart, one session. A Restart picked up while a keep-alive sweep ran is run after it; when that sweep (an
  // update deadline restart, say) or the agent's own idle update restarted the agent after the Restart was asked
  // for, the agent already runs a new session, and restarting it again would cut that session's first wake short.
  const metAtMs = Number.isFinite(askedAtMs) ? lastRestartSince(ctx, row, id, askedAtMs) : null
  if (metAtMs !== null) {
    const why = `already_restarted:${id}`
    steps.ok('observe', `restarted ${Math.max(0, Math.round((now() - metAtMs) / 1000))} s ago, after this Restart was asked for`)
    log(`restart ${rpcId}: ${why} (agent ${id} restarted after this Restart was asked for); not restarting it again`)
    await post('done', { message: why })
    return { state: 'done', exitCode: null }
  }
  steps.begin('observe')
  let install
  let seen
  try {
    install = await observeInstall({ row, env, home, fs, modules, manifest, pluginRootOverride: ctx.pluginRootOverride })
    seen = await observeAgentForCheckup({ row, install, home, env, platform, fs, exec, now: now(), pidAlive: ctx.pidAlive, uid, realpath: ctx.realpath })
  } catch (err) {
    steps.fail('observe', shortError(err))
    return fail(`observe_failed:${shortError(err)}`)
  }
  steps.ok('observe', `claude ${seen.claudes.map((c) => c.pid).join(',') || 'none'}`)
  log(`restart ${id}: owner restart; claude=${seen.claudes.map((c) => c.pid).join(',') || 'none'} daemon=${seen.daemonPid ?? 'none'}`)
  steps.add({ id: 'restart', kind: 'restart_agent', target: id, state: 'pending' })
  steps.add({ id: 'verify', kind: 'verify_agent', target: id, state: 'pending' })
  await post('running')

  // A claude started now would leave the plugin out: the running session is left as it is.
  const skipped = pluginSkipped(row, { fs, now: now(), env })
  if (skipped) {
    steps.skip('restart', skipped.reason)
    steps.skip('verify', 'nothing_restarted')
    return fail(skipped.message)
  }
  const out = await relaunchAgent(ctx, row, { install, seen, deadlineAt, reason: 'owner_restart', steps, post })
  // The backend reads these words (BGOS helper-state.ts ownerRestartOutcome): "; back, catching up" and
  // "; still on the Claude usage limit, resets at <time>" are its own cases, never a red "Still down".
  const how = out.again ? `started again via ${out.how}` : `restarted via ${out.how}`
  const done = async (tail) => {
    const message = `restarted ${id}${out.again ? ': started again' : ''} via ${out.how}; ${tail}`
    await post('done', { message })
    log(`restart ${rpcId} (${id}): done; ${message}`)
    return { state: 'done', exitCode: null }
  }
  switch (out.state) {
    case 'back':
      return done(`it answered at ${out.answeredAt}`)
    case 'asks_owner':
      return done(ASKS_OWNER_WORDS)
    case 'catching_up':
      return done('back, catching up')
    case 'limited':
      return fail(`not back: ${how}; still on the Claude usage limit${out.resetsAtMs !== null ? `, resets at ${new Date(out.resetsAtMs).toISOString()}` : ''}`)
    case 'restart_failed':
      return fail(`not back: the restart failed (${out.message})`)
    case 'start_failed':
      return fail(`not back: the start failed (${out.message})`)
    default: {
      // Its own service, task or hidden start runs a hoai that looks again. Any other may be one a person
      // typed, which does not, so nothing is promised for it.
      const next = ['service', 'task', 'recipe-hidden'].includes(out.how) ? 'HOAI tries again by itself' : 'if that lasts, press Fix'
      const deaf = out.running ? `. It is running but does not hear you yet; ${next}.` : ''
      return fail(`not back: ${how}, but it did not answer: ${out.message}${deaf}`)
    }
  }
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
 * The one line of a pairing that worked which its owner must still see: a file
 * of waiting keys was moved aside, and it may hold the only copy of a key
 * (bin/bgos-pair.mjs asideLine). '' when pairing printed none.
 */
const movedAsideNote = (stderr) =>
  /^\[bgos-pair\] (note: .*vault-host\.pending\.json .* and moved it to .*\.aside\..*?)\r?$/m.exec(String(stderr ?? ''))?.[1] ?? ''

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
  const pairedAs = paired.code === 3 ? 'paired (folder pin resolves the identity)' : 'paired'
  // With the step, and whole in this log: the app shows only the step messages it knows.
  const note = scrubLine(movedAsideNote(paired.stderr), { home, username: String(env.USER ?? env.USERNAME ?? ''), secrets: ctx.secrets })
  steps.ok('pair', note ? `${pairedAs}; ${note}` : pairedAs)
  if (note) log(`create_agent: pairing agent ${assistantId}: ${note}`)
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
  const verified = await verifyAgent(agent, { restartedAtMs, fs, now, sleep, timeoutMs: ctx.verifyTimeoutMs, requestProbe: true, pidAlive: ctx.pidAlive ?? defaultPidAlive, log })
  if (!verified.ok) return fail('verify', verified.message)
  steps.ok('verify', `live ${evidenceString(verified.evidence)}`.trim())
  await post('done', { message: `agent ${assistantId} live in ~/${AGENT_FOLDERS_DIR}/${folderName}` })
  log(`create_agent ${rpcId}: done (assistant ${assistantId})`)
  return { state: 'done', exitCode: null }
}

/** Dispatch one pending frame: ack, fetch the job body, run it single-flight. */
export async function handleFrame(ctx, frame, { acked = false, askedAtMs = null } = {}) {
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
    // `askedAtMs`: when a frame deferred past a keep-alive sweep was picked up, so a restart that sweep made is seen.
    else if (isOwnerRestartJob(job, kind)) outcome = await runOwnerRestartJob(ctx, rpcId, job, { askedAtMs })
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
    if (previous?.usageDiscovery && typeof previous.usageDiscovery === 'object') state.usageDiscovery = previous.usageDiscovery
    if (previous?.usageProbes && typeof previous.usageProbes === 'object') state.usageProbes = previous.usageProbes
    // And the windows pass's memory (board row d133ddb2): a viewer the owner closed stays closed
    // across this watcher's own restarts (a bundle refresh, a crash), for that agent session.
    if (previous?.viewers && typeof previous.viewers === 'object') state.viewers = previous.viewers
  } catch {
    // no previous state
  }
  const writeState = (patch) => {
    state = { ...state, ...patch }
    try {
      writeWatcherState(fs, statePath, state)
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
  const { discover, observe } = createUsageDiscovery({
    identity: credentials, now, getLinks: client.usageLinks, previous: state.usageDiscovery,
    nextAt: publishUsage.nextAt,
    save: usageDiscovery => writeState({ usageDiscovery }),
  })
  const readUsage = createUsageReader({
    home, fs, env, platform, now, log, previous: state.usageProbes, save: usageProbes => writeState({ usageProbes }),
    checkAccount: input => ctx.accounts.checkUsageAccount(input),
    cliVersion: () => ctx.accounts.cliVersion?.(), requestUsage: deps.accountPorts?.requestUsage,
  })
  let accountsRefresh = null
  let lastAccounts = null
  const updateUsage = async snapshot => {
    // The heartbeat can use an earlier snapshot after its 100 ms budget.
    // Only the background usage job waits for the current sign-in check.
    if (accountsRefresh) await accountsRefresh
    const jobs = await discover(snapshot.accounts, () => lastAccounts?.accounts)
    for (const job of jobs) {
      atUsageDeadline(job.due, now, ready => {
        if (ready && job.current()) publishUsage(job.id, () => readUsage(job))
      })
    }
  }
  const accountSnapshot = async () => {
    if (!accountsRefresh) {
      accountsRefresh = ctx.accounts.snapshot()
        .then(value => {
          observe(value.accounts)
          lastAccounts = value
        }).catch(() => { lastAccounts = null })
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
    if (now() < lastHeartbeatAt) {
      publishUsage.clamp()
      readUsage.clamp()
    }
    const inventory = listAgents({ home, env, platform, fs, pidAlive: deps.pidAlive ?? defaultPidAlive, execSync }).map((a) => a.assistantId)
    const reported = [...(Array.isArray(keepAliveReport?.agents) ? keepAliveReport.agents : []), ...(Array.isArray(keepAliveReport?.watched) ? keepAliveReport.watched : [])]
    const agents = heartbeatAgentIds(inventory, reported.map((a) => a?.id))
    if (agents.length < inventory.length && !agentsCapLogged) {
      agentsCapLogged = true
      log(`heartbeat: this computer has ${inventory.length} agents and the server takes at most ${agents.length}; the heartbeat names the kept and watched ones first`)
    }
    const version = manifest?.version && VERSION_RE.test(manifest.version) ? manifest.version : '0.0.0'
    freshness = await checkFreshness()
    const snapshot = ctx.accounts ? await accountSnapshot() : null
    // The agents the last sweep looked at ride only while that sweep is younger than the gap between two
    // looks: after a sleep or a long job nobody has looked lately, and the Helper must not act as if it had.
    const { looked: _looked, ...unlooked } = keepAliveReport ?? {}
    const lookedFresh = lookedAtMs !== null && now() - lookedAtMs <= CHANNEL_DEAF_SEEN_GAP_MS
    const watcherHealth = {
      ...buildWatcherHealth({ boots: readBoots(home, fs), crash: readCrash(home, fs), now: now(), keepAlive: lookedFresh ? keepAliveReport : unlooked }),
      bundle: bundleHealth(freshness, state.bundleRefresh),
      windows: windowsHealth(windowsReport),
      ...(snapshot && { helperAccounts: snapshot }),
    }
    const res = await client.heartbeat({
      daemonVersion: version,
      env: { platform, machineId: credentials.machineId, role: 'watcher', agents, watcherHealth },
    })
    lastHeartbeatAt = now()
    writeState({ lastHeartbeatAt: new Date(lastHeartbeatAt).toISOString(), lastHeartbeatOk: res.ok, lastHeartbeatStatus: res.status })
    if (!res.ok) log(`heartbeat failed (status ${res.status}${res.error ? `, ${res.error}` : ''})`)
    // Discovery joins against the server's copy of this heartbeat. Neither
    // the heartbeat nor the long poll waits for a usage request.
    if (res.ok && snapshot) {
      setImmediate(() => { void updateUsage(snapshot).catch(() => log('Usage discovery deferred')) })
    }
    return res
  }
  const heartbeatDue = () => {
    const elapsed = now() - lastHeartbeatAt
    return elapsed < 0 || elapsed >= heartbeatIntervalMs
  }
  const heartbeatIfDue = async () => {
    if (heartbeatDue()) await heartbeat()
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
    // When this computer started, by the clock `now` reads; null when that clock is a test's.
    bootedAtMs: deps.bootedAtMs ?? (deps.now ? () => null : () => Date.now() - uptime() * 1000),
    // Which release a clone may update to (lib/published-release.mjs); injected by tests, the network read otherwise.
    readPublishedTag: deps.readPublishedTag,
    execSync,
    kill: deps.kill ?? ((pid, signal) => process.kill(pid, signal)),
    hasTmux: deps.hasTmux,
    hasScript: deps.hasScript,
    hasCommand: deps.hasCommand,
    pluginRootOverride: deps.pluginRootOverride ?? null,
    jobDeadlineMs: deps.jobDeadlineMs ?? JOB_DEADLINE_MS,
    staggerMs: deps.staggerMs ?? STAGGER_MS,
    verifyTimeoutMs: deps.verifyTimeoutMs ?? VERIFY_TIMEOUT_MS,
    checkupDeadlineMs: deps.checkupDeadlineMs ?? PASS_DEADLINE_MS,
    // The limit watch: where the Windows console helper is (lib/limit-keys.mjs).
    limitHelperDir: deps.limitHelperDir ?? defaultLimitHelperDir(),
    spawnImpl: deps.spawnImpl,
    // The signed in Claude account, the only login proof a limit press may stand on (lib/claude-account-id.mjs).
    // The account reads of the limit watch: the process's one status reader (a folder at most once a
    // minute, shared with the switcher), peeked so a sweep does not wait for the CLI. One exception: right before a
    // restart that was put off is made, the read begun at that look is awaited (lib/watcher-limit.mjs loginAtThisLook).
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
      const already = deferredFrames.some((f) => String(f?.frame?.rpcId ?? '').trim() === rpcId)
      if (!already) log(`frame ${rpcId} picked up during the keep-alive sweep; acked now, run after it`)
      await ackFrame(ctx, rpcId)
      // With the time it was picked up: an owner's Restart the sweep already met is not run again (runOwnerRestartJob).
      if (!already) deferredFrames.push({ frame, atMs: now() })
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
        bootedAtMs: ctx.bootedAtMs,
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

  // The limit watch (lib/watcher-limit.mjs): after the account check, for the agents cleared by the sweep, ONE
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
        // The login changed and no Enter can free it: its own restart ladder, proved back.
        restart: (row, opts) => relaunchOnNewLogin(ctx, row, { ...opts, keepOnline }),
      })
    } catch (err) {
      // Like the sweep: never a reason to stop answering jobs.
      log(`limit watch failed: ${shortError(err)}`)
    }
  }

  // The account watch (lib/watcher-account.mjs): before limit recovery, for the same agents. One that was
  // running when the Claude login here changed may need the owner's consent to continue.
  const accountPass = deps.accountPass ?? runAccountPass
  const freeAccounts = async () => {
    if (!keepAliveReport.enabled) return
    const ids = keepAliveReport.agents.map((a) => String(a?.id ?? '')).filter((id) => /^\d{1,16}$/.test(id))
    if (ids.length === 0) return
    try {
      await accountPass({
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
        spawnImpl: ctx.spawnImpl,
        keepOnline,
      })
    } catch (err) {
      log(`account watch failed: ${shortError(err)}`)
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
    if (heartbeatDue()) {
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
      await freeAccounts()
      await freeLimits()
      await showWindows()
      while (deferredFrames.length > 0) {
        const deferred = deferredFrames.shift()
        const exitCode = await handleFrame(ctx, deferred.frame, { acked: true, askedAtMs: deferred.atMs })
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
