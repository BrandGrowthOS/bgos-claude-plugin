/**
 * A slow pairing answer never cuts off a working agent without a word.
 *
 * The exchange spends the one time code and moves the agent to the new
 * pairing on the server. When its answer is late or lost, the old token on
 * this computer is already dead, so "check your internet connection and try
 * again" was wrong twice: the connection works, and the same code does not.
 *
 * The rules here: the exchange gets the longest limit the 170 seconds of a
 * pairing allow; an exchange that may have worked is told as such; one that
 * was never sent keeps the old words; and the sum of every wait, the Windows
 * access list checks included, stays inside those 170 seconds.
 *
 * Made up values only. No em or en dashes in this file.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as pairing from '../bin/bgos-pair.mjs'
import { classifyExchangeResponse, main, PAIR_EXIT_CODES } from '../bin/bgos-pair.mjs'
import * as vault from '../lib/vault-host.mjs'
import { PAIR_TIMEOUT_MS, PROGRESS_MAX_MESSAGE } from '../lib/watcher-core.mjs'

const AGENT = 5
const PAIRING = 284
const OWN = 283
const TOKEN = 'pairing_token_made_up'
const BACKEND = 'https://rig.test'
const API = `${BACKEND}/api/v1`

type Hooks = { after: (fn: () => unknown) => void }

async function tempHome(t: Hooks) {
  const home = await mkdtemp(join(tmpdir(), 'lost-answer-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await mkdir(join(home, 'agents', 'juno'), { recursive: true })
  return home
}

/** One pairing run, its lines kept apart: `errors` is what the Helper reads the reason from. */
async function pair(home: string, backend: string, { pinned = true, ...opts }: { pinned?: boolean, [name: string]: unknown } = {}) {
  const output: string[] = []
  const errors: string[] = []
  const { log, error } = console
  console.log = (...values: unknown[]) => { output.push(values.join(' ')) }
  console.error = (...values: unknown[]) => { output.push(values.join(' ')); errors.push(values.join(' ')) }
  try {
    const code = await main(['BGOS-6MPJ-8S', ...(pinned ? ['--assistant-id', String(AGENT)] : []), '--backend', backend, '--no-plugin-update'], {
      env: {}, home, cwd: join(home, 'agents', 'juno'), isInteractive: () => false, ...opts,
    })
    return { code, output: output.join('\n'), errors }
  } finally {
    console.log = log
    console.error = error
  }
}

/** What the Helper keeps of the error output: the first line, cut (lib/watcher-core.mjs). */
const inHelper = (errors: string[]) => `pair_exit_1:${errors[0]}`.slice(0, PROGRESS_MAX_MESSAGE - 3)

const IN_DOUBT = [/code may already be used/, /agent may be offline until it is paired again/, /fresh code in HOAI and run the same line/]

function assertInDoubt({ code, output, errors }: { code: number, output: string, errors: string[] }) {
  assert.notEqual(code, PAIR_EXIT_CODES.DONE, output)
  assert.notEqual(code, PAIR_EXIT_CODES.PIN_REQUIRED, 'the Helper reads 3 as paired')
  for (const words of IN_DOUBT) assert.match(output, words)
  // The Helper shows only the first line of the error output, so that one has to say it.
  assert.match(inHelper(errors), IN_DOUBT[0])
  assert.match(inHelper(errors), IN_DOUBT[1])
  assert.doesNotMatch(output, /internet connection|could not reach the backend|try again|was not made/)
}

