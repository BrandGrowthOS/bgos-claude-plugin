#!/usr/bin/env node
/**
 * A stand-in `claude` for an agent whose computer was switched to another Claude account
 * (modelled on docs/idle-update/rig/stand-in-claude.ts). SIMULATION, not Claude Code: no login is
 * read or changed. What it copies from the real CLI was measured, not guessed:
 *
 *   - the words: the string table of Claude Code 2.1.347 (the same in 2.1.346);
 *   - the record a refused turn leaves in the session's transcript, as 2.1.339 to 2.1.346 wrote it:
 *     type assistant, isApiErrorMessage true, error invalid_request, model <synthetic>. The session
 *     stays up, its live footer on screen, and refuses the next message the same way.
 *
 * Everything it knows is in HOAI_ACCT_RIG (a folder of the test's own):
 *   login             the account signed in now; a session belongs to the login it was created on
 *   owners/<id>       the account a session belongs to
 *   refuse-all        when there, every session is refused, a new one too
 *   mode              live           the refusal is a line after the first message (default)
 *                     startup        the refusal is the start up screen, no live footer, and it stays
 *                     startup-exit   the same screen, then claude exits 1
 *                     dialog         what a live agent on 2.1.348 showed: the development channels gate, and once
 *                                    that is answered the account screen (test/fixtures/gate-paints.json), where
 *                                    Enter is Exit Claude Code
 *                     quotes         nothing is refused: the old conversation, painted again, quotes the words, and
 *                                    the live footer is one the gate block does not know
 *   words            the refusal to use (default: the 2.1.347 sentence)
 *   messages.jsonl    the owner's messages; one not answered yet is delivered again to every new
 *                     launch, as the daemon does
 * It writes launches.jsonl (one line per session launch), answers.jsonl and keys (the bytes it was sent,
 * without the Enter that answers the channels gate).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

const argv = process.argv.slice(2)
const rig = process.env.HOAI_ACCT_RIG
const text = (name, fallback = '') => {
  try {
    return readFileSync(join(rig, name), 'utf8').trim() || fallback
  } catch {
    return fallback
  }
}
const lines = (name) => text(name).split('\n').filter(Boolean).map((line) => JSON.parse(line))
const append = (path, value) => appendFileSync(path, `${JSON.stringify(value)}\n`)
const valueOf = (flag) => {
  const at = argv.indexOf(flag)
  return at < 0 ? null : (argv[at + 1] ?? null)
}

if (argv.includes('--version')) {
  console.log('2.1.347 (Claude Code, stand-in)')
  process.exit(0)
}
if (!argv.includes('--dangerously-load-development-channels')) process.exit(0)

const resumed = valueOf('--resume')
const sessionId = resumed ?? valueOf('--session-id') ?? randomUUID()
const login = text('login')
const owner = join(rig, 'owners', sessionId)
mkdirSync(join(rig, 'owners'), { recursive: true })
if (!existsSync(owner)) writeFileSync(owner, login)
const refused = existsSync(join(rig, 'refuse-all')) || readFileSync(owner, 'utf8') !== login
const mode = text('mode', 'live')
const WORDS = text('words', 'This session belongs to another account, so nothing was sent. Send a message to choose which account to use.')

append(join(rig, 'launches.jsonl'), { pid: process.pid, how: resumed ? 'resume' : 'create', sessionId, login, refused })

if (process.stdin.isTTY) process.stdin.setRawMode(true)
const paints = JSON.parse(readFileSync(new URL('./gate-paints.json', import.meta.url), 'utf8')).paints
let onKey = () => {}
let gateUp = mode === 'dialog'
process.stdin.on('data', (chunk) => {
  if (gateUp && /^(?:\r|1)$/.test(chunk.toString('latin1'))) {
    gateUp = false
    setTimeout(begin, 200)
    return
  }
  appendFileSync(join(rig, 'keys'), chunk.toString('hex'))
  onKey(chunk.toString('latin1'))
})
process.stdin.on('error', () => {})
process.stdin.resume()
if (gateUp) process.stdout.write(paints['channels-then-account-2.1.348'].screen)
else begin()

function begin() {
  if (refused && mode === 'dialog') {
    onKey = (text) => text.includes('\r') && process.exit(0)
    process.stdout.write(paints['account-gate-2.1.348'].screen)
  } else if (refused && mode.startsWith('startup')) {
    process.stdout.write(`\x1b[2J\x1b[H ${WORDS}\r\n`)
    if (mode === 'startup-exit') setTimeout(() => process.exit(1), 300)
  } else {
    live()
  }
}

function live() {
  const dir = join(process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME, '.claude'), 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(dir, { recursive: true })
  const transcript = join(dir, `${sessionId}.jsonl`)
  const footer = '\x1b[6Gbypass\x1b[13Gpermissions\x1b[25Gon (shift+tab to cycle)\r\n'
  if (mode === 'quotes' && resumed) {
    process.stdout.write(`\x1b[2J\x1b[H Claude Code\r\n\r\n  ${WORDS}\r\n\r\n all permissions granted\r\n`)
  } else if (resumed && existsSync(transcript) && readFileSync(transcript, 'utf8').includes('"isApiErrorMessage":true')) {
    // The old conversation is painted again, the refusal in it too, and the footer only after it.
    process.stdout.write(`\x1b[2J\x1b[H Claude Code\r\n\r\n  ${WORDS}\r\n\r\n`)
    setTimeout(() => process.stdout.write(footer), 1_000)
  } else {
    process.stdout.write(`\x1b[2J\x1b[H Claude Code\r\n\r\n${footer}`)
  }
  // Whose conversation it is, as the real CLI writes it into a new one (2.1.329 on).
  if (!existsSync(transcript)) append(transcript, { type: 'session-owner', accountUuid: `uuid-${login}`, organizationUuid: `org-${login}`, sessionId })
  const record = (type, extra, message) =>
    append(transcript, { isSidechain: false, type, uuid: randomUUID(), timestamp: new Date().toISOString(), ...extra, message: { role: type, ...message }, sessionId, cwd: process.cwd() })
  const seen = new Set()
  setInterval(() => {
    const answered = new Set(lines('answers.jsonl').map((a) => a.id))
    for (const { id } of lines('messages.jsonl')) {
      if (seen.has(id) || answered.has(id)) continue
      seen.add(id)
      record('user', {}, { content: `<channel source="bgos">message ${id}</channel>` })
      if (refused) {
        record('assistant', { error: 'invalid_request', isApiErrorMessage: true }, { model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text: WORDS }] })
        process.stdout.write(`\r\n  ${WORDS}\r\n`)
      } else {
        record('assistant', {}, { model: 'stand-in', content: [{ type: 'text', text: `answer to ${id}` }] })
        append(join(rig, 'answers.jsonl'), { id, sessionId })
      }
    }
  }, 100)
}
setInterval(() => {}, 1000)
