/**
 * The owner always hears when an agent stops at the account question, also from a server that answers reads and fails sends: played
 * against the REAL daemon (server.ts under bun) with a made up server on this computer and a stand in for Claude Code. The daemon's
 * own clock is moved ahead (test/helpers/moved-clock.ts), its polls and deadlines are real. Every rule, case by case, is in
 * test/account-card.test.ts and test/helpers/account-outage.ts; this is what server.ts makes of them.
 *
 * Run: npx tsx --test test/account-notice-kept.daemon.test.ts
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Server as SocketServer } from 'socket.io'
import { SessionTranscriptBinder } from '../lib/session-binding.ts'
import { loginToken } from '../lib/watcher-account.mjs'
import { LOGIN_B } from './helpers/account-screens.ts'

const ROOT = join(import.meta.dirname, '..')
const BUN = spawnSync('bun', ['-e', 'process.stdout.write(process.execPath)'], { encoding: 'utf8' }).stdout ?? ''
const OPTS = { skip: process.platform === 'win32' ? 'posix only' : BUN ? false : 'needs bun', timeout: 180_000 }

const ASSISTANT_ID = 42
const USER_ID = 'u1'
const SESSION = '0f6a3c2e-1b4d-4e8f-9a7b-5c6d7e8f9a0b'
const KEY = 'a'.repeat(32)

type Row = { id: number; chatId: number; sender: 'user' | 'assistant'; text: string; senderAssistantId: number | null; messageType: 'standard'; sentDate: string; buttons: string[] }
type Sends = { how: '503' | '429' | 'no answer' | 'cut'; stores: boolean; times: number }

async function until(check: () => boolean, what: string, tail: () => string, ms = 60_000): Promise<void> {
  for (const end = Date.now() + ms; !check(); await sleep(25)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}${tail()}`)
}

async function world() {
  const rows: Row[] = []
  const state = {
    mainChat: 501, gone: new Set<number>(), sends: null as Sends | null, tried: [] as { chatId: number; text: string }[],
    /** Runs while the daemon asks for the newest message alone: its look whether the server answers. */
    onReach: null as (() => Promise<void>) | null,
  }
  const store = (row: Pick<Row, 'chatId' | 'sender' | 'text'> & { buttons?: string[] }) => {
    const id = 1001 + rows.length
    rows.push({ id, senderAssistantId: row.sender === 'assistant' ? ASSISTANT_ID : null, messageType: 'standard', sentDate: new Date().toISOString(), buttons: [], ...row })
    return id
  }
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://server')
    const path = url.pathname.replace(/^\/api\/v1\//, '')
    let body = ''
    for await (const chunk of req) body += chunk
    const json = (value: unknown, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value))
    if (req.method === 'POST' && path === 'send-message') {
      const { chatId, text, options = [] } = JSON.parse(body) as { chatId: number; text: string; options?: { callbackData: string }[] }
      state.tried.push({ chatId, text })
      const save = () => store({ chatId, sender: 'assistant', text, buttons: options.map(({ callbackData }) => callbackData) })
      const { sends } = state
      if (!sends) return json({ message: { id: save() } })
      if (--sends.times === 0) state.sends = null
      if (sends.stores) save()
      if (sends.how === 'cut') return void res.destroy()
      if (sends.how !== 'no answer') return json({ message: 'Not now' }, Number(sends.how))
      return // no answer: the daemon's own deadline ends it
    }
    if (path === 'peers/inbox') return json({ chats: [{ id: state.mainChat, assistantId: ASSISTANT_ID, kind: 'main', userId: USER_ID }] })
    if (path === 'meetings') return json([])
    const chat = Number(/^chats\/(\d+)\/messages$/.exec(path)?.[1])
    if (req.method === 'GET' && chat) {
      if (state.gone.has(chat)) return json({ message: 'Not Found' }, 404)
      if (url.searchParams.get('limit') === '1' && !url.searchParams.has('afterId')) await state.onReach?.()
      const asked = (name: string, otherwise: number) => Number(url.searchParams.get(name) ?? otherwise)
      // As the real one: the newest `limit` rows of what is asked for, oldest first.
      const all = rows.filter((row) => row.chatId === chat && row.id > asked('afterId', 0) && row.id < asked('beforeId', Infinity))
      const page = all.slice(-asked('limit', 50))
      return json({
        messages: page.map(({ buttons, ...message }) => ({ message, messageFiles: [], messageOptions: buttons.map((callbackData) => ({ messageId: message.id, callbackData })) })),
        ...(url.searchParams.has('withPagination') ? { hasMore: all.length > page.length } : {}),
      })
    }
    return json({})
  }
  const http = createServer((req, res) => void handle(req, res).catch(() => res.destroy()))
  const io = new SocketServer(http)
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'account-notice-')))
  const home = join(root, 'home')
  const folder = join(root, 'agent')
  const configDir = join(home, '.claude')
  const agentDir = join(home, '.bgos-agent', String(ASSISTANT_ID))
  const project = new SessionTranscriptBinder(folder, { claudeHome: configDir }).projectDirectory
  for (const dir of [folder, project, agentDir]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, `${SESSION}.jsonl`), '')
  writeFileSync(join(configDir, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: LOGIN_B } }))
  writeFileSync(join(folder, '.bgos-agent-id'), `${ASSISTANT_ID}\n`)
  writeFileSync(join(home, '.bgos-agent', `credentials-${ASSISTANT_ID}.json`), JSON.stringify({
    backendUrl: `http://127.0.0.1:${(http.address() as AddressInfo).port}/api/v1`, pairingToken: 'TESTTOKEN', pairingId: 420, userId: USER_ID, assistantId: ASSISTANT_ID, homeDir: folder, homeSource: 'pairing',
  }))
  const clock = join(root, 'clock-ahead')
  let ahead = 0
  writeFileSync(clock, '0')
  symlinkSync(process.execPath, join(root, 'claude'))

  let log = ''
  const tail = () => `\ntried: ${JSON.stringify(state.tried)}\nreceipt: ${receipt()}\ndaemon:\n${log.split('\n').slice(-25).join('\n')}`
  const read = (path: string) => {
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return null
    }
  }
  const receipt = () => read(join(agentDir, 'account-card.json'))
  const claude = spawn(join(root, 'claude'), [join(ROOT, 'test/helpers/claude-with-daemon.mjs')], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: {
      PATH: process.env.PATH,
      TEST_DAEMON: JSON.stringify({
        command: BUN,
        args: ['--preload', join(ROOT, 'test/helpers/moved-clock.ts'), join(ROOT, 'server.ts')],
        cwd: folder,
        env: {
          PATH: [dirname(BUN), dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
          HOME: home, TMPDIR: root, TMUX_TMPDIR: root, CLAUDE_CONFIG_DIR: configDir, CLAUDE_PLUGIN_ROOT: ROOT, CLAUDE_CODE_EXECPATH: join(root, 'absent'),
          CLAUDE_CODE_SESSION_ID: SESSION, CLAUDE_PROJECT_DIR: folder, BGOS_LAUNCH_CWD: folder, BGOS_HTTP_TIMEOUT_MS: '3000', TEST_CLOCK_AHEAD: clock,
          HOAI_BROWSER_HOST: 'off', BGOS_BOOT_HELLO: 'off', BGOS_AUTO_UPDATE: 'disabled',
        },
      }),
    },
  })
  const answers: { done: string; error?: string }[] = []
  claude.on('message', (message: { log?: string; done?: string; error?: string }) => {
    if (message.log) log += message.log
    if (message.done) answers.push({ done: message.done, error: message.error })
  })
  const ask = async (what: 'start' | 'stop') => {
    const before = answers.length
    claude.send({ ask: what })
    await until(() => answers.length > before, `the daemon to ${what}`, tail)
    assert.equal(answers.at(-1)!.error, undefined, tail())
  }
  const start = async () => {
    const from = log.length
    await ask('start')
    await until(() => log.slice(from).includes('startup complete: polling armed'), 'the daemon to be up', tail)
  }
  type Published = { sessionId?: string; sessionGeneration?: string; claudePid?: number | null }
  const published = (): Published => {
    try {
      return JSON.parse(read(join(home, '.bgos-plugin-state', String(ASSISTANT_ID), 'agent-state.json')) ?? '{}') as Published
    } catch {
      return {}
    }
  }
  const stopPath = join(agentDir, 'account-stop.json')
  /** The part of the Helper: it reads the window and writes the stop down, again each time the daemon, which sees no window here, suspends it. */
  let helper: ReturnType<typeof setInterval> | undefined
  const question = async (actionable: boolean) => {
    await until(() => published().claudePid === claude.pid && published().sessionId === SESSION && !!published().sessionGeneration, 'the daemon to say which session it is', tail)
    const { sessionId, sessionGeneration } = published()
    const stop = JSON.stringify({ schemaVersion: 1, key: KEY, claudePid: claude.pid, source: null, actionable, sessionId, sessionGeneration, ...(actionable ? { login: loginToken(LOGIN_B), frame: 'f'.repeat(64), validFrom: 0 } : { login: null, frame: null, validFrom: 0 }) })
    const write = () => {
      if (read(stopPath) === stop) return
      writeFileSync(`${stopPath}.test`, stop)
      renameSync(`${stopPath}.test`, stopPath)
    }
    clearInterval(helper)
    write()
    helper = setInterval(write, 50)
  }
  const answeredInTheWindow = () => {
    clearInterval(helper)
    rmSync(stopPath, { force: true })
  }
  /** Minutes pass on the daemon's clock, each with a poll of its own (every three seconds), until `check` holds. */
  const minutesUntil = async (check: () => boolean, what: string) => {
    for (let minute = 0; minute < 25; minute++) {
      writeFileSync(clock, String(ahead += 61_000))
      for (const end = Date.now() + 3_600; Date.now() < end; await sleep(25)) if (check()) return
    }
    throw new Error(`timed out waiting for ${what}${tail()}`)
  }
  const minutes = async (count: number) => {
    for (let minute = 0; minute < count; minute++) {
      writeFileSync(clock, String(ahead += 61_000))
      await sleep(3_600)
    }
  }
  return {
    state, store, start, stop: () => ask('stop'), question, answeredInTheWindow, minutes, minutesUntil, tail,
    /** Without a minute passing. So comes a card: once a minute the daemon looks at its window, and as there is none here, the card pauses. */
    until: (check: () => boolean, what: string) => until(check, what, tail),
    /** Is a notice still kept because nobody knows whether it arrived? */
    inDoubt: () => JSON.parse(receipt() ?? 'null')?.doubt != null,
    cards: () => rows.filter((row) => row.buttons.length > 0),
    notices: () => rows.filter((row) => row.sender === 'assistant' && row.buttons.length === 0),
    end: async () => {
      clearInterval(helper)
      const gone = new Promise<void>((resolve) => claude.once('exit', () => resolve()))
      if (claude.connected) claude.disconnect()
      await Promise.race([gone, sleep(10_000)])
      claude.kill('SIGKILL')
      await new Promise<void>((resolve) => io.close(() => resolve()))
      http.closeAllConnections()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

type World = Awaited<ReturnType<typeof world>>
const play = (run: (w: World) => Promise<void>) => async () => {
  const w = await world()
  try {
    await w.start()
    await run(w)
  } finally {
    await w.end()
  }
}

describe('a whole server.ts against a server that answers reads and fails sends', { concurrency: 2 }, () => {
  test('the card gets a 503 and so does the notice that says so: kept over a restart, and said once', OPTS, play(async (w) => {
    w.state.sends = { how: '503', stores: false, times: 2 }
    await w.question(true)
    await w.until(() => w.state.tried.length === 1, 'the card to be tried')
    await w.minutesUntil(() => w.state.tried.length === 2, 'the notice to be tried')
    assert.deepEqual([w.cards().length, w.notices().length], [0, 0])
    await w.stop()
    await w.start()
    await w.minutesUntil(() => w.notices().length > 0, 'the notice')
    await w.minutes(4)
    assert.deepEqual([w.cards().length, w.notices().length], [0, 1], w.tail())
    assert.match(w.notices()[0]!.text, /could not verify delivery of the account choice.*Open the agent window/)
  }))

  test('the line is cut after the server took the notice: found in the chat by the daemon that comes next, and not said twice', OPTS, play(async (w) => {
    w.state.sends = { how: 'cut', stores: true, times: 1 }
    await w.question(false)
    await w.minutesUntil(() => w.state.tried.length === 1, 'the notice to be tried')
    // The chat goes on: the notice is not on its newest page any more.
    for (let i = 0; i < 230; i++) w.store({ chatId: w.state.mainChat, sender: 'assistant', text: `Working on step ${i}.` })
    await w.stop()
    await w.start()
    await w.minutes(6)
    assert.deepEqual([w.state.tried.length, w.inDoubt()], [1, false], w.tail())
    assert.match(w.notices()[0]!.text, /^(?!.*@).*may be waiting on Claude's account screen/)
  }))

  test('the server never answers the send: after the deadline the notice is looked for, and said once', OPTS, play(async (w) => {
    // Of an earlier question, in the same words: it is not the one that is looked for.
    const words = `Agent ${ASSISTANT_ID} may be waiting on Claude's account screen. I could not verify that screen, so I cannot offer the choice here. Nothing was copied, and automatic typing is paused. Open the agent window to check the account and choose there.`
    w.store({ chatId: w.state.mainChat, sender: 'assistant', text: words })
    w.state.sends = { how: 'no answer', stores: false, times: 1 }
    await w.question(false)
    await w.minutesUntil(() => w.notices().length > 1, 'the notice')
    await w.minutes(4)
    assert.deepEqual([w.state.tried.map(({ text }) => text), w.notices().length], [[words, words], 2], w.tail())
  }))

  test('the main chat is another one when the connector is back, and the old one is gone: the kept notice is said in the new one, once', OPTS, play(async (w) => {
    w.state.sends = { how: '503', stores: false, times: 1 }
    await w.question(false)
    await w.minutesUntil(() => w.state.tried.length === 1, 'the notice to be tried')
    await w.stop()
    w.state.gone.add(w.state.mainChat)
    w.state.mainChat = 502
    await w.start()
    await w.minutesUntil(() => w.notices().length > 0, 'the notice')
    await w.minutes(4)
    assert.deepEqual(w.notices().map(({ chatId }) => chatId), [502], w.tail())
  }))

  test('the question is answered in the window before its notice could go out: nothing is said any more', OPTS, play(async (w) => {
    w.state.sends = { how: '503', stores: false, times: 1 }
    await w.question(true)
    await w.until(() => w.state.tried.length === 1, 'the card to be tried')
    w.state.sends = { how: '429', stores: false, times: Infinity }
    await w.minutesUntil(() => w.state.tried.length === 2, 'the notice to be tried')
    w.answeredInTheWindow()
    w.state.sends = null
    await w.minutes(5)
    assert.deepEqual([w.state.tried.length, w.cards().length, w.notices().length], [2, 0, 0], w.tail())
  }))

  test('the screen can be read again while the daemon asks whether the server answers: the card, and no notice that there is none', OPTS, play(async (w) => {
    let asked = false
    w.state.onReach = async () => {
      w.state.onReach = null
      await w.question(true)
      asked = true
    }
    await w.question(false)
    await w.minutesUntil(() => asked, 'the daemon to ask')
    await w.until(() => w.cards().length === 1, 'the card')
    await w.minutes(3)
    assert.deepEqual([w.cards().length, w.notices().length, w.state.tried.length], [1, 0, 1], w.tail())
  }))
})