/** A real HTTP server whose exchange is answered by `exchange`. */
async function loopback(t: Hooks, exchange: (req: IncomingMessage, res: ServerResponse) => void) {
  const http = createServer((req, res) => {
    req.resume()
    req.on('end', () => exchange(req, res))
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  t.after(() => { http.closeAllConnections(); http.close() })
  const address = http.address()
  assert.ok(address && typeof address === 'object')
  return `http://127.0.0.1:${address.port}`
}

const PAIRED_BODY = JSON.stringify({ pairing_token: TOKEN, pairing_id: PAIRING, user_id: 'user_fixture' })

for (const [name, exchange] of [
  ['an answer that never comes', () => {}],
  ['an answer whose body stops', (_req, res) => {
    res.writeHead(201, { 'content-type': 'application/json', 'content-length': PAIRED_BODY.length })
    res.write(PAIRED_BODY.slice(0, 20))
  }],
  ['an answer whose body is cut off', (_req, res) => {
    res.writeHead(201, { 'content-type': 'application/json', 'content-length': PAIRED_BODY.length })
    res.write(PAIRED_BODY.slice(0, 20), () => setTimeout(() => res.destroy(), 20))
  }],
  ['a connection that ends after the code was sent', (req) => { req.socket.destroy() }],
  ['a gateway that gave up waiting (504)', (_req, res) => { res.writeHead(504).end('<html>made up page</html>') }],
  ['a gateway that stopped waiting for the request (408)', (_req, res) => { res.writeHead(408).end('<html>made up page</html>') }],
  ['a server that fails (500)', (_req, res) => { res.writeHead(500).end('{"statusCode":500,"message":"Internal server error"}') }],
  ['a page that is not JSON (200)', (_req, res) => { res.writeHead(200).end('<html>made up page</html>') }],
  ['a success that names no pairing (201)', (_req, res) => { res.writeHead(201).end('{}') }],
] as Array<[string, (req: IncomingMessage, res: ServerResponse) => void]>) {
  test(`${name}: pairing says the code may be used and the agent offline, never to check the internet`, async (t) => {
    const backend = await loopback(t, exchange)
    assertInDoubt(await pair(await tempHome(t), backend, { requestTimeoutMs: 1_000 }))
  })
}

test('a connection refused before anything was sent keeps its words', async (t) => {
  const http = createServer()
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  const address = http.address()
  assert.ok(address && typeof address === 'object')
  await new Promise((done) => http.close(done))
  const { code, output } = await pair(await tempHome(t), `http://127.0.0.1:${address.port}`)
  assert.equal(code, PAIR_EXIT_CODES.UNEXPECTED_ERROR)
  assert.match(output, /could not reach the backend: \S/)
  assert.match(output, /check this computer's internet connection and try again/)
  for (const words of IN_DOUBT) assert.doesNotMatch(output, words)
})

for (const [name, cause, sent] of [
  ['an unknown name', { code: 'ENOTFOUND', syscall: 'getaddrinfo' }, false],
  ['a name server that does not answer', { code: 'EAI_AGAIN', syscall: 'getaddrinfo' }, false],
  ['no connection in time', { code: 'UND_ERR_CONNECT_TIMEOUT' }, false],
  ['no connection, as the system tells it', { code: 'ETIMEDOUT', syscall: 'connect' }, false],
  ['a certificate that is not trusted', { code: 'SELF_SIGNED_CERT_IN_CHAIN' }, false],
  ['a certificate for another name', { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }, false],
  ['a connection reset', { code: 'ECONNRESET', syscall: 'read' }, true],
  ['a connection that went silent', { code: 'ETIMEDOUT', syscall: 'read' }, true],
  ['a socket that closed', { code: 'UND_ERR_SOCKET' }, true],
  ['something unknown', {}, true],
] as const) {
  test(`${name} is told as ${sent ? 'a code that may be used' : 'a backend that was not reached'}`, async (t) => {
    const fetchImpl = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('made up'), cause) }) }
    const result = await pair(await tempHome(t), BACKEND, { fetchImpl })
    if (sent) return assertInDoubt(result)
    assert.equal(result.code, PAIR_EXIT_CODES.UNEXPECTED_ERROR)
    assert.match(result.output, /could not reach the backend: \S[^]*check this computer's internet connection and try again/)
    assert.doesNotMatch(result.output, IN_DOUBT[0])
  })
}

test('a clear refusal is still told as one', async (t) => {
  const fetchImpl = async () => Response.json({ statusCode: 409, message: 'Pair code already consumed' }, { status: 409 })
  const { code, output } = await pair(await tempHome(t), BACKEND, { fetchImpl })
  assert.equal(code, PAIR_EXIT_CODES.SERVER_REFUSED)
  assert.match(output, /pairing failed: Pair code already consumed/)
  assert.doesNotMatch(output, IN_DOUBT[0])
})

// The server's message reaches the terminal through one filter (the install refusal is tested beside its own rules).

