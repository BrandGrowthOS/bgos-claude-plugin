/**
 * The always on service, for real, around test/fixtures/account-switch-claude.mjs: the real
 * bin/hoai-core.mjs main() under the real expect, started again whenever it ends, as launchd and
 * run.sh do, until launch-status says the agent is held. A scratch HOME and folder; the only
 * `claude` on its PATH is the stand-in. `hoai` gets its own shorter waits and nothing else changes.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { expectBin } from './gate-expect'
import { scratchDir } from './scratch-dirs'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
export const AGENT = '900'
export const OLD_SESSION = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

export interface Launch {
  pid: number
  how: 'resume' | 'create'
  sessionId: string
  login: string
  refused: boolean
}

export interface RigOptions {
  mode?: string
  words?: string
  refuseAll?: boolean
  /** `hoai --keep-alive` with no terminal, started once, instead of the service. */
  keepAlive?: boolean
  /** The account the computer is signed in to; the old session belongs to account one. */
  signedIn?: string
  /** More of the old conversation, as transcript lines. */
  history?: string[]
}

export function accountRig({ mode = 'live', words = '', refuseAll = false, keepAlive = false, signedIn = 'two', history = [] }: RigOptions = {}) {
  // The physical path: a session's transcript folder is named after it (macOS links its temp folder).
  const root = realpathSync(scratchDir('hoai-acct-'))
  const home = join(root, 'home')
  const cwd = join(root, 'agent')
  const rig = join(root, 'rig')
  const bin = join(root, 'bin')
  const state = join(home, '.bgos-agent', AGENT)
  const transcripts = join(home, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
  for (const dir of [state, cwd, join(rig, 'owners'), bin, transcripts]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(cwd, '.bgos-agent-id'), `${AGENT}\n`)
  // The agent's own conversation, made while the computer was on account one.
  writeFileSync(join(state, 'session-id'), OLD_SESSION)
  const owner = { type: 'session-owner', accountUuid: 'uuid-one', organizationUuid: 'org-one', sessionId: OLD_SESSION }
  writeFileSync(join(transcripts, `${OLD_SESSION}.jsonl`), [JSON.stringify(owner), '{"type":"summary","summary":"made on account one"}', ...history, ''].join('\n'))
  writeFileSync(join(rig, 'owners', OLD_SESSION), 'one')
  writeFileSync(join(rig, 'mode'), mode)
  writeFileSync(join(rig, 'words'), words)
  if (refuseAll) writeFileSync(join(rig, 'refuse-all'), '')
  const setLogin = (account: string) => {
    writeFileSync(join(rig, 'login'), account)
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: `uuid-${account}`, organizationUuid: `org-${account}` } }))
  }
  // The switch: the owner signed this computer in to account two.
  setLogin(signedIn)

  const claude = join(bin, 'claude')
  writeFileSync(claude, `#!/bin/sh\nexec "${process.execPath}" "${join(REPO, 'test', 'fixtures', 'account-switch-claude.mjs')}" "$@"\n`)
  chmodSync(claude, 0o755)
  const runner = join(root, 'hoai.mjs')
  writeFileSync(
    runner,
    `import { main } from ${JSON.stringify(pathToFileURL(join(REPO, 'bin', 'hoai-core.mjs')).href)}\n` +
      `process.exitCode = await main(${keepAlive ? "['--keep-alive']" : '[]'}, { scriptDir: ${JSON.stringify(join(REPO, 'bin'))}, home: ${JSON.stringify(home)}, listProcesses: () => [], prepareHooks: () => {}, pollMs: 200, healthyMs: 8000, gateWaitSeconds: 1 })\n`,
  )

  const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '')
  const rows = <T>(name: string): T[] => read(join(rig, name)).split('\n').filter(Boolean).map((line) => JSON.parse(line) as T)
  const status = () => read(join(state, 'launch-status')).trim()
  let child: ChildProcess | null = null
  let stopped = false
  let out = ''
  let starts = 0
  const start = () => {
    starts += 1
    child = spawn(process.execPath, [runner], {
      cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        HOME: home,
        PATH: `${bin}:${dirname(expectBin!)}:${dirname(process.execPath)}:/usr/bin:/bin`,
        TERM: 'xterm-256color',
        ...(keepAlive ? {} : { HOAI_SUPERVISED: '1', HOAI_SUPERVISED_ASSISTANT_ID: AGENT }),
        HOAI_ACCT_RIG: rig,
      },
    })
    child.stdout!.on('data', (chunk) => (out += String(chunk)))
    child.stderr!.on('data', (chunk) => (out += String(chunk)))
    child.on('exit', () => {
      // run.sh: held means wait for a person, anything else is launched again.
      if (!stopped && !keepAlive && !/ outcome=gate-held:/.test(status())) setTimeout(() => !stopped && start(), 200)
    })
  }
  const stop = async () => {
    stopped = true
    const running = child
    if (!running || running.exitCode !== null || running.signalCode !== null) return
    const gone = new Promise((resolve) => running.on('exit', resolve))
    process.kill(-running.pid!, 'SIGTERM')
    const kill = setTimeout(() => {
      try {
        process.kill(-running.pid!, 'SIGKILL')
      } catch {
        // Already gone.
      }
    }, 5_000)
    await gone
    clearTimeout(kill)
  }
  let sent = 0
  return {
    home,
    cwd,
    rig,
    state,
    transcripts,
    setLogin,
    start,
    stop,
    status,
    output: () => out,
    starts: () => starts,
    launches: () => rows<Launch>('launches.jsonl'),
    answers: () => rows<{ id: number; sessionId: string }>('answers.jsonl'),
    keys: () => read(join(rig, 'keys')),
    pin: () => read(join(state, 'session-id')).trim(),
    notice: () => {
      const text = read(join(state, 'account-notice.json'))
      return text ? JSON.parse(text) : null
    },
    /** The owner writes to the agent. */
    message: () => {
      sent += 1
      writeFileSync(join(rig, 'messages.jsonl'), `${read(join(rig, 'messages.jsonl'))}${JSON.stringify({ id: sent })}\n`)
      return sent
    },
    /** What the watcher, the app's Restart and the daemon all do to an agent that does not answer. */
    askRestart: () => writeFileSync(join(state, 'restart-requested.json'), '{}'),
    childRunning: () => child !== null && child.exitCode === null && child.signalCode === null,
  }
}

export async function until(check: () => boolean, what: string, ms: number, detail: () => string = () => ''): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}\n${detail()}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}
