// Only usage control requests. No user message, session, project settings or MCP servers.
import { fork, spawn } from 'node:child_process'
import { mkdirSync, rmdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { endStartedTree, statusInput } from './claude-account-id.mjs'
import { isLocalProfile } from './helper-account-launch.mjs'
import { profileDirectory } from './helper-accounts.mjs'
import { claudeCliCandidates } from './plugin-cli.mjs'
import { accountSample } from './subscription-usage-store.mjs'
import { atUsageDeadline, controlSample, newestSample, usageDeadlines } from './subscription-usage.mjs'
import { watcherHome, writeWatcherState } from './watcher-bundle.mjs'

const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  '--setting-sources', '', '--strict-mcp-config', '--no-session-persistence']
const interval = 5 * 60_000
const minute = 60_000

function exchange(candidate, { env, cwd, spawnImpl, deadline, killTree, signal, skipBehaviors }) {
  return new Promise(resolve => {
    const request = { type: 'control_request', request_id: 'usage',
      request: { subtype: 'get_usage', ...(skipBehaviors && { skip_behaviors: true }) } }
    const child = spawnImpl(candidate.file, candidate.args, {
      env, cwd, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'],
    })
    let done = false
    let exited = false
    let rejectedOption = false
    let size = 0
    let buffer = ''
    const finish = result => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(result)
    }
    let stopping = false
    const abort = () => {
      if (stopping) return
      stopping = true
      clearTimeout(timer)
      if (rejectedOption && !signal?.aborted) {
        // A missing close must never extend the original request budget.
        timer = setTimeout(() => finish('timeout'), Math.max(0, deadline - Date.now()))
      } else finish(null)
      const kill = () => {
        if (!exited) {
          try { child.kill('SIGKILL') } catch { /* Already gone. */ }
        }
      }
      // A Windows command shim can leave its child alive. Only end our own tree.
      if (candidate.notFoundExitCodes.length && child.pid && !exited) {
        void killTree(child.pid, { env, alive: () => !exited }).finally(kill)
      } else kill()
    }
    let timer = setTimeout(() => {
      finish('timeout')
      abort()
    }, Math.max(0, deadline - Date.now()))
    signal?.addEventListener('abort', abort, { once: true })
    child.on('exit', () => { exited = true })
    child.on('error', error => finish(['ENOENT', 'EINVAL'].includes(error.code) ? 'missing' : null))
    child.on('close', code => {
      exited = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      finish(rejectedOption ? 'retry' : candidate.notFoundExitCodes.includes(code) ? 'missing' : null)
    })
    child.stdin.on('error', abort)
    child.stdout.on('error', abort)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      if (done || rejectedOption) return
      size += Buffer.byteLength(chunk)
      if (size > 256 * 1024) return abort()
      buffer += chunk
      let end
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        if (!line.trim()) continue
        let frame
        try { frame = JSON.parse(line) } catch { return abort() }
        if (frame?.type !== 'control_response' || frame.response?.request_id !== request.request_id) continue
        // Only an explicit rejection of the option warrants another command.
        // Wait for this one to close before reusing its slot and timeout budget.
        rejectedOption = skipBehaviors && frame.response.subtype === 'error' &&
          /\bskip_behaviors\b/i.test(String(frame.response.error))
        if (rejectedOption) clearTimeout(timer)
        else finish(frame.response)
        timer = setTimeout(abort, Math.max(0, Math.min(5_000, deadline - Date.now())))
        timer.unref?.()
        child.stdin.end()
        return
      }
    })
    child.stdin.write(JSON.stringify(request) + '\n')
  })
}

function usageResult(reply, at) {
  if (reply === 'timeout') return { timedOut: true }
  if (reply?.subtype === 'error') {
    if (/\bno (?:rate )?limits (?:are )?available\b/i.test(String(reply.error))) return { noLimits: true }
    const error = String(reply.error)
    const unsupported = /\b(?:request[ _-]?(?:sub)?type|get_usage)\b/i.test(error) &&
      /\b(?:unknown|unsupported|unrecognized|not (?:supported|implemented|recognized))\b/i.test(error)
    return unsupported ? { unsupported: true } : { refused: true }
  }
  if (reply?.subtype === 'success') {
    if (reply.response?.rate_limits_available === false) return { noLimits: true }
    return { sample: controlSample(reply.response?.rate_limits, at) }
  }
  return {}
}