test('the message of a refused exchange is printed without invisible or direction characters, and never with control ones', () => {
  const told = (message: unknown) => classifyExchangeResponse(409, { message }).message
  assert.equal(told('Pair\u200b code\u202e already\u2066 consumed\u{e0041}'), 'Pair code already consumed')
  for (const message of ['\u001b[2Jcleared', 'two\nlines', '\u009b2J', 'a\u2028b', '\u202e\u200b']) assert.equal(told(message), 'HTTP 409')
  assert.equal(told(['code must be a string', 'code is too short']), 'code must be a string,code is too short')
  // The refusal that names this computer's other pairing is long, and it is the one the person has to read.
  const long = `Pairing refused: ${'x'.repeat(400)}. Revoke pairing 283 in BGOS.`
  assert.equal(told(long), long)
})

// ---------------------------------------------------------------------------
// The waits, on a clock the test moves: a step that takes 85 s takes no time.

/**
 * `performance.now` and `Date.now` run on and jump by what each made up step
 * took. Every limit a request gets is recorded with the request it went to.
 */
function movedClock(t: { mock: typeof import('node:test').mock }) {
  let moved = 0
  const perf = performance.now.bind(performance)
  const date = Date.now.bind(Date)
  const limitOf = new WeakMap<AbortSignal, number>()
  t.mock.method(performance, 'now', () => perf() + moved)
  t.mock.method(Date, 'now', () => date() + moved)
  const realTimeout = AbortSignal.timeout.bind(AbortSignal)
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    realTimeout(ms) // it throws on a part of a millisecond, and the time left has one
    const signal = new AbortController().signal
    limitOf.set(signal, ms)
    return signal
  })
  const started = performance.now()
  return {
    move: (ms: number) => { moved += ms },
    elapsed: () => performance.now() - started,
    limit: (init?: RequestInit) => limitOf.get(init!.signal as AbortSignal)!,
  }
}

/** What one request does: take this long and answer, or take its whole limit and give none. */
type Step = number | 'limit' | 'silent'

/** The fake backend of a whole pairing. `steps` is how long each request takes, by the end of its path, in turn. */
function slowBackend(clock: ReturnType<typeof movedClock>, steps: Record<string, Step[]>, { ownPairing = false, unboundAnswers = 0 } = {}) {
  const asked: Array<{ path: string, method: string, limit: number, body: any, at: number }> = []
  let revoked = false
  const answer = (path: string, method: string) => {
    if (path === '/pair-exchange') {
      return ownPairing && !revoked
        ? Response.json({ message: `Pairing refused: Juno (agent ${AGENT}) is already served by live pairing ${OWN} (rig). Revoke pairing ${OWN} in BGOS (or stop that daemon and retry in ~10 minutes) before pairing this machine.` }, { status: 409 })
        : Response.json(JSON.parse(PAIRED_BODY), { status: 201 })
    }
    if (method === 'DELETE') { revoked = true; return new Response(null, { status: 204 }) }
    if (path === '/me' && unboundAnswers-- > 0) return Response.json({ assistants: [] })
    if (path === '/me') return Response.json({ assistants: [{ assistant_id: AGENT, agent_route: 'claude', name: 'Juno' }] })
    if (path.endsWith('/signing-key')) return Response.json({ installed: true })
    return Response.json({})
  }
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input).slice(`${API}/integrations`.length)
    const method = String(init?.method ?? 'GET')
    const limit = clock.limit(init)
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    asked.push({ path, method, limit, body, at: clock.elapsed() })
    const step = steps[path.split('/').at(-1)!]?.shift() ?? 0
    const takes = typeof step === 'number' ? step : limit
    if (step === 'silent' || takes > limit) {
      clock.move(limit)
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    }
    clock.move(takes)
    return answer(path, method)
  }
  return { fetchImpl: fetchImpl as typeof fetch, asked, wasRevoked: () => revoked }
}

async function ownCredentials(home: string) {
  await mkdir(join(home, '.bgos-agent'), { recursive: true })
  await writeFile(join(home, '.bgos-agent', `credentials-${AGENT}.json`), JSON.stringify({
    backendUrl: API, pairingToken: 'first_token', pairingId: OWN, userId: 'user_fixture', assistantId: AGENT, pairedAt: '2026-01-01T00:00:00.000Z',
  }))
}

test('an exchange answered after 16 s, and even after 80 s, still pairs', async (t) => {
  for (const seconds of [16, 80]) {
    const clock = movedClock(t)
    const server = slowBackend(clock, { 'pair-exchange': [seconds * 1000] })
    const { code, output } = await pair(await tempHome(t), BACKEND, { fetchImpl: server.fetchImpl })
    assert.equal(code, PAIR_EXIT_CODES.DONE, output)
    assert.match(output, /this agent has its own signing key on this computer/)
    t.mock.restoreAll()
  }
})

