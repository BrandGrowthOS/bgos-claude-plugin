/**
 * A MODEL SERVER THAT IS OFF, END TO END AGAINST A REAL DAEMON (BGOS board row 47c4edd9).
 *
 * server.ts under bun, over real stdio, with a loopback server for the backend, the real hook forwarder's spool
 * and a real transcript. Only the CLI is played: a card that reaches it is submitted as a prompt by writing the
 * hook line and the transcript record the CLI would, and the failure is the CLI's own record (2.1.357) with no
 * Stop after it.
 *
 * What only the real process can show: the daemon starts in the middle of an outage and its FIRST beat already
 * says so, the failed turn is no longer published as in flight, one marked row reaches the chat that asked and
 * then a beat with that turn's own time, and a real answer clears the report. test/model-unreachable.test.ts holds the rules.
 */
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { randomInt, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { appendEvent } from '../bin/hoai-hook.mjs'
import { recordPrivateBoundary } from '../bin/hoai-private-turn-hook.mjs'
import { SessionTranscriptBinder } from '../lib/session-binding.ts'
import { KEYED_ASSISTANT_REFUSAL, threadReplyRefused } from './helpers/keyed-assistant-rule.ts'
import { renderChannel } from './helpers/private-turn-host.ts'

const WORDS = 'Is the report ready?'
const REFUSED = 'API Error: Connection refused \u2014 a firewall or proxy may be blocking it (ECONNREFUSED)'

type Card = { content: string; meta: Record<string, string> }
type Body = Record<string, unknown>

type Recorder = {
  prompted(at: number, content: string): void
  failed(at: number, text?: string): void
  answered(at: number): void
}

/** One daemon in a home of its own, started on the transcript `seed` leaves. */
async function start(t: TestContext, seed: (cli: Recorder, askedCard: string) => void) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'model-off-')))
  const home = join(root, 'home'), folder = join(root, 'work'), claudeHome = join(home, '.claude')
  const assistantId = randomInt(1, 1000000), chatId = randomInt(1, 1000000), owner = 'user_' + randomUUID()
  const session = randomUUID()
  const rows: Array<Body & { id: number }> = []
  const beats: Body[] = []
  const sent: Body[] = []
  /** What reached the server about the outage, in order: an `agent_error` row, or a beat's report. */
  const arrived: string[] = []
  const http = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname
    let raw = ''
    req.on('data', (chunk) => { raw += String(chunk) })
    req.on('end', () => {
      if (path.startsWith('/socket.io')) {
        res.writeHead(404)
        res.end()
        return
      }
      if (req.method === 'POST' && path.endsWith('/integrations/heartbeat')) {
        beats.push(JSON.parse(raw))
        const at = (beats.at(-1)!.lastError as { at?: string } | null | undefined)?.at
        if (at !== undefined && arrived.at(-1) !== at) arrived.push(at)
      }
      if (req.method === 'POST' && path.endsWith('/send-message')) {
        const body = JSON.parse(raw) as Body
        // The server's own rule: a client key needs a proof this daemon does not hold.
        if (body.sender === 'assistant' && threadReplyRefused(req.headers, body)) {
          res.writeHead(403, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ statusCode: 403, message: KEYED_ASSISTANT_REFUSAL }))
          return
        }
        sent.push(body)
        if (sent.at(-1)!.messageType === 'agent_error') arrived.push('row')
      }
      const after = Number(url.searchParams.get('afterId') ?? 0)
      const data = path.endsWith('/peers/inbox') ? { chats: [{ id: chatId, assistantId, kind: 'main', userId: owner }] }
        : path.endsWith(`/chats/${chatId}/messages`)
          ? { messages: rows.filter((row) => row.id > after).map((message) => ({ message, messageFiles: [], messageOptions: [] })) }
        : path.endsWith('/messages') ? { messages: [] }
        : path.endsWith('/meetings') ? []
        : {}
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(data))
    })
  })
  const client = new Client({ name: 'model-off-test', version: '1' }, { capabilities: {} })
  let log = ''
  t.after(async () => {
    for (const line of log.split('\n')) if (/Model server:/.test(line)) t.diagnostic(line.trim())
    try { await client.close() } finally {
      await new Promise<void>((done) => { http.close(() => done()); http.closeAllConnections() })
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })
  await new Promise<void>((ok) => http.listen(0, '127.0.0.1', ok))
  const address = http.address()
  assert.ok(address && typeof address !== 'string')

  const dir = join(home, '.bgos-agent')
  mkdirSync(dir, { recursive: true })
  mkdirSync(folder)
  writeFileSync(join(dir, 'credentials-' + assistantId + '.json'), JSON.stringify({
    backendUrl: 'http://127.0.0.1:' + address.port + '/api/v1', pairingToken: randomUUID(), pairingId: randomInt(1, 1000000),
    userId: owner, assistantId, homeDir: folder, homeSource: 'pairing',
  }))
  writeFileSync(join(folder, '.bgos-agent-id'), String(assistantId))

  // The transcript as the CLI writes it.
  const project = new SessionTranscriptBinder(folder, { claudeHome }).projectDirectory
  mkdirSync(project, { recursive: true })
  const transcript = join(project, session + '.jsonl')
  let turnIndex = 0
  const record = (at: number, entry: Body) => appendFileSync(transcript, JSON.stringify({
    isSidechain: false, uuid: randomUUID(), timestamp: new Date(at).toISOString(), sessionId: session, version: '2.1.357', ...entry,
  }) + '\n')
  const prompted = (at: number, content: string) => record(at, {
    type: 'user', isMeta: true, promptId: randomUUID(), origin: { kind: 'channel', server: 'plugin:hoai:bgos' }, promptSource: 'system',
    turnPosition: { promptIndex: 0, turnIndex: ++turnIndex }, message: { role: 'user', content },
  })
  const failed = (at: number, text = REFUSED) => record(at, {
    type: 'assistant', isApiErrorMessage: true, error: 'server_error', apiError: 'connection_failed',
    apiErrorParams: { connection: 'network', connection_code: 'ECONNREFUSED' },
    message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text }] },
  })
  const answered = (at: number) => record(at, {
    type: 'assistant', message: { model: 'claude-opus-5-6', role: 'assistant', content: [{ type: 'text', text: 'Yes.' }] },
  })
  const askedCard = renderChannel(WORDS, { chat_id: String(chatId), message_id: '1', assistant_id: String(assistantId) })
  seed({ prompted, failed, answered }, askedCard)

  const bun = spawnSync('bun', ['-p', 'process.execPath'], { encoding: 'utf8' }).stdout?.trim()
  assert.ok(bun, 'bun runs the daemon')
  const transport = new StdioClientTransport({
    command: bun, args: [resolve(import.meta.dirname, '../server.ts')], cwd: folder, stderr: 'pipe',
    env: {
      PATH: [dirname(bun), dirname(process.execPath)].join(delimiter), HOME: home, USERPROFILE: home,
      APPDATA: home, LOCALAPPDATA: home, TMPDIR: root, TMP: root, TEMP: root,
      CLAUDE_PLUGIN_ROOT: resolve(import.meta.dirname, '..'), CLAUDE_CONFIG_DIR: claudeHome,
      CLAUDE_CODE_EXECPATH: join(root, 'absent'), BGOS_LAUNCH_CWD: folder, CLAUDE_PROJECT_DIR: folder,
      BGOS_AUTO_UPDATE: 'disabled', HOAI_BROWSER_HOST: 'off', BGOS_BOOT_HELLO: 'off',
    },
  })
  transport.stderr?.on('data', (chunk) => { log += String(chunk) })
  const cards: Card[] = []
  client.fallbackNotificationHandler = async (n) => {
    if (n.method === 'notifications/claude/channel') cards.push(n.params as Card)
  }
  await client.connect(transport)
  await client.listTools()
  const until = async (done: () => boolean, ms: number, why: string) => {
    const deadline = Date.now() + ms
    while (!done() && Date.now() < deadline) await pause(50)
    assert.ok(done(), why)
  }
  const fullBeats = () => beats.filter((beat) => beat.daemonVersion !== undefined)
  const errorOf = (beat: Body | undefined) => beat?.lastError as { code: string; message: string; at: string } | null | undefined
  const turnInFlight = (): boolean | null => {
    try {
      return JSON.parse(readFileSync(join(home, '.bgos-plugin-state', String(assistantId), 'agent-state.json'), 'utf8')).turnInFlight === true
    } catch {
      return null
    }
  }

  const errorRows = () => sent.filter((body) => body.messageType === 'agent_error')
  await until(() => fullBeats().length > 0, 40_000, 'the daemon sent no beat')
  const firstReport = errorOf(fullBeats()[0])
  await until(() => log.includes('startup complete: polling armed'), 40_000, 'the daemon did not start')
  return {
    home, folder, session, transcript, chatId, owner, rows, cards, arrived, askedCard, firstReport,
    prompted, failed, answered, until, errorRows, turnInFlight,
    lastReport: () => errorOf(fullBeats().at(-1)),
  }
}

