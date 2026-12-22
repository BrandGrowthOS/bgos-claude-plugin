// What a running engine leaves for the other one: its work in hand, and the last
// message it finished. The connector writes it after each finished turn and once
// more while it is paused; the Helper reads it when the owner moves the agent.
import { join } from 'node:path'
import { jsonFile, privateWrite } from './engine-swap-files.mjs'
import { scanText } from './secret-scan.mjs'

const TEXT_MAX = 8000, FILES_MAX = 200, FILE_MAX = 500
/** Git may be slow or stuck in a big folder, and a paused agent waits for this. */
export const FACTS_LIMIT_MS = 3_000

const factsPath = dir => join(dir, 'engine-swap-facts.json')
export const isMessageId = value => Number.isSafeInteger(value) && value > 0
const words = value => typeof value === 'string' ? value.trim() : ''
// Dropped whole, never cut out of the text: what is left could still say too much.
const safe = value => scanText('handover', value).length ? '' : value

function relativeName(name) {
  return typeof name === 'string' && name.length <= FILE_MAX && !/^[A-Za-z]:|[\\\x00-\x1f]/.test(name) &&
    name.split('/').every(part => part && part !== '.' && part !== '..')
}

export function buildFacts({ assistantId, engine, sessionId, taskTitle, branch, files, openQuestions, handledUpTo }) {
  const questions = []
  for (const question of (Array.isArray(openQuestions) ? openQuestions : []).map(q => safe(words(q)))) {
    if (question && [...questions, question].join('\n').length <= TEXT_MAX) questions.push(question)
  }
  const names = Array.isArray(files) ? files.filter(name => relativeName(name) && safe(name)) : []
  return {
    assistantId, engine, sessionId,
    taskTitle: safe(words(taskTitle)).slice(0, TEXT_MAX),
    branch: safe(words(branch)).slice(0, TEXT_MAX),
    files: [...new Set(names)].slice(0, FILES_MAX),
    openQuestions: questions,
    handledUpTo,
  }
}

/**
 * The newest message with nothing waiting at or below it. Message ids rise
 * across all chats, so one number speaks for every chat of the agent.
 * Null when there is no such message.
 */
export function handledUpTo({ finished, held }) {
  const waiting = held.filter(isMessageId)
  const mark = waiting.length ? Math.min(...waiting) - 1 : Math.max(0, ...finished.filter(isMessageId))
  return mark > 0 ? mark : null
}

/** The branch and the changed files of the agent's folder, or nothing. `run` is a RunGit (lib/git-changes.ts). */
export async function gitWork({ cwd, run, env = process.env, timeoutMs = FACTS_LIMIT_MS }) {
  const stop = new AbortController()
  const git = async (...args) => {
    const result = await run(['-c', 'core.fsmonitor=false', '-c', 'diff.autoRefreshIndex=false', ...args],
      { cwd, env, maxBytes: 1024 * 1024, signal: stop.signal })
    return result.code === 0 || result.truncated ? result.stdout.toString() : ''
  }
  // Each name ends in a zero byte, so what follows the last one is a cut name or nothing.
  const names = text => text.split('\0').slice(0, -1)
  const work = { branch: '', files: [] }
  let timer
  try {
    await Promise.race([
      Promise.all([
        git('symbolic-ref', '--quiet', '--short', 'HEAD').then(name => { work.branch = name.trim() }),
        Promise.all([
          git('diff', '--name-only', '--no-ext-diff', '-z', '--relative', 'HEAD', '--'),
          git('ls-files', '--others', '--exclude-standard', '-z'),
        ]).then(([changed, added]) => { work.files = [...names(changed), ...names(added)] }),
      ]),
      new Promise(done => { timer = setTimeout(done, timeoutMs) }),
    ])
  } catch { /* No git, or no repository here: the note says less. */ } finally {
    clearTimeout(timer)
    stop.abort()
  }
  return { ...work }
}

export function writeFacts(dir, facts) {
  privateWrite(factsPath(dir), JSON.stringify(facts))
}

/** This agent's facts from this engine, or null when there are none that can be read. */
export function readFacts(dir, { assistantId, engine }) {
  try {
    const facts = jsonFile(factsPath(dir))
    return facts && Number(facts.assistantId) === Number(assistantId) && facts.engine === engine ? facts : null
  } catch { return null }
}

export function factsMark(dir, agent) {
  const mark = readFacts(dir, agent)?.handledUpTo
  return isMessageId(mark) ? mark : null
}