test('the exchange has a limit of its own, longer than any other request', async (t) => {
  const clock = movedClock(t)
  const server = slowBackend(clock, {})
  await pair(await tempHome(t), BACKEND, { fetchImpl: server.fetchImpl })
  const [exchange, ...others] = server.asked
  assert.equal(exchange.path, '/pair-exchange')
  assert.equal(exchange.limit, pairing.PAIR_LIMITS.EXCHANGE_MS)
  assert.ok(exchange.limit >= 80_000, `${exchange.limit} ms`)
  assert.ok(others.length >= 4)
  for (const { path, limit } of others) assert.ok(limit <= pairing.PAIR_LIMITS.REQUEST_MS, `${path} has ${limit} ms`)
})

test('both exchanges of one pairing carry the key, and it is the one that gets installed', async (t) => {
  const home = await tempHome(t)
  await ownCredentials(home)
  const server = slowBackend(movedClock(t), {}, { ownPairing: true })
  const { code, output } = await pair(home, BACKEND, { fetchImpl: server.fetchImpl })
  assert.equal(code, PAIR_EXIT_CODES.DONE, output)
  const keys = server.asked.filter((r) => r.path === '/pair-exchange').map((r) => r.body.signing_public_key)
  assert.equal(keys.length, 2)
  assert.match(keys[0], /^[A-Za-z0-9_-]{59}$/)
  assert.equal(keys[1], keys[0], 'the exchange after replacing this computer\'s own pairing carries it too')
  assert.equal(server.asked.find((r) => r.path.endsWith('/signing-key'))?.body.signing_public_key, keys[0])
})

test('a refusal that took 16 s still gets its second exchange, and the agent is paired', async (t) => {
  const home = await tempHome(t)
  await ownCredentials(home)
  const server = slowBackend(movedClock(t), { 'pair-exchange': [16_000, 16_000] }, { ownPairing: true })
  const { code, output } = await pair(home, BACKEND, { fetchImpl: server.fetchImpl })
  assert.equal(code, PAIR_EXIT_CODES.DONE, output)
  const limits = server.asked.filter((r) => r.path === '/pair-exchange').map((r) => r.limit)
  assert.equal(limits.length, 2)
  assert.ok(limits[1] >= 70_000 && limits[1] < 74_000, `${limits[1]} ms for the second`)
})

test('a second exchange that never answers is told as in doubt too, never as "the new one was not made"', async (t) => {
  const home = await tempHome(t)
  await ownCredentials(home)
  const server = slowBackend(movedClock(t), { 'pair-exchange': [0, 'silent'] }, { ownPairing: true })
  const result = await pair(home, BACKEND, { fetchImpl: server.fetchImpl })
  assertInDoubt(result)
  assert.match(result.output, new RegExp(`pairing ${OWN} is this computer's own pairing`))
})

test('this computer\'s own pairing is not revoked when no time is left to use the code again', async (t) => {
  const home = await tempHome(t)
  await ownCredentials(home)
  const server = slowBackend(movedClock(t), { 'pair-exchange': ['limit'] }, { ownPairing: true })
  const { code, output } = await pair(home, BACKEND, { fetchImpl: server.fetchImpl })
  assert.equal(code, PAIR_EXIT_CODES.SERVER_REFUSED, output)
  assert.equal(server.wasRevoked(), false, 'the agent keeps working on the pairing it has')
  assert.match(output, /already served by live pairing 283/)
})

// What the owner is told when the agent was seen in the last 10 minutes.

/** The first error line, which is all the Helper shows: the pairing in the way, and that the code is still good. */
const SAME_CODE = /end that one in HOAI and run the same line again: the same code still works/

