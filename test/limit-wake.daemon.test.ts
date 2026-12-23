/**
 * THE 21 DEC 2026 SWAP, END TO END AGAINST A REAL DAEMON.
 *
 * What happened. An agent hit its weekly limit; its owner's next messages were each taken in and refused. The
 * owner then signed the computer's Claude Code in to another account. Two things kept the agent down:
 *
 *   1. Nothing gave the session a turn. It sat idle at its prompt (no limit screen, so no key to press) until
 *      its owner wrote again five and a half minutes later.
 *   2. The one card that would have woken it, the server's own notice 31 s after the sign in, waited the full
 *      five minutes of the quiet turn hold: the owner's last turn had ended on the usage limit, Claude Code
 *      runs no Stop hook for a turn that fails at the API, so the daemon still took that turn for running.
 *
 * Here the daemon is the real one (server.ts under bun, real stdio, a loopback server, the real hook forwarder
 * and private turn hook, a real transcript and a real account file). Messages reach it on its poll, the lane
 * every install has, so this file needs no socket server. Only the CLI is played: a card that reaches it is
 * submitted as a prompt by writing the hook lines the CLI would, and the limit is the CLI's own record appended
 * to the transcript, with no Stop after it. No screen is read and no key is sent anywhere: the wake is a card
 * on the daemon's own channel, the same on Windows, macOS and Linux.
 *
 * The story then goes one step on, to what a code review found: the owner signs out to change the account once
 * more and writes meanwhile. Claude Code answers "Not logged in" by itself, again with no Stop hook, so the
 * owner's turn would stay open and the wake for the next login would wait outside it for five minutes.
 *
 * The daemon looks every 30 s, so the story waits for four real sweeps (two minutes or so).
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
import { renderChannel } from './helpers/private-turn-host.ts'

type Card = { content: string; meta: Record<string, string> }

/** One sweep of the daemon's limit look, and a little more. */
const ONE_SWEEP_MS = 45_000
const OWNER_WORDS = 'Is the report ready?'
const NOTICE_WORDS = 'Claude usage limit: restart on the new login'
/** The CLI's own words on 21 Dec. */
const LIMIT_TEXT = "You've hit your weekly limit · resets Dec 25, 11pm (Asia/Dubai)"