async function readUsage({ env, cwd, platform = process.platform, spawnImpl = spawn, timeoutMs = 180_000,
  killTree = endStartedTree, signal = undefined, now = Date.now, skipBehaviors = true }) {
  const deadline = Date.now() + timeoutMs
  const compatibility = {}
  try {
    for (const candidate of claudeCliCandidates(args, platform, env)) {
      if (signal?.aborted) break
      const options = { env, cwd, spawnImpl, deadline, killTree, signal }
      let at = new Date(now()).toISOString()
      let reply = await exchange(candidate, { ...options, skipBehaviors })
      if (reply === 'retry' && !signal?.aborted) {
        compatibility.legacy = true
        skipBehaviors = false
        if (Date.now() >= deadline) return { ...compatibility, timedOut: true }
        at = new Date(now()).toISOString()
        reply = await exchange(candidate, { ...options, skipBehaviors })
      }
      if (reply === 'missing') continue
      return { ...compatibility, ...usageResult(reply, at) }
    }
  } catch { /* Fall back to the local observations. Never log CLI output. */ }
  return compatibility
}

// A watcher cannot run an exit handler after a hard kill. Let a short-lived
// Node child own the CLI handle and stop it when the watcher's IPC pipe closes.
const entry = fileURLToPath(import.meta.url)
if (process.argv[1] === entry && process.argv[2] === '--usage-probe' && process.send) {
  const controller = new AbortController()
  process.once('disconnect', () => controller.abort())
  process.once('message', async ({ timeoutMs, skipBehaviors }) => {
    const result = await readUsage({ env: process.env, cwd: process.cwd(), timeoutMs, skipBehaviors, signal: controller.signal })
    if (process.connected) process.send(result, () => {})
    // The CLI can still be closing. Keep listening for disconnect until it exits.
    process.channel?.unref()
  })
}

