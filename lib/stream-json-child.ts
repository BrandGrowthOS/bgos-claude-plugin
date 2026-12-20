/**
 * The stream json plumbing that thread lanes (lib/thread-lanes.ts) and By the
 * way (lib/aside-fork.ts) share: a child `claude -p` written to on stdin and
 * read as NDJSON on stdout.
 *
 * The child handle is an interface so both managers are unit tested with
 * fakes; spawnStreamJson is the real one server.ts passes in.
 */

import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { usageEventRecorder } from './subscription-usage-store.mjs'
import { applyBrainEnv, hasProviderBridge, stripProviderBridge } from './claude-code-brain.mjs'

export interface StreamJsonChild {
  /** The process id (it leads its own process group off Windows), when it started. */
  readonly pid?: number
  /** Write to stdin. A no op once the child is gone. */
  write(chunk: string): void
  /** Close stdin. */
  end(): void
  kill(signal: 'SIGTERM' | 'SIGKILL'): void
  observeUsage?(frame: Record<string, unknown>): void
  onStdout(cb: (chunk: string) => void): void
  /** Called once: the exit, or a start that failed (code null). */
  onExit(cb: (code: number | null, signal: string | null) => void): void
}

// Only the two private forks of the main session opt in. A group can add
// its chat id to the ordinary allow list, but never inherits the bridge.
type StreamJsonOptions = { cwd: string; env?: Record<string, string>; ownerFork?: boolean }
export type SpawnStreamJson = (command: string, args: string[], opts: StreamJsonOptions) => StreamJsonChild

/** NDJSON: whole lines only, JSON objects only; anything else is skipped. */
export function lineSplitter(onFrame: (frame: Record<string, unknown>) => void): (chunk: string) => void {
  let buffer = ''
  return (chunk: string) => {
    buffer += chunk
    let at = buffer.indexOf('\n')
    while (at >= 0) {
      const line = buffer.slice(0, at).trim()
      buffer = buffer.slice(at + 1)
      at = buffer.indexOf('\n')
      if (line === '') continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        continue
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) onFrame(parsed as Record<string, unknown>)
    }
  }
}

// Use the profile of the child that emitted the frame, including a per-child environment override.
export function readStreamFrames(child: StreamJsonChild, consume: (frame: Record<string, unknown>) => void) {
  child.onStdout(lineSplitter(frame => {
    if (frame.type === 'rate_limit_event') child.observeUsage?.(frame)
    consume(frame)
  }))
}

/** One user message in the CLI's `--input-format stream-json` shape. */
export function userMessageLine(text: string): string {
  return `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } })}\n`
}

/**
 * The complete child environment allow list. Runtime paths, locale and network
 * settings let Claude and its tools run; the last group is only Claude's own
 * configuration and authentication. All other daemon variables are dropped,
 * including provider credentials, session identity and messaging bridges.
 * Allowed proxy URLs and client-key passphrases can contain credentials;
 * these network credentials are intentionally available to the child.
 */
export const LANE_CHILD_ENV_VARS: readonly string[] = Object.freeze([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL',
  'TMPDIR', 'TMP', 'TEMP',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT',
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'ALL_PROXY',
  'https_proxy', 'http_proxy', 'no_proxy', 'all_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  'CLAUDE_CODE_CERT_STORE', 'CLAUDE_CODE_CLIENT_CERT',
  'CLAUDE_CODE_CLIENT_KEY', 'CLAUDE_CODE_CLIENT_KEY_PASSPHRASE',
  'CLAUDE_CONFIG_DIR',
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
])

export function laneChildEnv(env: Record<string, string | undefined>, ownerFork = false): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of LANE_CHILD_ENV_VARS) {
    const value = env[key]
    if (value !== undefined) out[key] = value
  }
  if (ownerFork && hasProviderBridge(env)) {
    const { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: authToken, ANTHROPIC_MODEL: modelId } = env
    // A host may filter auth variables. Never silently charge the account
    // instead or pass a provider credential through to a fork.
    if (!baseUrl || !/^http:\/\/127\.0\.0\.1:\d+$/.test(baseUrl) || !authToken?.startsWith('hoai-local-') || !modelId) {
      throw new Error('The local provider bridge is unavailable for this conversation.')
    }
    applyBrainEnv(out, { source: 'provider', modelId }, { local: { baseUrl, authToken } })
  } else {
    stripProviderBridge(env, out)
  }
  return out
}

/**
 * The real child: node's spawn with three pipes; stderr is drained and
 * dropped. Off Windows it leads its own process group (detached), and kill
 * signals the whole group, so the tools a lane started (a shell, a test run,
 * a dev server) stop with it. Its stdin stays a pipe, so a daemon that dies
 * outright still closes it, and `claude -p` ends on that.
 */
export function spawnStreamJson(command: string, args: string[], opts: StreamJsonOptions): StreamJsonChild {
  const ownGroup = process.platform !== 'win32'
  const env = { ...laneChildEnv(process.env, opts.ownerFork), ...(opts.env ?? {}) }
  const child = spawn(command, args, {
    cwd: opts.cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    detached: ownGroup,
  })
  let gone = false
  const exitCallbacks: Array<(code: number | null, signal: string | null) => void> = []
  const finish = (code: number | null, signal: string | null): void => {
    if (gone) return
    gone = true
    for (const cb of exitCallbacks) cb(code, signal)
  }
  child.on('error', () => finish(null, null))
  child.on('exit', (code, signal) => finish(code, signal))
  // A pipe error of a lane (EPIPE when it died with input unread) belongs to
  // the lane alone. Unhandled, it would reach the daemon's fault handlers,
  // which read a broken pipe as the daemon's own reader gone and stop it
  // (THREADCRASH). The lane's exit reports what happened to it.
  child.stdin?.on('error', () => {})
  child.stdout?.on('error', () => {})
  child.stderr?.on('error', () => {})
  child.stdout?.setEncoding('utf8')
  child.stderr?.resume()
  return {
    pid: child.pid,
    observeUsage: usageEventRecorder(homedir(), env.CLAUDE_CONFIG_DIR, line => console.error(line)),
    write(chunk) {
      if (gone || !child.stdin || child.stdin.destroyed) return
      try {
        child.stdin.write(chunk, () => {})
      } catch {}
    },
    end() {
      if (gone || !child.stdin || child.stdin.destroyed) return
      try {
        child.stdin.end()
      } catch {}
    },
    kill(signal) {
      if (gone) return
      if (ownGroup && typeof child.pid === 'number') {
        try {
          process.kill(-child.pid, signal)
          return
        } catch {}
      }
      try {
        child.kill(signal)
      } catch {}
    },
    onStdout(cb) {
      child.stdout?.on('data', (d: string) => cb(d))
    },
    onExit(cb) {
      exitCallbacks.push(cb)
    },
  }
}