test('a daemon that starts while the model server is off says so on its first beat, ends the next failed turn, and clears on an answer', { timeout: 240_000 }, async (t) => {
  // An outage half an hour old, that this daemon has never seen.
  const began = Date.now() - 30 * 60_000
  const {
    home, folder, session, transcript, chatId, owner, rows, cards, arrived, firstReport,
    prompted, failed, answered, until, errorRows, turnInFlight, lastReport,
  } = await start(t, (cli, askedCard) => {
    cli.prompted(began - 5_000, askedCard)
    cli.failed(began)
  })
  assert.deepEqual(firstReport, { code: 'model_unreachable', message: REFUSED, at: new Date(began).toISOString() })

  // The owner writes, the CLI submits the card, and the request fails: a record, and no Stop hook.
  rows.push({
    id: randomInt(1, 1000000), chatId, sender: 'user', text: WORDS, senderUserId: owner, senderAssistantId: null,
    messageType: 'standard', sentDate: new Date().toISOString(),
  })
  await until(() => cards.some((card) => card.content.includes(WORDS)), 30_000, 'the message did not reach the session')
  const card = cards.find((one) => one.content.includes(WORDS))!
  const hookEnv = { BGOS_PLUGIN_STATE_DIR: join(home, '.bgos-plugin-state'), CLAUDE_PROJECT_DIR: folder }
  const payload = {
    session_id: session, cwd: folder, transcript_path: transcript, hook_event_name: 'UserPromptSubmit',
    prompt_id: randomUUID(), prompt: renderChannel(card.content, card.meta),
  }
  recordPrivateBoundary(payload, hookEnv)
  appendEvent(payload, { env: hookEnv, startedAt: Date.now() })
  prompted(Date.now(), payload.prompt)
  await until(() => turnInFlight() === true, 20_000, 'the running turn is not published as in flight')
  const failedAt = Date.now()
  failed(failedAt)

  await until(() => errorRows().length > 0, 25_000, 'the chat that asked was told nothing')
  const [row] = errorRows()
  assert.equal(row!.chatId, chatId)
  assert.equal(row!.postedBy, 'connection')
  assert.equal(row!.sender, 'assistant')
  await until(() => turnInFlight() === false, 10_000, 'agent-state.json still says the failed turn is in flight')

  // The same outage, so the code did not change: the server knows the next failed turn by its time (PR #8309),
  // and must find the row in the chat when it hears of it.
  await until(() => lastReport()?.at === new Date(failedAt).toISOString(), 10_000, 'the next failed turn was not reported at once')
  assert.deepEqual(arrived, [new Date(began).toISOString(), 'row', new Date(failedAt).toISOString()])

  // The server is back: one real answer.
  answered(Date.now())
  await until(() => lastReport() === null, 25_000, 'the report was not cleared')
  assert.equal(errorRows().length, 1, 'one row for one failed turn, and none for the half hour old one')
})

test('a daemon that starts a few minutes after an outage that is over tells nobody of it', { timeout: 240_000 }, async (t) => {
  const { chatId, firstReport, askedCard, prompted, failed, until, errorRows } = await start(t, (cli, card) => {
    cli.prompted(Date.now() - 305_000, card)
    cli.failed(Date.now() - 300_000)
    cli.prompted(Date.now() - 245_000, card)
    cli.answered(Date.now() - 240_000)
  })
  assert.equal(firstReport, null)
  // Rows go out oldest first, so once the next failure's row is here, the old one's would be too.
  prompted(Date.now(), askedCard)
  failed(Date.now(), REFUSED.replace('ECONNREFUSED', 'ECONNRESET'))
  await until(() => errorRows().some((row) => String(row.text).includes('ECONNRESET')), 25_000, 'the new failure was not told')
  assert.deepEqual(errorRows().map((row) => [row.chatId, /\((\w+)\)/.exec(String(row.text))?.[1]]), [[chatId, 'ECONNRESET']])
})