function supervisedUsage({ env, cwd, timeoutMs, holdSlot, skipBehaviors }) {
  return new Promise(resolve => {
    const worker = fork(entry, ['--usage-probe'], {
      cwd, env, execArgv: [], windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    worker.once('message', resolve)
    worker.once('error', () => resolve({ notStarted: true }))
    worker.once('exit', () => resolve({}))
    worker.send({ timeoutMs, skipBehaviors }, error => { if (error && worker.connected) worker.disconnect() })
    if (holdSlot) {
      // A process that never started reports an error, but no close.
      holdSlot(new Promise(done => worker.once('close', done).once('error', done)))
      // A bundle refresh must be able to exit while probes are outstanding.
      worker.unref()
      worker.channel?.unref()
    }
  })
}

export async function requestClaudeUsage(options) {
  const result = await (options.spawnImpl ? readUsage(options)
    : supervisedUsage(options).catch(() => ({ notStarted: true })))
  if (!result.timedOut && !result.notStarted) return result
  options.log?.(result.timedOut ? 'Claude Code get_usage timed out.' : 'The Claude Code usage check could not start.')
  return result.legacy ? { legacy: true } : {}
}

// A second watcher can have an older state.json in memory. Serialize just
// the read and replacement of this login's deadline, never the CLI call.
function claimStart(home, fs, key, at) {
  const path = join(watcherHome(home), `usage-${key}.json`)
  const lock = path + '.lock'
  try {
    mkdirSync(lock, { mode: 0o700 })
  } catch (error) {
    // A crash during the claim must not silence the login forever.
    if (error.code !== 'EEXIST' || Math.abs(Date.now() - statSync(lock).mtimeMs) < interval) return null
    rmdirSync(lock)
    mkdirSync(lock, { mode: 0o700 })
  }
  try {
    let prior
    try { prior = JSON.parse(fs.readFile(path) ?? 'null') } catch { /* Replace a damaged deadline. */ }
    if (Number.isSafeInteger(prior?.until) && prior.until > at && prior.until <= at + 3 * interval) {
      return { waitUntil: prior.until }
    }
    const until = at + interval
    writeWatcherState(fs, path, { until })
    return { path, until, noLimits: prior?.noLimits }
  } finally {
    rmdirSync(lock)
  }
}

/** Pace by saved login independently of plan changes. Start one probe first
 * in case the version is unsupported, then up to four at a time for 32 logins. */
export function createUsageReader({ home, fs, env, platform, now, log, previous, save, cliVersion, checkAccount, requestUsage = requestClaudeUsage }) {
  let unsupported = previous?.unsupported
  const supported = new Set(Array.isArray(previous?.supported) ? previous.supported : [])
  let legacyVersion = previous?.legacyVersion
  const { nextAt, defer, clamp, persist } = usageDeadlines({
    previous: previous?.due, pattern: /^[a-f0-9]{64}$/, maxRetry: 3 * interval, now,
    save: due => save({ due, unsupported, supported: [...supported], legacyVersion }),
  })
  const queue = []
  let active = 0
  let triedVersion
  function pump() {
    const version = cliVersion()
    while (queue.length && active < (triedVersion === version ? 4 : 1)) {
      const { probe, finish } = queue.shift()
      active++
      let closing
      probe(version, closed => { closing = closed }).catch(() => null).then(async sample => {
        finish(sample)
        // Deliver a reply immediately, but count its process until it closes.
        if (closing) await closing
        active--
        pump()
      })
    }
  }
  const read = async ({ account, key, since, digest, current, confirm }) => {
    const local = () => accountSample(home, account, now(), since)
    const fresh = sample => sample?.windows.length && now() - Date.parse(sample.readAt) <= 2 * minute
    const configDir = profileDirectory(home, account.id)
    const input = statusInput({ env, home, platform, configDir })
    const waitBy = now() + minute
    const probe = async (version, holdSlot) => {
      if (!current() || !isLocalProfile(configDir)) return null
      let claim
      let reply = {}
      if (version && unsupported !== version && !fresh(local())) {
        const at = now()
        const until = nextAt(key)
        let next
        try {
          next = until > at ? { waitUntil: until } : claimStart(home, fs, key, at)
        } catch { /* No reservation, so only a local measurement can be used. */ }
        if (next?.waitUntil <= waitBy) return next
        if (next?.path) claim = next
      }
      if (claim) {
        defer(key, { until: claim.until })
        try {
          reply = await requestUsage({ ...input, platform, now, log, holdSlot, skipBehaviors: legacyVersion !== version })
        } catch {
          // Even a fallback reading needs a new account check after a failed probe.
        } finally {
          triedVersion = version
        }
        if (reply.legacy) {
          legacyVersion = version
          persist()
        }
        if ((reply.sample !== undefined || reply.noLimits) && !supported.has(version)) {
          supported.add(version)
          if (unsupported === version) unsupported = undefined
          persist()
        }
      }
      // Freeze the selection before checking who owns it, including a fresh tap
      // or a fallback used while another watcher holds the login's deadline.
      const at = Date.parse(reply.sample?.readAt)
      const valid = at >= since && at <= now() + minute && now() - at < 2 * interval
      const reading = newestSample([local(), valid ? reply.sample : null])
      if (!claim && !reading) return null
      if (!current() || !isLocalProfile(configDir)) return null
      let session = await checkAccount(input)
      if (!session.read && current() && isLocalProfile(configDir)) session = await checkAccount(input)
      if (!confirm(session)) return null
      let shared
      if (reply.unsupported && !supported.has(version) && unsupported !== version) {
        unsupported = version
        persist()
        log('Claude Code does not support get_usage. Waiting for a different version.')
      } else if (reply.refused || reply.unsupported || (reply.noLimits && claim.noLimits === digest)) {
        shared = { until: now() + 3 * interval }
        defer(key, shared.until)
      } else if (reply.noLimits) {
        shared = { until: claim.until, noLimits: digest }
      }
      if (shared) {
        try {
          writeWatcherState(fs, claim.path, shared)
        } catch { /* The start is already reserved. Keep the reading. */ }
      }
      // A slow sign-in check may have taken the reading past expiry.
      return reading && now() - Date.parse(reading.readAt) < 2 * interval ? reading : null
    }
    const enqueue = () => new Promise(finish => {
      queue.push({ probe, finish })
      pump()
    })
    let sample = await enqueue()
    // Wait outside the queue and the lock. Recheck the link and claim at the
    // actual deadline so even two watchers keep five minutes between starts.
    if (sample?.waitUntil) {
      const ready = await new Promise(done => atUsageDeadline(sample.waitUntil, now, done))
      if (!ready) return null
      sample = await enqueue()
    }
    return current() && !sample?.waitUntil ? sample : null
  }
  return Object.assign(read, { clamp })
}
