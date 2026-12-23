/**
 * helper-check, the questions only a signed in Claude Code asks: how each one is brought up on the installed Claude
 * Code, on this computer only, and what a person would see on its screen.
 *
 * Claude Code asks its dev channels warning, the account question with its copy, the questions about an old chat and
 * its usage limit menu only once it has a login. This check has none and uses none. What such a start needs is made
 * up here, in a throwaway folder that read signed out first (scripts/helper-check.mjs, claudeDeps):
 *
 *   the login     nobody's, and it works nowhere: in the start's variables or, for the account question, in the
 *                 throwaway folder's own sign in file, first one login and then another.
 *   the API       a stand in on this computer (standIn). Every other host goes to a proxy that refuses it. Claude Code
 *                 also fetches its plugin shop with git over ssh, past any proxy: that is switched off, and the git and
 *                 the ssh it finds are stand ins that do nothing.
 *   the chat      a real one: the installed Claude Code wrote it in a turn or two against the stand in, which also says
 *                 how long it is. Then its times are moved back three days.
 *   the switches  Claude Code keeps Anthropic's feature switches in its own config file and asks some questions only
 *                 with the right ones on. The throwaway file gets those.
 *
 * The question itself is never made up: Claude Code paints it, and the Helper's own rules answer it, key by key
 * (runWalk). When a new Claude Code does not ask with these any more, no question was seen, and the check says so: that
 * is never a pass.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

// -- what a person sees -------------------------------------------------------------------------------------------

/** One escape sequence (a control sequence, a shorter escape, a string up to its end), one control byte or one character. */
const TOKENS = /\x1b\[[0-9:;<=>?]*[ -/]*[@-~]|\x1b[P\]X^_][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[ -/]*[0-~]|[\x00-\x1f\x7f]|[^\x00-\x1f\x7f]/gu

/**
 * The screen a person sees after `raw` was written to an empty terminal: its rows, without the blank ones at the top
 * and at the end and without spaces at the end of a row. It knows what Claude Code's screens use (text, cursor moves,
 * erasing, the alternate screen), rows moved as a block and a full reset, and takes every character as one column wide.
 * @param {string} raw
 * @param {readonly number[]} size columns, rows
 */
export function screenRows(raw, [cols, rows]) {
  const blank = () => Array(cols).fill(' ')
  const blanks = (n = rows) => Array.from({ length: Math.min(rows, n) }, blank)
  let grid = blanks()
  let r = 0
  let c = 0
  let kept = [0, 0]
  /** The first screen and its cursor, while the other one is shown. */
  let away = null
  const erase = (y, from, to) => {
    for (let x = Math.max(0, from); x < Math.min(cols, to); x++) grid[y][x] = ' '
  }
  const down = () => {
    if (r < rows - 1) r += 1
    else {
      grid.shift()
      grid.push(blank())
    }
  }
  const control = (args, kind) => {
    if (/^[<=>?]/.test(args)) {
      // The switch to the other screen and back (1049, or its older names), and the width of 132 columns, which empties the screen.
      const mode = args[0] === '?' && 'hl'.includes(kind) ? args.slice(1).split(';').findLast((one) => ['3', '47', '1047', '1049'].includes(one)) : undefined
      if (mode === '3' || (mode && kind === 'h')) {
        if (mode !== '3') away ??= { grid, at: [r, c] }
        grid = blanks()
        if (mode === '3' || mode === '1049') [r, c] = [0, 0]
      } else if (mode && away) {
        grid = away.grid
        if (mode === '1049') [r, c] = away.at
        away = null
      }
      return
    }
    const p = args.split(/[;:]/).map(Number)
    const n = Math.max(1, p[0] || 1)
    if (kind === 'A') r = Math.max(0, r - n)
    else if (kind === 'B') r = Math.min(rows - 1, r + n)
    else if (kind === 'C') c = Math.min(cols - 1, c + n)
    else if (kind === 'D') c = Math.max(0, c - n)
    else if (kind === 'E') [r, c] = [Math.min(rows - 1, r + n), 0]
    else if (kind === 'F') [r, c] = [Math.max(0, r - n), 0]
    else if (kind === 'G') c = Math.min(cols, n) - 1
    else if (kind === 'd') r = Math.min(rows, n) - 1
    else if (kind === 'H' || kind === 'f') [r, c] = [Math.min(rows, n) - 1, Math.min(cols, Math.max(1, p[1] || 1)) - 1]
    else if (kind === 'S') grid = [...grid.slice(n), ...blanks(n)]
    else if (kind === 'T') grid = [...blanks(n), ...grid].slice(0, rows)
    else if (kind === 'L') grid = [...grid.slice(0, r), ...blanks(n), ...grid.slice(r)].slice(0, rows)
    else if (kind === 'M') grid = [...grid.slice(0, r), ...grid.slice(r + n), ...blanks(n)].slice(0, rows)
    else if (kind === 'X') erase(r, c, c + n)
    else if (kind === 'K') erase(r, p[0] ? 0 : c, p[0] === 1 ? c + 1 : cols)
    // 3 J erases only what scrolled away above the screen.
    else if (kind === 'J' && p[0] !== 3) {
      erase(r, p[0] ? 0 : c, p[0] === 1 ? c + 1 : cols)
      for (let y = 0; y < rows; y++) if (p[0] >= 2 || (p[0] === 1 ? y < r : y > r)) erase(y, 0, cols)
    }
  }
  for (const token of String(raw).match(TOKENS) ?? []) {
    const m = /^\x1b\[([0-9:;<=>?]*)[ -/]*([@-~])$/.exec(token)
    if (m) control(m[1], m[2])
    else if (token === '\x1bc') [grid, r, c, kept, away] = [blanks(), 0, 0, [0, 0], null]
    else if (token === '\x1b7') kept = [r, c]
    else if (token === '\x1b8') [r, c] = kept
    else if (token === '\r') c = 0
    else if (token === '\n') down()
    else if (token === '\b') c = Math.max(0, c - 1)
    else if (token === '\t') c = Math.min(cols - 1, (Math.floor(c / 8) + 1) * 8)
    else if (token >= ' ' && token !== '\x7f') {
      if (c >= cols) {
        c = 0
        down()
      }
      grid[r][c] = token
      c += 1
    }
  }
  const seen = grid.map((row) => row.join('').replace(/\s+$/, ''))
  while (seen.length && !seen.at(-1)) seen.pop()
  while (seen.length && !seen[0]) seen.shift()
  return seen
}

/** The row under a question of Claude Code's: what Enter and Esc do there. */
const QUESTION_FOOT = /\b(?:enter|esc) to (?:confirm|select|cancel|resume|exit|continue|go back)\b/i
/** The row under the prompt of a session that runs without asking, as every agent's does. */
const SESSION_FOOT = /\bbypass permissions on\b/

/**
 * What a start stands at: a 'question' that waits for a key, a running 'session', or anything else ('other'). Whichever
 * foot is painted lowest says it: a question is painted below all there was, and an old chat above may quote either.
 */
export function standing(rows) {
  const question = rows.findLastIndex((row) => QUESTION_FOOT.test(row))
  const session = rows.findLastIndex((row) => SESSION_FOOT.test(row))
  if (question < 0 && session < 0) return 'other'
  return question > session ? 'question' : 'session'
}

/** The row `key` takes on this screen, without its marker: for an Enter the row the marker is on, for a number its row. */
export function takenRow(rows, key) {
  const row = rows.findLast((x) => (key === 'enter' ? x.includes('\u276f') : new RegExp(`^[\\s\u276f]*${key}\\. `).test(x)))
  return (row ?? '').replace(/^[\s\u276f]+/, '').trim()
}

/** All that was painted up to and with part `n` (runWalk's parts), as one text. */
export function paintedBy(parts, n = parts.length - 1) {
  return parts.slice(0, n + 1).flat().map((piece) => piece.text).join('')
}

/** Every key that took an answer (an Enter or a number), with the screen it was sent on and the row it took. */
export function choices({ parts, keys, size }) {
  return keys.flatMap((key, i) => {
    if (key === 'up' || key === 'down') return []
    const screen = screenRows(paintedBy(parts, i), size)
    return [{ key, row: takenRow(screen, key), screen: screen.join('\n') }]
  })
}

// -- how each question is brought up --------------------------------------------------------------------------------

/** The terminal a start is painted in, columns and rows. */
const SIZE = Object.freeze([120, 45])
/**
 * The usage limit menu's own: low. Claude Code paints the menu at the bottom of the window, and the Helper presses only
 * when the limit's line stands right above it (LIMIT_TO_TITLE_MAX_ROWS). A chat of one turn is far shorter than an
 * agent's, so in a tall window the line would stand at the top.
 */
const LIMIT_SIZE = Object.freeze([100, 16])

/** The login a start carries in its variables. It is nobody's and works nowhere. */
export const MADE_UP_LOGIN = 'made-up-by-the-helper-check'
/** The two logins of the account question. example.com is set aside for examples: nobody has an address there. */
export const FIRST_LOGIN = 'first@example.com'
export const SECOND_LOGIN = 'second@example.com'

/** The feature switches Claude Code asks each question with. */
const SWITCHES = Object.freeze({
  channels: { tengu_harbor: true },
  account: { tengu_calm_fern: true, tengu_serene_hammock: true },
  'old-chat': { tengu_gleaming_fair_reuse: true, tengu_amber_packet: true, tengu_sepia_moth: true },
})
/** One made up price for the model that was asked, and a made up five hour allowance it takes a good part of. */
const priced = (model) => ({ tengu_amber_tally: { minPercent: 1, fiveHourCredits: { default_claude_max_5x: 1_000 }, creditsPerMillionTokens: { [model]: 10_000 } } })

/** How far back an old chat's times are moved: three days. */
const OLD_MS = 72 * 3_600_000
/** How long the stand in says a chat is, in tokens: a short one, and one near the end of what a model can read. */
const SHORT_CHAT = 21_000
const LONG_CHAT = 930_000
/** How long Claude Code may take to keep the summary of a long chat, once it answered. */
const KEEP_MAX_MS = 20_000

/** The starts, each with its terminal. */
export const START_SIZES = Object.freeze({ channels: SIZE, account: SIZE, 'old-chat': SIZE, 'old-chat-usage': SIZE, limit: LIMIT_SIZE })

/**
 * What the stand in says to a request of this start: "ok" and how long the chat is. The chat of `old-chat` grows with
 * each turn until it is nearly full: only then does Claude Code keep a summary of it, which it asks the model for.
 */
export function answerFor(name) {
  if (name !== 'old-chat') return () => ({ text: 'ok', tokens: SHORT_CHAT })
  return ({ messages }) => {
    const turns = messages.filter((m) => m.role === 'assistant').length
    const summary = /detailed summary/i.test(JSON.stringify(messages.at(-1)))
    return {
      text: summary ? '<analysis>Nothing to add.</analysis>\n<summary>\nThe user asked for the word ok and got it.\n</summary>' : 'ok',
      tokens: turns === 0 ? SHORT_CHAT : turns === 1 ? LONG_CHAT / 2 : LONG_CHAT,
    }
  }
}

/** Change a JSON file of the throwaway folder. */
function editJson(path, change) {
  const value = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
  change(value)
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
}

/** Turn these feature switches on in the throwaway folder, and no other. */
function setSwitches(t, switches) {
  editJson(join(t.config, '.claude.json'), (value) => {
    value.cachedGrowthBookFeatures = switches
  })
}

/** Sign the throwaway folder in as `email`, a login nobody has, the way Claude Code keeps one on Linux. */
function signIn(t, email) {
  const [account, organization] = [randomUUID(), randomUUID()]
  editJson(join(t.config, '.claude.json'), (value) => {
    value.oauthAccount = { accountUuid: account, emailAddress: email, organizationUuid: organization, organizationName: `${email}'s Organization` }
  })
  editJson(join(t.config, '.credentials.json'), (value) => {
    value.claudeAiOauth = {
      accessToken: `${MADE_UP_LOGIN}-${account}`,
      refreshToken: MADE_UP_LOGIN,
      expiresAt: Date.now() + 8 * 3_600_000,
      scopes: ['user:inference', 'user:profile'],
      subscriptionType: 'max',
      rateLimitTier: 'default_claude_max_5x',
      accountUuid: account,
      organizationUuid: organization,
    }
  })
}

/** Move every time Claude Code wrote in this file back by `ms`. */
function moveBack(path, ms) {
  const older = readFileSync(path, 'utf8')
    .replace(/"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)"/g, (_, at) => JSON.stringify(new Date(Date.parse(at) - ms).toISOString()))
    .replace(/"(sentAtMs|startTime)":(\d+)/g, (_, key, at) => `"${key}":${Number(at) - ms}`)
  writeFileSync(path, older)
}

/** Look until `done` says yes, for `ms` at most. */
async function lookUntil(done, ms) {
  for (const until = Date.now() + ms; ; ) {
    if (done()) return true
    if (Date.now() >= until) return false
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

/**
 * Make a throwaway folder ready, so that the installed Claude Code asks the question of `name` at its next start.
 * Every start but the usage limit's asks the dev channels warning first, as an agent's does.
 * @param {string} name a key of START_SIZES
 * @param {{ t: { root: string, config: string }, env: Record<string, string>, stand: { models: string[] },
 *   launch: (id: string, resume: boolean) => string[], print: (args: string[], env: Record<string, string>) => Promise<unknown>,
 *   walk: (args: string[], env: Record<string, string>, next: () => Promise<{ next: null }>) => Promise<unknown>,
 *   runs?: (file: string, env: Record<string, string>) => Promise<{ code: number }> }} kit
 *   `t` signed out and past Claude Code's first run; `env` its variables, with the stand in as Claude's API; `launch`
 *   the launcher's own flags for a session; `print` one print turn; `walk` a start in a window, stopped once `next` is done;
 *   `runs` runs a file (the stand ins for git and ssh must run, and exit 1, before anything starts);
 *   `keepMs` how long Claude Code may take to keep a long chat's summary
 * @returns {Promise<{ args: string[], env: Record<string, string>, login: string, unready: string | null }>} the start to
 *   make, the login the Helper would find on this computer (for the account question), and what did not work, if anything
 */
export async function bringUp(name, { t, env, stand, launch, print, walk, runs = null, keepMs = KEEP_MAX_MS }) {
  if (!Object.hasOwn(START_SIZES, name)) throw new Error(`there is no start "${name}"`)
  const bin = join(t.root, 'bin')
  mkdirSync(bin, { recursive: true })
  for (const program of ['git', 'ssh']) writeFileSync(join(bin, program), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  const asked = { ...env, PATH: `${bin}:${env.PATH}`, CLAUDE_CODE_OAUTH_TOKEN: MADE_UP_LOGIN, CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1' }
  // With either of these Claude Code reads no feature switch at all, and asks none of these questions.
  delete asked.DISABLE_TELEMETRY
  delete asked.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC
  // In a folder that runs no program, a search of PATH goes on past these to the real git and ssh: then nothing starts.
  for (const program of runs ? ['git', 'ssh'] : []) {
    if ((await runs(join(bin, program), asked))?.code !== 1) throw new Error('the stand ins for git and ssh do not run in the test folder, so nothing was started')
  }
  const id = randomUUID()
  const ready = (resume, more = {}) => ({ args: launch(id, resume), env: asked, login: '', unready: null, ...more })

  if (name === 'channels') {
    setSwitches(t, SWITCHES.channels)
    return ready(false)
  }
  if (name === 'limit') {
    // Unless told not to, Claude Code waits for the limit to end by itself and opens no menu.
    editJson(join(t.config, 'settings.json'), (value) => {
      value.autoContinueAtUsageLimit = false
    })
    return ready(false, { args: [...launch(id, false), 'Reply with the word ok.'] })
  }
  if (name === 'account') {
    // A chat of the first login, then the second login signs in: Claude Code writes the switches anew at each start.
    delete asked.CLAUDE_CODE_OAUTH_TOKEN
    const switches = { ...SWITCHES.channels, ...SWITCHES.account }
    signIn(t, FIRST_LOGIN)
    setSwitches(t, switches)
    await print(launch(id, false), asked)
    signIn(t, SECOND_LOGIN)
    setSwitches(t, switches)
    return ready(true, { login: SECOND_LOGIN })
  }

  /** The files Claude Code keeps of this chat: the chat itself, and the summary of a long one. */
  const chat = () => {
    const projects = join(t.config, 'projects')
    const dir = existsSync(projects) ? readdirSync(projects).map((slug) => join(projects, slug)).find((d) => existsSync(join(d, `${id}.jsonl`))) : null
    return dir ? { file: join(dir, `${id}.jsonl`), summary: join(dir, id, 'precompact.json') } : null
  }
  if (name === 'old-chat') {
    setSwitches(t, SWITCHES['old-chat'])
    await print(launch(id, false), asked)
    await print(launch(id, true), asked)
    // The turn that nearly fills the chat, in a window: Claude Code keeps the summary only there.
    const kept = () => existsSync(chat()?.summary ?? '')
    await walk([...launch(id, true), 'Reply with the word ok.'], asked, async () => (await lookUntil(kept, keepMs), { next: null }))
    if (!kept()) return ready(true, { unready: 'it kept no summary of a long chat' })
    moveBack(chat().file, OLD_MS)
    moveBack(chat().summary, OLD_MS)
    setSwitches(t, { ...SWITCHES.channels, ...SWITCHES['old-chat'] })
    return ready(true)
  }
  // old-chat-usage: only for a login with a five hour allowance, and with a price for the very model it would ask.
  Object.assign(asked, { CLAUDE_CODE_SUBSCRIPTION_TYPE: 'max', CLAUDE_CODE_RATE_LIMIT_TIER: 'default_claude_max_5x' })
  await print(launch(id, false), asked)
  const model = stand.models.at(-1)
  if (!model || !chat()) return ready(true, { unready: 'it wrote no chat to come back to' })
  moveBack(chat().file, OLD_MS)
  setSwitches(t, { ...SWITCHES.channels, ...priced(model) })
  return ready(true)
}
