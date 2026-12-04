/**
 * The stream json plumbing that thread lanes (lib/thread-lanes.ts) and By the
 * way (lib/aside-fork.ts) share: a child `claude -p` written to on stdin and
 * read as NDJSON on stdout.
 *
 * The child handle is an interface so both managers are unit tested with
 * fakes; spawnStreamJson is the real one server.ts passes in.
 */

import { spawn } from 'node:child_process'

export interface StreamJsonChild {
  /** The process id (it leads its own process group off Windows), when it started. */
  readonly pid?: number
  /** Write to stdin. A no op once the child is gone. */
  write(chunk: string): void
  /** Close stdin. */
  end(): void
  kill(signal: 'SIGTERM' | 'SIGKILL'): void
  onStdout(cb: (chunk: string) => void): void
  /** Called once: the exit, or a start that failed (code null). */
  onExit(cb: (code: number | null, signal: string | null) => void): void
}

/** `env`: names added to the child's allow listed environment (laneChildEnv), never the daemon's whole one. */
export type SpawnStreamJson = (command: string, args: string[], opts: { cwd: string; env?: Record<string, string> }) => StreamJsonChild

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

/**
 * Set by the launcher beside the owner's subscription setup token (twin of
 * lib/subscription-token.mjs SUBSCRIPTION_TOKEN_MARK and lib/lane-core.mjs
 * LANE_SUBSCRIPTION_TOKEN_MARK; a test holds the three equal).
 */
export const STREAM_LANE_SUBSCRIPTION_TOKEN_MARK = 'HOAI_SUBSCRIPTION_SETUP_TOKEN'

export function laneChildEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {}
  // A group, thread or aside lane never carries the owner's subscription setup
  // token: a group member at Full could ask its lane for the environment, and
  // its answer is posted by the daemon, not through a tool. The lane keeps the
  // config folder and signs in there.
  const ownerSubscription = env[STREAM_LANE_SUBSCRIPTION_TOKEN_MARK] === '1'
  for (const key of LANE_CHILD_ENV_VARS) {
    if (ownerSubscription && key === 'CLAUDE_CODE_OAUTH_TOKEN') continue
    const value = env[key]
    if (value !== undefined) out[key] = value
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
export function spawnStreamJson(command: string, args: string[], opts: { cwd: string; env?: Record<string, string> }): StreamJsonChild {
  const ownGroup = process.platform !== 'win32'
  const child = spawn(command, args, {
    cwd: opts.cwd,
    env: { ...laneChildEnv(process.env), ...(opts.env ?? {}) },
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
