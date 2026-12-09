/**
 * Root sandbox: a throwaway Linux server running as root (board 7336de6).
 *
 * Claude Code refuses --dangerously-skip-permissions when it runs as root, so
 * a HOAI agent on a root Linux server never started. IS_SANDBOX=1 in the
 * agent's environment lets it run. A demo server is throwaway, and the agent
 * needs root there to install what the demo needs, so the owner may say Yes.
 * hoai never decides that on its own:
 *
 *   - Only Linux as root (uid 0) is ever asked. macOS, Windows and non root
 *     Linux never ask and never set it.
 *   - With no stored answer and a person at a terminal, it asks ONCE, in the
 *     owner's words (ROOT_SANDBOX_QUESTION). Yes is remembered for root on
 *     this machine and every HOAI agent root starts here gets IS_SANDBOX=1.
 *     No is remembered too, changes nothing, and is not asked again.
 *   - IS_SANDBOX=1 already set with nothing stored is the owner's own answer:
 *     not asked, left as it is (ROOT_SANDBOX_ALREADY_SET). That is for hoai's
 *     own launches, where the value reaches claude; the installer asks for the
 *     service, which never sees its shell, so it passes an empty env.
 *   - Ctrl-C at the question stops (ROOT_SANDBOX_STOPPED): nothing stored.
 *   - EOF (Ctrl-D) at the question is no answer: nothing stored, it goes on
 *     without IS_SANDBOX=1, and one line says so (ROOT_SANDBOX_NO_ANSWER_LINE).
 *   - --sandbox on the start or install command answers Yes with no question,
 *     for scripted installs.
 *   - With no terminal, no stored answer and no flag, it is never set, and one
 *     line says how (ROOT_SANDBOX_NO_TTY_LINE).
 *   - `hoai sandbox off` undoes it (stores No); `hoai sandbox on` is Yes.
 *
 * The answer lives with hoai's other machine settings, in
 * ~/.bgos-agent/root-sandbox.json in root's home. The bash installer (bin/bgos-agent) asks
 * through bin/hoai-agent-service.mjs, which calls this same module, so the two
 * can never disagree about the question or the answer.
 *
 * Plain JavaScript on node builtins: it runs in hoai (node), in the installer's
 * helper (bun or node) and in the doctor.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

/** The variable that lets Claude Code run as root. */
export const ROOT_SANDBOX_ENV = 'IS_SANDBOX'

/**
 * The ONLY sandbox line hoai-agent install writes in a service unit (never an
 * IS_SANDBOX line): systemd merges the unit and the owner's own drop-ins into
 * one environment, so an IS_SANDBOX there can only be the owner's. run.sh
 * turns the marker into IS_SANDBOX=1 and hands the marker on with it, unless
 * the owner's own IS_SANDBOX=1 is there (then the value goes on with no
 * marker). It says "hoai put this value here", so a stored No drops only
 * hoai's own value, never one the owner set by hand. hoai reads it; claude
 * never gets it (childEnvWithoutSupervision drops it).
 */
export const ROOT_SANDBOX_MARKER_ENV = 'HOAI_ROOT_SANDBOX'

/** File name under ~/.bgos-agent/. */
export const ROOT_SANDBOX_FILE = 'root-sandbox.json'

/** The flag that answers Yes with no question. */
export const ROOT_SANDBOX_FLAG = '--sandbox'

/** The command that undoes it. */
export const ROOT_SANDBOX_UNDO = 'hoai sandbox off'

/** The one question, in the owner's words. */
export const ROOT_SANDBOX_QUESTION =
  'This computer runs as root. Is it a throwaway server just for agents? Yes lets the agents run here without asking for permission.'

/** The one line a run with no terminal, no stored answer and no flag prints. */
export const ROOT_SANDBOX_NO_TTY_LINE =
  '[hoai] This computer runs as root, and Claude Code will not start an agent as root unless you say this is a throwaway server: run the same command again with --sandbox (or run it in a terminal to be asked).'

/**
 * IS_SANDBOX=1 already set (by the owner, by hand) and nothing stored: they
 * already decided, so nothing is asked and their value is left as it is.
 */
export const ROOT_SANDBOX_ALREADY_SET =
  '[hoai] IS_SANDBOX=1 is already set here, so hoai leaves it as it is and does not ask. To have hoai remember it for root on this machine (and give it to every HOAI agent): hoai sandbox on'