/** Invented logins, as Claude Code keeps the signed in account in its `.claude.json`. */
const LOGINS = [
  { accountUuid: '11111111-1111-4111-8111-111111111111', emailAddress: 'first@example.test', organizationUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
  { accountUuid: '22222222-2222-4222-8222-222222222222', emailAddress: 'second@example.test', organizationUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
  { accountUuid: '33333333-3333-4333-8333-333333333333', emailAddress: 'third@example.test', organizationUuid: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
]

/** The CLI's record of a turn refused at the usage limit (the 2.1.335 envelope of test/stuck-limit.test.ts). */
function limitRecord(session: string, at: number): string {
  const resetsAt = Math.round((at + 4 * 86_400_000) / 1000)
  return JSON.stringify({
    parentUuid: 'p-0001',
    isSidechain: false,
    type: 'assistant',
    uuid: `l-${at}`,
    timestamp: new Date(at).toISOString(),
    message: {
      model: '<synthetic>',
      role: 'assistant',
      stop_reason: 'stop_sequence',
      type: 'message',
      usage: { input_tokens: 0, output_tokens: 0 },
      content: [{ type: 'text', text: LIMIT_TEXT }],
    },
    requestId: 'req_neutral',
    apiError: 'usage_limit_reached',
    apiErrorParams: { rate_limit_info: { status: 'rejected', resetsAt, rateLimitType: 'seven_day' }, plan_limit_line: LIMIT_TEXT },
    quotaLimits: { status: 'rejected', resetsAt, rateLimitType: 'seven_day' },
    error: 'rate_limit',
    isApiErrorMessage: true,
    apiErrorStatus: 429,
    apiErrorType: 'rate_limit_error',
    version: '2.1.335',
    sessionId: session,
  })
}

/** The CLI's record of a prompt it answered by itself because nobody is signed in (measured on 2.1.353). */
function signedOutRecord(session: string, at: number): string {
  return JSON.stringify({
    parentUuid: 'p-0002',
    isSidechain: false,
    type: 'assistant',
    uuid: `f-${at}`,
    timestamp: new Date(at).toISOString(),
    message: {
      model: '<synthetic>',
      role: 'assistant',
      stop_reason: 'stop_sequence',
      type: 'message',
      usage: { input_tokens: 0, output_tokens: 0 },
      content: [{ type: 'text', text: 'Not logged in · Please run /login' }],
    },
    apiError: 'no_credential',
    error: 'authentication_failed',
    isApiErrorMessage: true,
    version: '2.1.353',
    sessionId: session,
  })
}

/** A real daemon for one agent, signed in to the first login, with its CLI played by the test. */
async function startAgent(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'limit-wake-')))
  const home = join(root, 'home'), folder = join(root, 'work')
  const assistantId = randomInt(1, 1000000), chatId = randomInt(1, 1000000)
  const owner = 'user_' + randomUUID()
  /** The chat's rows as the server stores them; the daemon's poll reads the ones above its cursor. */
  const rows: Array<Record<string, unknown> & { id: number }> = []
  const http = createServer((req, res) => {
    req.resume()
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname
    // No socket here: the daemon's live connection stays down and its poll carries every message.
    if (path.startsWith('/socket.io')) {
      res.writeHead(404)
      res.end()
      return
    }
    const after = Number(url.searchParams.get('afterId') ?? 0)
    const data = path.endsWith('/peers/inbox') ? { chats: [{ id: chatId, assistantId, kind: 'main', userId: owner }] }
      : path.endsWith(`/chats/${chatId}/messages`)
        ? { messages: rows.filter((row) => row.id > after).map((message) => ({ message, messageFiles: [], messageOptions: [] })) }
      : path.endsWith('/messages') ? { messages: [] }
      : path.endsWith('/meetings') ? []
      // The server's switch for the quiet turn hold: on, as on the real server on 21 Dec.
      : path.endsWith('/integrations/capabilities') ? { quietTurn: true }
      : {}
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(data))
  })
  const client = new Client({ name: 'limit-wake-test', version: '1' }, { capabilities: {} })
  let log = ''
  t.after(async () => {
    // What the daemon itself said about the stop and the hold, for whoever reads a red run.
    for (const line of log.split('\n')) if (/Usage limit stop|quiet turn: a channel card/.test(line)) t.diagnostic(line.trim())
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
  const claudeHome = join(home, '.claude')
  mkdirSync(claudeHome, { recursive: true })
  /** Sign this computer's Claude Code in: the CLI rewrites its account file, and nothing else is touched. */
  const signIn = (login: (typeof LOGINS)[number]) => writeFileSync(join(claudeHome, '.claude.json'), JSON.stringify({ numStartups: 3, oauthAccount: login }))
  signIn(LOGINS[0])
  /** Sign it out: the CLI's account file names nobody. */
  const signOut = () => writeFileSync(join(claudeHome, '.claude.json'), JSON.stringify({ numStartups: 3 }))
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
  await until(() => log.includes('startup complete: polling armed'), 40_000, 'the daemon did not start')

  const session = randomUUID()
  const project = new SessionTranscriptBinder(folder, { claudeHome }).projectDirectory
  mkdirSync(project, { recursive: true })
  const transcript = join(project, session + '.jsonl')
  writeFileSync(transcript, '')
  const hookEnv = { BGOS_PLUGIN_STATE_DIR: join(home, '.bgos-plugin-state'), CLAUDE_PROJECT_DIR: folder }
  let messageId = randomInt(1, 1000000)
  const having = (words: string) => cards.filter((card) => String(card.content).includes(words))
  const count = (words: string) => log.split(words).length - 1
  /** The CLI submits a card as its next prompt: the private turn hook's boundary, then the forwarder's line. */
  const submit = (card: Card): number => {
    const payload = {
      session_id: session, cwd: folder, transcript_path: transcript, hook_event_name: 'UserPromptSubmit',
      prompt_id: randomUUID(), prompt: renderChannel(card.content, card.meta),
    }
    recordPrivateBoundary(payload, hookEnv)
    const startedAt = Date.now()
    appendEvent(payload, { env: hookEnv, startedAt })
    return startedAt
  }

  return {
    until,
    signIn,
    signOut,
    submit,
    log: () => log,
    /** The cards the session got that carry these words. */
    having,
    /** How many times the daemon's log says these words. */
    count,
    /** The cards with which the daemon gave the session a turn because usage is back. */
    wakes: () => cards.filter((card) => card.meta?.event_type === 'usage_back'),
    /** Whether a turn is in flight, as the daemon publishes it for the Helper (agent-state.json); null if unreadable. */
    turnInFlight(): boolean | null {
      try {
        return JSON.parse(readFileSync(join(home, '.bgos-plugin-state', String(assistantId), 'agent-state.json'), 'utf8')).turnInFlight === true
      } catch {
        return null
      }
    },
    /** The owner writes, the card reaches the CLI and the CLI submits it: the owner's own turn is running. */
    async ownerTurn(): Promise<number> {
      const [reached, admitted] = [having(OWNER_WORDS).length, count('admitted its sender')]
      rows.push({
        id: ++messageId, chatId, sender: 'user', text: OWNER_WORDS, senderUserId: owner, senderAssistantId: null,
        messageType: 'standard', sentDate: new Date().toISOString(),
      })
      await until(() => having(OWNER_WORDS).length === reached + 1, 30_000, 'the owner\'s message did not reach the session')
      const startedAt = submit(having(OWNER_WORDS)[reached])
      await until(() => count('admitted its sender') === admitted + 1, 20_000, 'the owner\'s prompt opened no turn')
      return startedAt
    },
    /**
     * The CLI answers the prompt that began at `promptAt` by itself, because nobody is signed in: one record in the
     * transcript, a millisecond after the prompt, and no Stop hook.
     */
    answeredSignedOut(promptAt: number) {
      appendFileSync(transcript, signedOutRecord(session, promptAt + 1) + '\n')
    },
    /**
     * The CLI refuses the prompt that began at `promptAt` at the usage limit: one record in the transcript, a
     * millisecond after the prompt, and no Stop hook. Resolves once a sweep of the daemon has seen that record.
     */
    async refusedAtLimit(promptAt: number) {
      const seen = count('Usage limit stop held')
      appendFileSync(transcript, limitRecord(session, promptAt + 1) + '\n')
      await until(() => count('Usage limit stop held') > seen, ONE_SWEEP_MS, 'the daemon did not see the usage limit stop')
    },
    /** A card that is nobody's own turn: the server's notice about the limit, as on 21 Dec. */
    serverNotice(mark: string) {
      rows.push({
        id: ++messageId, chatId, sender: 'system', text: `${NOTICE_WORDS} (${mark})`, senderUserId: null, senderAssistantId: null,
        messageType: 'event', sentDate: new Date().toISOString(),
        eventMeta: { source: 'agent-health', title: NOTICE_WORDS, payload: { restartOffered: true, agentCopy: true, notice: 'shared_login_down' } },
      })
    },
  }
}

test('21 Dec end to end: the owner\'s turn is refused at the usage limit, then the Claude login changes', { timeout: 240_000 }, async (t) => {
  const agent = await startAgent(t)
  const promptAt = await agent.ownerTurn()
  assert.match(agent.log(), /quiet turn: the server says on/, 'the quiet turn hold is on in this daemon')
  await agent.until(() => agent.turnInFlight() === true, 10_000, 'the owner\'s running turn is not published as in flight')
  // While the owner's turn runs, somebody else's card waits outside it. That is the hold doing its job.
  agent.serverNotice('first')
  await agent.until(() => agent.count('quiet turn: a channel card waits until the owner\'s turn ends') === 1, 20_000, 'the notice was not held during the owner\'s running turn')
  await pause(1_500)
  assert.equal(agent.having(NOTICE_WORDS).length, 0, 'nothing reaches the owner\'s running turn')

  // The CLI refuses that turn at the usage limit and runs no Stop hook for it.
  await agent.refusedAtLimit(promptAt)

  await t.test('the card that waited behind the owner\'s turn is let in when the limit ends that turn, not five minutes later', async () => {
    await agent.until(() => agent.having(NOTICE_WORDS).length === 1, 10_000,
      'the card that waited was not let in when the usage limit ended the owner\'s turn (on 21 Dec it waited the full five minutes)')
  })

  await t.test('a card that arrives after the stop does not wait behind the ended turn', async () => {
    agent.serverNotice('second')
    await agent.until(() => agent.having(NOTICE_WORDS).length === 2, 15_000, 'a card that arrived after the usage limit stop still waited')
    assert.equal(agent.count('quiet turn: a channel card waits until the owner\'s turn ends'), 1, 'only the card sent during the running turn ever waited')
  })

  await t.test('the turn the limit refused no longer reads as in flight', async () => {
    await agent.until(() => agent.turnInFlight() === false, 10_000, 'agent-state.json still says a turn is in flight after the usage limit ended it')
  })

  await t.test('on the login the limit was hit on, nobody is woken', async () => {
    // The sweep that held the stop has already looked at the login: a wake with no proof would be here by now.
    await pause(2_000)
    assert.equal(agent.wakes().length, 0, 'no wake without a new login')
  })

  await t.test('a new login gives the session one turn inside one sweep, and nothing of the login is in the card or the log', async (step) => {
    // The owner signs this computer's Claude Code in to another account. Nobody writes to the agent.
    const swappedAt = Date.now()
    agent.signIn(LOGINS[1])
    await agent.until(() => agent.wakes().length > 0, ONE_SWEEP_MS,
      'nothing gave the session a turn after the login changed (on 21 Dec it sat idle until its owner wrote again)')
    // The wait above is the bound: one sweep and a little more (45 s), well inside the two minutes asked for.
    step.diagnostic(`the session was given a turn ${((Date.now() - swappedAt) / 1000).toFixed(1)} s after the login changed`)
    const [wake] = agent.wakes()
    assert.ok(wake.content.startsWith('[usage-back] '), wake.content)
    for (const login of LOGINS) {
      for (const part of [login.accountUuid, login.organizationUuid, login.emailAddress]) {
        assert.ok(!wake.content.includes(part) && !agent.log().includes(part), 'a login left the daemon')
      }
    }
  })

  await t.test('a wake that meets the limit again is not sent a second time for that login', async () => {
    // The CLI submits the wake card and refuses it too: the second account is out of usage as well.
    const [wake] = agent.wakes()
    assert.ok(wake, 'the session was woken')
    await agent.refusedAtLimit(agent.submit(wake))
    await pause(1_500)
    assert.equal(agent.wakes().length, 1, 'the session is woken once for a new login')
  })

  await t.test('a prompt that dies after the stop for another reason does not keep the next wake waiting', async (step) => {
    // The owner signs out to change the account once more, and writes meanwhile. The CLI submits that prompt and
    // answers it by itself, "Not logged in": no limit record, and no Stop hook either.
    agent.signOut()
    agent.answeredSignedOut(await agent.ownerTurn())
    // The owner signs in to a third account. Nobody writes to the agent.
    const swappedAt = Date.now()
    agent.signIn(LOGINS[2])
    await agent.until(() => agent.wakes().length === 2, ONE_SWEEP_MS,
      'the wake for the new login did not reach the session inside one sweep: it waited behind a turn that had died')
    step.diagnostic(`the session was given a turn ${((Date.now() - swappedAt) / 1000).toFixed(1)} s after the login changed`)
    // The daemon's own account of why: it ended the turn that had died, and said so, before it sent the wake. Its
    // log comes in order, so once that line is here a card that waited before it would be in the log as well.
    await agent.until(() => agent.count('Usage limit stop: a turn that failed after it is over too') === 1, 10_000,
      'the daemon did not say that it ended the turn that had died')
    assert.equal(agent.count('quiet turn: a channel card waits until the owner\'s turn ends'), 1, 'no card waited behind the dead turn')
    await agent.until(() => agent.turnInFlight() === false, 10_000, 'agent-state.json still says the dead turn is in flight')
  })
})