test('a refusal over this computer\'s own pairing says that it is its own, and that the same code still works', async (t) => {
  const home = await tempHome(t)
  await ownCredentials(home)
  const server = slowBackend(movedClock(t), { 'pair-exchange': ['limit'] }, { ownPairing: true })
  const { errors } = await pair(home, BACKEND, { fetchImpl: server.fetchImpl })
  assert.match(inHelper(errors), /pairing failed: this agent already has pairing 283, which is this computer's own\./)
  assert.match(inHelper(errors), SAME_CODE)
  assert.match(errors[0], /HOAI said: Pairing refused: .*live pairing 283/)
})

test('a refusal over another computer\'s pairing is not called this computer\'s own', async (t) => {
  const server = slowBackend(movedClock(t), {}, { ownPairing: true })
  const { code, output } = await pair(await tempHome(t), BACKEND, { fetchImpl: server.fetchImpl })
  assert.equal(code, PAIR_EXIT_CODES.SERVER_REFUSED)
  assert.match(output, /already served by live pairing 283/)
  assert.doesNotMatch(output, /this computer's own/)
})

test('a refusal with HTTP 409 and no words says the same next step, but not once the earlier pairing is gone', async (t) => {
  const lost = await pair(await tempHome(t), BACKEND, { fetchImpl: async () => new Response('{"statusCode":409,"mess', { status: 409 }) })
  assert.equal(lost.code, PAIR_EXIT_CODES.SERVER_REFUSED)
  assert.match(inHelper(lost.errors), /pairing failed: HTTP 409/)
  assert.match(inHelper(lost.errors), SAME_CODE)
  assert.doesNotMatch(lost.output, IN_DOUBT[0])

  const home = await tempHome(t)
  await ownCredentials(home)
  const server = slowBackend(movedClock(t), {}, { ownPairing: true })
  const { errors } = await pair(home, BACKEND, { fetchImpl: async (input: string, init?: RequestInit) =>
    server.wasRevoked() && input.endsWith('/pair-exchange') ? new Response('', { status: 409 }) : server.fetchImpl(input, init) })
  assert.match(errors[0], /earlier pairing 283 is revoked, and the new one was not made/)
  assert.doesNotMatch(errors.join('\n'), /same code still works|this computer's own/)
})

// After the exchange the code is used and the old token is dead, whatever fails next.

const answers = (me: unknown, later: () => Response = () => Response.json({})) => async (input: string | URL | Request) => {
  const url = String(input)
  if (url.endsWith('/pair-exchange')) return Response.json(JSON.parse(PAIRED_BODY), { status: 201 })
  return url.endsWith('/integrations/me') && me ? Response.json({ assistants: me }) : later()
}
const noAnswer = () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError') }

for (const [name, says, opts, before] of [
  ['no later request is answered', /HOAI did not answer/, { fetchImpl: answers(null, noAnswer) }],
  ['the agent never appears', /agent 5 did not appear/, { fetchImpl: answers([]) }],
  ['the code was made for another agent', /asked to pair agent 5, but this pairing is for agent 7/,
    { fetchImpl: answers([{ assistant_id: 7, agent_route: 'claude', name: 'Fern' }]) }],
  ['several agents are bound and none was named', /several agents/,
    { pinned: false, fetchImpl: answers([{ assistant_id: 7, agent_route: 'claude', name: 'Fern' }, { assistant_id: 8, agent_route: 'claude', name: 'Moss' }]) }],
  ['the credentials file cannot be written', /could not be saved on this computer/,
    { fetchImpl: answers([{ assistant_id: AGENT, agent_route: 'claude', name: 'Juno' }]) },
    (home: string) => mkdir(join(home, '.bgos-agent', `credentials-${AGENT}.json`), { recursive: true })],
  ['another agent\'s credentials are in the way', /could not be saved on this computer/,
    { pinned: false, fetchImpl: answers([]) },
    async (home: string) => {
      await mkdir(join(home, '.bgos-agent'), { recursive: true })
      await writeFile(join(home, '.bgos-agent', 'credentials.json'), JSON.stringify({ pairingToken: 'other_token', assistantId: 872 }))
    }],
] as Array<[string, RegExp, { pinned?: boolean, fetchImpl: unknown }, ((home: string) => Promise<unknown>)?]>) {
  test(`after the code was exchanged and ${name}: the first error line says the code may be used, and nothing says rerun`, async (t) => {
    const home = await tempHome(t)
    await before?.(home)
    const result = await pair(home, BACKEND, { bindTimeoutMs: 40, ...opts })
    assert.equal(result.code, PAIR_EXIT_CODES.UNEXPECTED_ERROR, result.output)
    assertInDoubt(result)
    assert.match(result.errors[0], says)
    if (/could not be saved/.test(says.source)) assert.match(result.errors[1], /the reason: \S.*credentials.*\. Put that right, then get a fresh code/)
    assert.doesNotMatch(result.output, /nothing was written|\bre-?run\b|same code/i)
  })
}

test('the names in the list of agents are printed without control, invisible or direction characters', async (t) => {
  const { errors } = await pair(await tempHome(t), BACKEND, { pinned: false, fetchImpl: answers([
    { assistant_id: 7, agent_route: 'claude', name: '\u001b[2JFe\u200brn\r\nMoss' },
    { assistant_id: 8, agent_route: 'cla\u202eude', name: { made: 'up' } },
    { assistant_id: '9\u001b[1m', agent_route: 'claude', name: '' },
  ]) })
  const list = errors.filter((line) => line.includes('--assistant-id ') && !line.includes('<id>'))
  assert.equal(list.length, 3, errors.join('\n'))
  for (const line of errors) assert.doesNotMatch(line, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u)
  assert.match(list[0], /--assistant-id 7 {2}.*Fern Moss$/)
  assert.match(list[1], /--assistant-id 8 {2}claude$/)
})

test('an agent that appears in the last 10 s of a shortened wait is paired', { timeout: 120_000 }, async (t) => {
  const server = slowBackend(movedClock(t), {
    'pair-exchange': ['limit'], 'agent-catalog': ['silent'], assistants: ['silent'], me: ['silent', 'silent', 2_000.4],
  }, { unboundAnswers: 1 })
  const { code, output } = await pair(await tempHome(t), BACKEND, { fetchImpl: server.fetchImpl })
  assert.equal(code, PAIR_EXIT_CODES.DONE, output)
  const polls = server.asked.filter((r) => r.path === '/me').map((r) => r.limit)
  assert.equal(polls.length, 4)
  assert.ok(polls[3] > 0 && polls[3] < 10_000 && Number.isInteger(polls[3]), `${polls[3]} ms for the last one`)
})

test('after a slow exchange the wait for the agent ends in time for the key step', { timeout: 120_000 }, async (t) => {
  const clock = movedClock(t)
  const server = slowBackend(clock, { 'pair-exchange': ['limit'], 'agent-catalog': ['silent'], assistants: ['silent'], me: Array(20).fill('silent') })
  const { code, output } = await pair(await tempHome(t), BACKEND, { fetchImpl: server.fetchImpl })
  assert.notEqual(code, PAIR_EXIT_CODES.DONE, output)
  const { TOTAL_MS, INSTALL_MS } = pairing.PAIR_LIMITS
  assert.ok(clock.elapsed() <= TOTAL_MS - INSTALL_MS + 3_000, `${Math.round(clock.elapsed())} ms`)
})

const SAFE_ACL = { ownerSid: 'S-1-5-21-1', userSid: 'S-1-5-21-1', protected: true, entries: [{ sid: 'S-1-5-21-1', type: 'Allow', rights: 2032127 }] }

/** Windows access list checks for a pairing, where every PowerShell takes `takes` ms or its whole limit and no answer. */
function slowWindows(clock: ReturnType<typeof movedClock>, takes: number) {
  const starts: number[] = []
  /** When each start would end if it used its whole limit. */
  const ends: number[] = []
  const execFileImpl = (_file: string, _args: string[], options: any, done: (error: unknown, stdout: string) => void) => {
    starts.push(options.timeout)
    ends.push(clock.elapsed() + options.timeout)
    const cutOff = takes > options.timeout
    clock.move(cutOff ? options.timeout : takes)
    setImmediate(() => cutOff
      ? done(Object.assign(new Error('timed out'), { killed: true }), '')
      : done(null, String(options.env.HOAI_VAULT_ACL_PATH).split('\n').map(() => JSON.stringify(SAFE_ACL)).join('\r\n')))
  }
  return { starts, ends, vaultSecurity: (leftMs: () => number) => vault.createWindowsVaultSecurity({ execFileImpl: execFileImpl as any, timeoutMs: leftMs as any }) }
}

test('Windows checks before the exchange get 15 s in all, and those of the key step leave the install its time', async (t) => {
  const home = await tempHome(t)
  await mkdir(join(home, '.bgos-agent', String(AGENT)), { recursive: true })
  await vault.loadOrCreateHostKey(join(home, '.bgos-agent', String(AGENT), 'vault'), AGENT)
  const clock = movedClock(t)
  const server = slowBackend(clock, { 'pair-exchange': ['limit'], 'agent-catalog': ['silent'], assistants: ['silent'] })
  const pc = slowWindows(clock, Infinity)
  let beforeExchange = 0
  const { code, output } = await pair(home, BACKEND, { vaultSecurity: pc.vaultSecurity, fetchImpl: async (input: string, init?: RequestInit) => {
    if (input.endsWith('/pair-exchange')) beforeExchange = pc.ends.length
    return server.fetchImpl(input, init)
  } })
  assert.equal(code, PAIR_EXIT_CODES.DONE, output)
  // 1 s of slack: what this computer itself needs between two looks at the clock.
  const { KEY_READ_MS, TOTAL_MS, INSTALL_MS } = pairing.PAIR_LIMITS
  const [first, keyStep] = [pc.ends.slice(0, beforeExchange), pc.ends.slice(beforeExchange)]
  assert.ok(first.length > 0 && keyStep.length > 0, `${first.length} before and ${keyStep.length} after`)
  assert.equal(KEY_READ_MS, 15_000)
  assert.ok(Math.max(...first) <= KEY_READ_MS + 1_000, `before the exchange until ${first}`)
  assert.ok(server.asked[0].at <= KEY_READ_MS + 1_000, `the exchange was sent after ${server.asked[0].at} ms`)
  assert.ok(INSTALL_MS >= 30_000 && Math.max(...keyStep) <= TOTAL_MS - INSTALL_MS + 1_000, `in the key step until ${keyStep}`)
})

const QUICK = Infinity
for (const [name, steps, opts, windows, says] of [
  ['an exchange that uses its whole limit, then silence until the last poll, with the key lock held',
    { 'pair-exchange': ['limit'], 'agent-catalog': ['silent'], assistants: ['silent'], me: ['silent', 'silent', 'limit'] },
    { lockHeld: true }, null, /another set up of this agent is using them/],
  ['both exchanges as slow as they may be, and an install with no answer',
    { 'pair-exchange': [39_000, 'limit'], 'agent-catalog': ['silent'], assistants: ['silent'], me: ['limit', 'silent', 'limit'], [OWN]: ['limit'], 'signing-key': ['silent', 'silent', 'silent'] },
    { ownPairing: true }, null, /could not confirm that the server installed/],
  ['a Windows PC whose PowerShell never answers, after a slow exchange',
    { 'pair-exchange': ['limit'], 'agent-catalog': ['silent'], assistants: ['silent'] },
    { earlierKey: true }, QUICK, /could not use the agent's key file|could not store/],
  ['a Windows PC whose PowerShell takes 6 s each time, after a slow exchange and with a slow install',
    { 'pair-exchange': ['limit'], 'signing-key': ['limit'] },
    { earlierKey: true }, 6_000, /./],
] as Array<[string, Record<string, Step[]>, { lockHeld?: boolean, ownPairing?: boolean, earlierKey?: boolean }, number | null, RegExp]>) {
  test(`a whole pairing stays inside its 170 s: ${name}`, { timeout: 120_000 }, async (t) => {
    const home = await tempHome(t)
    const dir = join(home, '.bgos-agent', String(AGENT), 'vault')
    if (opts.ownPairing) await ownCredentials(home)
    if (opts.lockHeld || opts.earlierKey) await mkdir(join(home, '.bgos-agent', String(AGENT)), { recursive: true })
    if (opts.lockHeld) {
      await writeFile(`${dir}.setup.lock`, '')
      // The run that holds it is alive and touches it, so it stays fresh on the moved clock too.
      await utimes(`${dir}.setup.lock`, new Date(Date.now() + 600_000), new Date(Date.now() + 600_000))
    }
    if (opts.earlierKey) await vault.loadOrCreateHostKey(dir, AGENT)
    const clock = movedClock(t)
    const server = slowBackend(clock, steps, opts)
    const pc = windows === null ? null : slowWindows(clock, windows)
    const { code, output } = await pair(home, BACKEND, { fetchImpl: server.fetchImpl, ...(pc ? { vaultSecurity: pc.vaultSecurity } : {}) })
    const took = clock.elapsed()
    assert.equal(code, PAIR_EXIT_CODES.DONE, output)
    assert.match(output, says)
    if (pc) assert.ok(pc.starts.length > 0 && pc.starts.every((ms) => ms > 0 && ms <= 30_000), String(pc.starts))
    // 10 s stay for what pairing does on this computer; the test's own real time is in `took` too.
    assert.ok(took <= PAIR_TIMEOUT_MS - 5_000, `${Math.round(took)} ms`)
  })
}