/**
 * Where the answer is kept, in words: the file is in the HOME of the account
 * that answered, which for root is root's home. (A sudo that keeps the
 * caller's HOME stores it there instead, and a later root login is asked
 * again; naming the file makes that visible.)
 * @param {string} home
 */
function rememberedWhere(home) {
  return `remembered for root on this machine (${rootSandboxPath(home)})`
}

/** After a Yes (asked, --sandbox or hoai sandbox on). @param {string} home */
export function rootSandboxSavedYes(home) {
  return `[hoai] Saved: this is a throwaway server for agents, ${rememberedWhere(home)}. Every HOAI agent started here gets IS_SANDBOX=1 and runs without asking for permission. To undo it: ${ROOT_SANDBOX_UNDO}`
}

/** After a No at the question. @param {string} home */
export function rootSandboxSavedNo(home) {
  return `[hoai] Saved: No, ${rememberedWhere(home)}. Nothing was changed and hoai will not ask again. To say Yes later: hoai sandbox on`
}

/** hoai sandbox (status) or hoai sandbox off where it does not apply: there is nothing to turn off. */
export const ROOT_SANDBOX_DOES_NOT_APPLY =
  '[hoai] Sandbox mode does not apply here: it is only for a Linux computer running as root.'

/**
 * `hoai sandbox off` turns off only what hoai gives; an IS_SANDBOX=1 the owner
 * set by hand is theirs and stays (hoai never removes it), so the line says so
 * and where to remove it.
 */
export const ROOT_SANDBOX_OFF_BY_HAND =
  '[hoai] An IS_SANDBOX=1 you set by hand yourself stays: hoai never removes it. To turn that off too, remove it there (your shell or its startup file, or your own systemd override in ~/.config/systemd/user/<agent unit>.service.d/), then restart the agent.'

/** --sandbox (or hoai sandbox on) where it does not apply. */
export const ROOT_SANDBOX_NOT_HERE =
  '[hoai] Sandbox mode is only for a Linux computer running as root; nothing was changed here.'

/** <home>/.bgos-agent/root-sandbox.json @param {string} home */
export function rootSandboxPath(home) {
  return join(String(home ?? ''), '.bgos-agent', ROOT_SANDBOX_FILE)
}

/** This process's uid, or null where there is none (Windows). */
export function currentUid() {
  return typeof process.getuid === 'function' ? process.getuid() : null
}

/**
 * True only on Linux as root: the one place the question exists.
 * @param {{ platform?: string, uid?: number | null }} who
 */
export function rootSandboxApplies({ platform, uid } = {}) {
  return platform === 'linux' && uid === 0
}

/**
 * The stored answer: 'yes', 'no', or null when there is none (no file, or a
 * file that is not ours). Never throws.
 * @param {string} home
 * @returns {'yes' | 'no' | null}
 */
export function readRootSandbox(home) {
  try {
    const doc = JSON.parse(readFileSync(rootSandboxPath(home), 'utf8'))
    const answer = doc && typeof doc === 'object' && !Array.isArray(doc) ? doc.answer : null
    return answer === 'yes' || answer === 'no' ? answer : null
  } catch {
    return null
  }
}

/**
 * Store an answer, written beside and moved into place. True when stored.
 * @param {string} home
 * @param {'yes' | 'no'} answer
 * @param {() => Date} [now]
 */
export function writeRootSandbox(home, answer, now = () => new Date()) {
  const path = rootSandboxPath(home)
  try {
    mkdirSync(join(String(home ?? ''), '.bgos-agent'), { recursive: true })
    const tmp = `${path}.${process.pid}.tmp`
    writeFileSync(tmp, `${JSON.stringify({ answer, at: now().toISOString() })}\n`)
    renameSync(tmp, path)
    return true
  } catch {
    return false
  }
}

/**
 * Sandbox mode is on: Linux, root, and a stored Yes.
 * @param {{ platform?: string, uid?: number | null, home: string }} who
 */
export function rootSandboxOn({ platform, uid, home }) {
  return rootSandboxApplies({ platform, uid }) && readRootSandbox(home) === 'yes'
}

/**
 * What askYesNo resolves when the person pressed Ctrl-C at the question: they
 * want to stop, so the caller stops (hoai exits 130, the installer dies) and
 * nothing is stored.
 */
export const ROOT_SANDBOX_STOPPED = 'stopped'

/** The exit code hoai stops with after Ctrl-C at the question (128 + SIGINT, as a shell reports it). */
export const ROOT_SANDBOX_STOPPED_EXIT = 130

/** The line hoai prints when it stops at the question. */
export const ROOT_SANDBOX_STOPPED_LINE =
  '[hoai] Stopped at the sandbox question; nothing was saved and no agent was started.'

/**
 * The one line after EOF (Ctrl-D, the input ended) at the question: nothing
 * was decided, so the caller goes on without IS_SANDBOX=1, and says so.
 */
export const ROOT_SANDBOX_NO_ANSWER_LINE =
  '[hoai] No answer to the sandbox question, so nothing was saved: agents start without IS_SANDBOX=1, and the next run in a terminal asks again (or run the same command with --sandbox).'

/**
 * Ask a yes or no question on a terminal. Resolves true for yes, false for no,
 * 'stopped' for Ctrl-C (ROOT_SANDBOX_STOPPED), null when the input ends first
 * (nothing is stored then). Anything else asks again.
 *
 * On a terminal readline reads raw keys, so Ctrl-C reaches it as a key, not as
 * a signal; with no SIGINT listener readline just closes, which looked like "no
 * answer" and the launch or the install went on. The listener makes it a stop.
 * @param {string} question
 * @param {{ input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream }} [io]
 * @returns {Promise<boolean | null | 'stopped'>}
 */
export function askYesNo(question, { input = process.stdin, output = process.stdout } = {}) {
  return new Promise((resolve) => {
    const rl = createInterface({ input, output })
    let done = false
    const finish = (value) => {
      if (done) return
      done = true
      rl.close()
      resolve(value)
    }
    rl.on('SIGINT', () => {
      output.write('\n')
      finish(ROOT_SANDBOX_STOPPED)
    })
    rl.on('close', () => {
      // EOF: end the prompt's line, so the line saying so starts on its own.
      if (!done) output.write('\n')
      finish(null)
    })
    const prompt = () =>
      rl.question(`${question} (yes/no) `, (answer) => {
        const said = String(answer ?? '').trim().toLowerCase()
        if (said === 'y' || said === 'yes') return finish(true)
        if (said === 'n' || said === 'no') return finish(false)
        output.write('Please answer yes or no.\n')
        prompt()
      })
    prompt()
  })
}

/**
 * Decide, asking at most once, whether the agents started now get
 * IS_SANDBOX=1. True only on Linux as root with a stored or given Yes.
 * An IS_SANDBOX=1 already in `env` with nothing stored is the owner's own
 * decision: no question, no no-TTY line, one line naming `hoai sandbox on`,
 * and false (hoai sets nothing; the value stays as it is).
 * 'stopped' (ROOT_SANDBOX_STOPPED) when the person pressed Ctrl-C at the
 * question: nothing is stored, and the caller stops. Callers test `=== true`.
 * @param {{
 *   platform?: string,
 *   uid?: number | null,
 *   home: string,
 *   env?: Record<string, string | undefined>,
 *   flag?: boolean,
 *   interactive?: boolean,
 *   ask?: (question: string) => Promise<boolean | null | 'stopped'>,
 *   print?: (line: string) => unknown,
 *   now?: () => Date,
 * }} opts
 * @returns {Promise<boolean | 'stopped'>}
 */
export async function resolveRootSandbox({ platform, uid, home, env = {}, flag = false, interactive = false, ask = (q) => askYesNo(q), print = (line) => console.log(line), now = () => new Date() }) {
  if (!rootSandboxApplies({ platform, uid })) {
    if (flag) print(ROOT_SANDBOX_NOT_HERE)
    return false
  }
  const stored = readRootSandbox(home)
  if (flag) {
    if (stored !== 'yes') saveAndSay(home, 'yes', now, print)
    return true
  }
  if (stored === 'yes') return true
  if (stored === 'no') return false
  if (String(env?.[ROOT_SANDBOX_ENV] ?? '') === '1') {
    print(ROOT_SANDBOX_ALREADY_SET)
    return false
  }
  if (!interactive) {
    print(ROOT_SANDBOX_NO_TTY_LINE)
    return false
  }
  const answer = await ask(ROOT_SANDBOX_QUESTION)
  if (answer === ROOT_SANDBOX_STOPPED) return ROOT_SANDBOX_STOPPED
  if (answer === true) {
    saveAndSay(home, 'yes', now, print)
    return true
  }
  if (answer === false) saveAndSay(home, 'no', now, print)
  // EOF (Ctrl-D, the input ended) is no answer: never silent.
  else print(ROOT_SANDBOX_NO_ANSWER_LINE)
  return false
}

function saveAndSay(home, answer, now, print) {
  if (!writeRootSandbox(home, answer, now)) {
    print(`[hoai] Could not save this answer at ${rootSandboxPath(home)}, so it applies to this launch only and you will be asked again.`)
    return
  }
  print(answer === 'yes' ? rootSandboxSavedYes(home) : rootSandboxSavedNo(home))
}

/**
 * Put the decision into the environment claude is started with. On: IS_SANDBOX=1.
 * Off (a stored No, asked or `hoai sandbox off`) on the machine where it
 * applies, in a service launch whose IS_SANDBOX=1 run.sh made from hoai's own
 * marker (HOAI_ROOT_SANDBOX=1, handed on with it): that value is dropped, so
 * the No reaches always-on agents at their next restart. An IS_SANDBOX with no
 * marker is the owner's own (typed in a terminal, or set by hand in the
 * service, which run.sh hands on with no marker even when the unit has one)
 * and is never removed.
 * @param {Record<string, string | undefined>} env mutated
 * @param {{ on: boolean, applies: boolean, supervised: boolean, stored: 'yes' | 'no' | null }} state
 * @returns {'set' | 'dropped' | null}
 */
export function applyRootSandboxEnv(env, { on, applies, supervised, stored }) {
  if (on === true) {
    env[ROOT_SANDBOX_ENV] = '1'
    return 'set'
  }
  const hoaiPutItThere = String(env[ROOT_SANDBOX_MARKER_ENV] ?? '') === '1'
  if (applies && supervised && stored === 'no' && hoaiPutItThere && env[ROOT_SANDBOX_ENV] !== undefined) {
    delete env[ROOT_SANDBOX_ENV]
    return 'dropped'
  }
  return null
}

/**
 * `hoai sandbox [on|off]`: the owner's way to say Yes later, or to undo it.
 * @param {string[]} rest
 * @param {{ platform?: string, uid?: number | null, home: string, print?: (line: string) => unknown, now?: () => Date }} opts
 * @returns {number} exit code
 */
export function runSandboxCommand(rest, { platform, uid, home, print = (line) => console.log(line), now = () => new Date() }) {
  const what = String(rest?.[0] ?? '').trim().toLowerCase()
  const applies = rootSandboxApplies({ platform, uid })
  if (what === 'on') {
    if (!applies) {
      print(ROOT_SANDBOX_NOT_HERE)
      return 1
    }
    if (!writeRootSandbox(home, 'yes', now)) {
      print(`[hoai] Could not save the answer at ${rootSandboxPath(home)}; nothing was changed.`)
      return 1
    }
    print(rootSandboxSavedYes(home))
    print('[hoai] Agents already running get it at their next start (an always-on one: hoai-agent restart --assistant <id>).')
    return 0
  }
  if (what === 'off') {
    // Nothing to undo where the mode cannot exist: say so, store nothing.
    if (!applies) {
      print(ROOT_SANDBOX_DOES_NOT_APPLY)
      return 0
    }
    if (!writeRootSandbox(home, 'no', now)) {
      print(`[hoai] Could not save the answer at ${rootSandboxPath(home)}; nothing was changed.`)
      return 1
    }
    print(`[hoai] Sandbox mode is off, ${rememberedWhere(home)}: agents started from now on do not get IS_SANDBOX=1 from hoai, and hoai will not ask again.`)
    print(ROOT_SANDBOX_OFF_BY_HAND)
    print('[hoai] Agents already running keep it until their next start (an always-on one: hoai-agent restart --assistant <id>).')
    return 0
  }
  if (what === '' || what === 'status') {
    const stored = readRootSandbox(home)
    if (!applies) print(ROOT_SANDBOX_DOES_NOT_APPLY)
    else if (stored === 'yes') print(`[hoai] Sandbox mode is on: every HOAI agent started here gets IS_SANDBOX=1. To undo it: ${ROOT_SANDBOX_UNDO}`)
    else if (stored === 'no') print('[hoai] Sandbox mode is off (answered No). To say Yes: hoai sandbox on')
    else print('[hoai] Sandbox mode is not answered yet: the next hoai in a terminal asks once, or say it now with hoai sandbox on or hoai sandbox off.')
    return 0
  }
  print('[hoai] usage: hoai sandbox [on|off]')
  return 1
}
