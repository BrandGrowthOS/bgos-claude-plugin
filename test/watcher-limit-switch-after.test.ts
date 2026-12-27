/**
 * The owner switches the Claude login AFTER an agent hit its usage limit, before the Helper read the login again.
 *
 * THE NIGHT (23 Dec 2026, agent 1040 on Windows). The weekly limit came at 16:55:08.876Z. The sign in to another
 * account finished at 16:55:24.052Z. The Helper's last read from before the limit named the old account and its
 * first read after it the new one, so it wrote down "not known" and waited for a reset five days away, with the
 * limit screen up and messages queued behind it.
 *
 * THE RULE HELD HERE. Two records of Claude Code's own settle the order, on every system:
 *   the transcript's `api-request` line names the account the refused request ran on, as
 *   sha256("<session id>:<account uuid>");
 *   `.claude.json` says when the account signed in now had its profile fetched: at its sign in or later, never before.
 * A refused request that names the account read before the limit, and a sign in later than the limit by a margin:
 * then it was the old account's limit. One of the two alone is not enough: each covers what the other cannot see.
 * A refused request that names the login in use now, signed in before the limit: it is that login's limit, so a later
 * switch counts.
 *
 * Everything is a fake: the disk, the clock, tmux, the Windows helper and the status read. The daemon's own record
 * (lib/limit-wake-record.mjs) is left out but where a test writes it (`daemonSays`): it is another proof.
 *
 * Run: npx tsx --test test/watcher-limit-switch-after.test.ts
 */

import { createHash } from 'node:crypto'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { supervisorFileBody } from '../bin/hoai-core.mjs'
import { agentServiceNamesFor, buildLaunchRecipe } from '../lib/agent-inventory.mjs'
import { accountTokenFrom, createStatusReader, limitOnLoginNow, loginAfterLimit, noteAccountFile, peekAccount, refusedAroundSignIn } from '../lib/claude-account-id.mjs'
import { CONNECT_FAILURE_FILE_NAME, CONNECT_FAILURE_KEY } from '../lib/claude-preseed.mjs'
import { accountAtLimitFrom } from '../lib/limit-screen.mjs'
import { loginTokenOf } from '../lib/limit-wake-record.mjs'
import { LIMIT_WATCH_FILE_NAME, runLimitPass } from '../lib/watcher-limit.mjs'
import { FIXTURE_ORG, seatToken } from './helpers/claude-auth-status.ts'
import { limitScreen } from './helpers/limit-screens.ts'
import { memoryFs } from './helpers/memory-fs.ts'

const SEC = 1000
const MIN = 60 * SEC
const HOUR = 60 * MIN
const at = (time: string) => Date.parse(`2026-12-23T${time}Z`)
const iso = (ms: number) => new Date(ms).toISOString()

// The night, from Claude Code's transcript, its account file, and the Helper's log.
const BEFORE_READ_AT = at('16:52:00.000')
const REQUEST_AT = at('16:55:08.085')
const LIMIT_AT = at('16:55:08.876')
const SIGNED_IN_AT = at('16:55:24.052')
const FIRST_READ_AT = at('16:55:50.000')
const LOOK_AT = at('16:57:00.163')
const RESETS_AT = Date.parse('2026-12-28T10:00:00.000Z')

const SID = '8c1f0000-0000-4000-8000-000000000912'
/** A2: the same person as A, in another organization. */
type Name = 'A' | 'A2' | 'B' | 'C'
const UUID: Record<Name, string> = { A: 'a1111111-1111-4111-8111-111111111111', A2: 'a1111111-1111-4111-8111-111111111111', B: 'b2222222-2222-4222-8222-222222222222', C: 'c3333333-3333-4333-8333-333333333333' }
const emailOf = (name: Name) => `${name[0]!.toLowerCase()}@seats.example.test`
const orgOf = (name: Name) => (name === 'A2' ? '99999999-7f42-4b9a-9c1e-0a7e3b2f6d10' : FIXTURE_ORG)
const tokenOf = (name: Name) => seatToken(name[0]!, orgOf(name))
const byIdOf = (name: Name) => accountTokenFrom(JSON.stringify({ loggedIn: true, accountUuid: UUID[name] }))!
/** What Claude Code writes on a request: the account it runs on, hashed with the session's id. */
const stampOf = (name: Name, sessionId = SID) => createHash('sha256').update(`${sessionId}:${UUID[name]}`).digest('hex')

const requestLine = (atMs: number, name: Name | null, o: { sessionId?: string; account?: unknown } = {}) =>
  JSON.stringify({ type: 'api-request', sessionId: o.sessionId ?? SID, id: 'r', timestamp: iso(atMs), version: '2.1.357', querySource: 'repl_main_thread', ...(name || 'account' in o ? { account: 'account' in o ? o.account : stampOf(name!) } : {}) })
const limitLine = (atMs: number, resetsAtMs = RESETS_AT) =>
  JSON.stringify({
    type: 'assistant', isApiErrorMessage: true, error: 'rate_limit', apiError: 'usage_limit_reached', sessionId: SID, timestamp: iso(atMs),
    apiErrorParams: { rate_limit_info: { status: 'rejected', resetsAt: resetsAtMs / 1000, rateLimitType: 'seven_day' } },
    message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: "You've hit your weekly limit · resets Dec 28, 2pm (Asia/Dubai)" }] },
  })
const turnLine = (atMs: number) => JSON.stringify({ type: 'assistant', timestamp: iso(atMs), message: { role: 'assistant', model: 'claude-opus-5-6', content: [{ type: 'text', text: 'Back.' }] } })
/** `.claude.json` as Claude Code keeps it, for the account signed in now. */
const accountFile = (name: Name, profileFetchedAt: unknown) =>
  JSON.stringify({ numStartups: 7, oauthAccount: { accountUuid: UUID[name], emailAddress: emailOf(name), organizationUuid: orgOf(name), ...(profileFetchedAt === undefined ? {} : { profileFetchedAt }) } })

/** Every run of eight characters of what names an account: its id, email, organization, stamp and one way names, so a bare
 *  hash or the piece of a file that an error quotes counts too. */
const PIECE = 8
const accountPieces = new Set<string>()
for (const name of ['A', 'A2', 'B', 'C'] as const) {
  // The last one is the watch record's own name of a login its daemon named (lib/watcher-limit.mjs stopLoginName).
  const daemons = loginTokenOf(accountFile(name, 1))!
  const hashes = [tokenOf(name), byIdOf(name), daemons, `stop:${createHash('sha256').update(`limit-watch:${daemons}`).digest('hex').slice(0, 32)}`].map((token) => token.split(':')[1]!)
  for (const secret of [UUID[name], emailOf(name), orgOf(name), stampOf(name), ...hashes]) for (let i = 0; i + PIECE <= secret.length; i++) accountPieces.add(secret.slice(i, i + PIECE))
}
/** The watch record may hold a one way token in three places, where it says whose limit it was: at the limit, at the stop a restart
 *  was made for, and at the stop an Enter was pressed for (kept until that episode ends). With an Enter pressed on the daemon's
 *  word it holds a name of its own for the login the daemon named, never the daemon's. Nowhere else, and no other file. */
function withoutItsTokens(text: string) {
  const record = JSON.parse(text)
  for (const agent of Object.values(record.agents ?? {}) as any[]) {
    for (const [holder, key] of [[agent.limitAccount, 'token'], [agent.limitRestart?.stop, 'account'], [agent, 'lastEnterAccount']] as const) {
      if (typeof holder?.[key] === 'string') assert.match(holder[key], /^(seat|account):[0-9a-f]{32}$/)
      if (holder) delete holder[key]
    }
    if (typeof agent.lastEnterLogin === 'string') assert.match(agent.lastEnterLogin, /^stop:[0-9a-f]{32}$/)
    delete agent.lastEnterLogin
  }
  return JSON.stringify(record)
}
function noAccountIn(where: string, text: string) {
  for (let i = 0; i + PIECE <= text.length; i++) if (accountPieces.has(text.slice(i, i + PIECE))) assert.fail(`${where} names an account: ${text.slice(Math.max(0, i - 40), i + 40)}`)
}

const PICKER = limitScreen('week-picker-far')
const IDLE = limitScreen('week-resumed')
/** The same screen with its pointer on another choice. */
const pointerOn = (choice: string) => PICKER.replace('❯ 1. Stop', '  1. Stop').replace(`  ${choice}`, `❯ ${choice}`)
type Platform = 'win32' | 'linux' | 'darwin'

/**
 * One agent on a computer of this kind, and the Helper's looks at it: two while nothing is wrong, one that starts its
 * first read since the limit, then the ones a test asks for. `logins`: which account a status read finds, by time.
 * `calmFile` and `file`: `.claude.json` before the limit and since (null: none). `request`: the line of the refused
 * request (null: Claude Code wrote none). `configDir`: an agent with a Claude folder of its own.
 * `byId`: a status read gives the account's own id, not its organization and email.
 * `restart`: the Helper may restart the agent, and it comes back; 'fails': no restart goes out, the old session stays.
 */
function night(o: { platform?: Platform; logins?: Array<[number, Name]>; calmFile?: string | null; file?: string | null; request?: string | null; screen?: string; configDir?: string; restart?: boolean | 'fails'; byId?: boolean; onEnter?: (nowMs: number) => string | null } = {}) {
  const platform = o.platform ?? 'win32'
  const win = platform === 'win32'
  const sep = win ? '\\' : '/'
  const home = win ? 'C:\\Users\\kc' : '/home/kc'
  const cwd = win ? 'E:\\001 Ava' : '/home/kc/ava'
  const path = (...parts: string[]) => [home, ...parts].join(sep)
  const state = (...parts: string[]) => path('.bgos-agent', ...parts)
  const configDir = o.configDir ? path(o.configDir) : null
  const transcript = [configDir ?? path('.claude'), 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${SID}.jsonl`].join(sep)
  const stamp = iso(LIMIT_AT - 6 * HOUR)
  const fs = memoryFs(
    {
      [state('credentials-912.json')]: JSON.stringify({ pairingToken: 'x', backendUrl: 'x' }),
      [state('912', 'launch.json')]: JSON.stringify(buildLaunchRecipe({ assistantId: '912', cwd, argv: ['--x'], installMethod: 'marketplace', pluginRoot: path('plugin'), node: 'node', startedAt: 'x', pid: 4242, ...(configDir ? { claudeConfigDir: configDir } : {}) })),
      [state('912', 'supervisor.json')]: supervisorFileBody(4242, stamp),
      [state('912', 'session-id')]: `${SID}\n`,
      [`${cwd}${sep}.bgos-agent-id`]: '912\n',
      [transcript]: `${turnLine(LIMIT_AT - 5 * MIN)}\n`,
    },
    [cwd],
  )
  // The login's secret is no part of any proof: not opened, not even its time asked.
  const secretTouched: string[] = []
  const guarded = <T extends (p: string, ...rest: any[]) => any>(fn: T) => ((p: string, ...rest: any[]) => {
    if (/\.credentials\.json$/.test(p)) secretTouched.push(p)
    return fn(p, ...rest)
  }) as T
  fs.readFile = guarded(fs.readFile)
  fs.readTail = guarded(fs.readTail)
  fs.stat = guarded(fs.stat)
  const accountPath = configDir ? [configDir, '.claude.json'].join(sep) : path('.claude.json')
  const setAccountFile = (file: string | null) => (file === null ? fs.rm(accountPath) : fs.writeFile(accountPath, file))
  const calmFile = o.calmFile === undefined ? accountFile('A', LIMIT_AT - 3 * HOUR) : o.calmFile
  if (calmFile !== null) setAccountFile(calmFile)

  let nowMs = BEFORE_READ_AT
  let entered = 0
  const append = (line: string) => fs.writeFile(transcript, `${fs.readFile(transcript)}${line}\n`)
  let shown = IDLE
  const screen = () => shown
  const answer = (code: number, stdout = '') => ({ code, stdout, stderr: '', error: null, timedOut: false })
  const enter = () => {
    entered += 1
    shown = IDLE
    const line = (o.onEnter ?? ((ms: number) => turnLine(ms + 2 * SEC)))(nowMs)
    if (line) append(line)
    return answer(0)
  }
  const hash = (text: string) => createHash('sha256').update(text).digest('hex')
  const exec = async (program: string, args: string[]) => {
    if (win) {
      assert.equal(program, 'powershell.exe') // the fake helper: nothing is started
      const mode = args[args.indexOf('-Mode') + 1]
      if (mode === 'read') return answer(0, `HOAI-SCREEN ${hash(screen())} ${Buffer.from(screen(), 'utf8').toString('base64')}\r\n`)
      assert.deepEqual(args.slice(args.indexOf('-Mode') + 1), ['press', '-ExpectHash', hash(screen())])
      return enter()
    }
    if (args[2] === 'capture-pane') return answer(0, `${screen()}\n`)
    assert.deepEqual(args.slice(2), ['send-keys', '-t', `=${args[1]}:`, 'Enter'], 'one key by its name, never text')
    return enter()
  }
  // The Helper's own reader and read log, over a fake `claude auth status`.
  const logins: Array<[number, Name]> = [...(o.logins ?? [[SIGNED_IN_AT, 'B'] as [number, Name]])]
  const loginNow = () => logins.filter(([from]) => from <= nowMs).at(-1)?.[1] ?? 'A'
  const reader = createStatusReader({ now: () => nowMs, read: async () => ({ read: true, signedIn: true, account: o.byId ? byIdOf(loginNow()) : tokenOf(loginNow()) }) })
  const logs: string[] = []
  const restarts: number[] = []
  const ctx: any = {
    home, env: { USER: 'kc' }, platform, fs, exec,
    execSync: win ? () => ({ code: 0, stdout: JSON.stringify({ ProcessId: 4242, CommandLine: '"node.exe" "C:\\p\\bin\\hoai-core.mjs" --x', StartedAtMs: LIMIT_AT - 6 * HOUR - 2 * SEC }) }) : () => ({ code: 1, stdout: '' }),
    now: () => nowMs,
    sleep: async (ms: number) => void (nowMs += ms),
    log: (line: string) => logs.push(line),
    pidAlive: (pid: number) => pid === 4242,
    uid: 501,
    assistantIds: ['912'],
    tmuxPath: '/usr/bin/tmux',
    helperDir: 'C:\\p\\bin',
    readAccount: peekAccount(reader),
    ...(o.restart ? {
      restart: async () => {
        restarts.push(nowMs)
        if (o.restart === 'fails') return { how: 'failed', message: 'no', restartedAtMs: null, ok: false, back: false }
        append(turnLine(nowMs + SEC))
        return { how: 'marker', message: 'ok', restartedAtMs: nowMs, ok: true, back: true }
      },
    } : {}),
  }
  if (!win) assert.ok(agentServiceNamesFor('912', home, platform)!.current.tmuxSocket)
  const watchPath = state('watcher', LIMIT_WATCH_FILE_NAME)
  // The files Claude Code and the agent's daemon write are theirs to fill. Every other one is the Helper's.
  const wakePath = state('912', 'limit-wake', 'limit-wake.json')
  const ownFiles = new Set([transcript, wakePath])
  const filesSeen = new Map<string, string>()
  let logsSeen = 0
  const pass = async (ms: number) => {
    nowMs = ms
    const out = (await runLimitPass(ctx)).agents[0] as any
    for (let i = 0; i < 3; i++) await new Promise((done) => setImmediate(done)) // a read this look started answers before the next one
    assert.deepEqual(secretTouched, [], 'the credential file was touched')
    noAccountIn('the log', logs.slice(logsSeen).join('\n'))
    logsSeen = logs.length
    noAccountIn('the answer of a look', JSON.stringify(out))
    for (const [file, text] of fs.files) {
      if (ownFiles.has(file) || /[\\/]\.claude\.json$/.test(file) || filesSeen.get(file) === text) continue
      filesSeen.set(file, text)
      noAccountIn(file, file === watchPath ? withoutItsTokens(text) : text)
    }
    return out
  }
  const signInAt = (name: Name, atMs: number) => {
    logins.push([atMs, name])
    setAccountFile(accountFile(name, atMs))
  }
  let struck = false
  /** Two looks while nothing is wrong; then the limit; then the look that starts the first read since it. */
  const strike = async () => {
    struck = true
    assert.equal((await pass(BEFORE_READ_AT)).outcome, 'none')
    assert.equal((await pass(BEFORE_READ_AT + 70 * SEC)).outcome, 'none')
    const request = o.request === undefined ? requestLine(REQUEST_AT, 'A') : o.request
    for (const line of [...(request === null ? [] : [request]), JSON.stringify({ type: 'custom-title', sessionId: SID }), limitLine(LIMIT_AT)]) append(line)
    setAccountFile(o.file === undefined ? accountFile('B', SIGNED_IN_AT) : o.file)
    shown = o.screen ?? PICKER
    assert.equal((await pass(FIRST_READ_AT)).outcome, 'limited', 'no read since the limit has answered yet')
  }
  return {
    fs, ctx, logs, append, accountPath, transcriptPath: transcript, wakePath, restarts,
    entered: () => entered,
    record: () => JSON.parse(fs.readFile(watchPath) ?? '{"agents":{}}').agents['912'] ?? null,
    look: async (ms = LOOK_AT) => {
      if (!struck) await strike()
      return pass(ms)
    },
    now: () => nowMs,
    show: (next: string) => void (shown = next),
    /** The owner signs in to this account now: the status read and the account file both say so from here on. */
    signIn: (name: Name) => signInAt(name, nowMs),
    signInAt,
    /** The agent's daemon writes down now that the stop began on this login (lib/limit-wake.ts). */
    daemonSays: (name: Name) => {
      fs.writeFile(wakePath, JSON.stringify({ login: loginTokenOf(accountFile(name, 1)), woke: null }))
      fs.touch(wakePath, nowMs)
    },
  }
}

/** Looks a minute and a quarter apart for this long, as the Helper makes them; the limit strikes first. */
async function looks(w: ReturnType<typeof night>, forMs: number) {
  if (w.now() < LIMIT_AT) await w.look()
  const end = w.now() + forMs
  let last: any
  while (w.now() < end) last = await w.look(w.now() + 75 * SEC)
  return last
}

const held = async (name: string, o: Parameters<typeof night>[0]) => {
  const w = night(o)
  assert.equal((await w.look()).outcome, 'limited', name)
  assert.equal((await looks(w, 20 * MIN)).outcome, 'limited', `${name}: nor on a later look`)
  assert.equal(w.entered(), 0, `${name}: no key`)
  return w
}

// -- the night ---------------------------------------------------------------------------------------------------

for (const platform of ['win32', 'linux', 'darwin'] as const) {
  test(`the night of 23 Dec on ${platform}: the login changed 15 s after the limit, so usage is back and the limit screen gets its one Enter`, async () => {
    const w = night({ platform })
    const out = await w.look()
    assert.deepEqual([out.outcome, out.how, w.entered()], ['freed', 'login_changed', 1])
    assert.deepEqual(w.record().limitAccount, { limitAt: iso(LIMIT_AT), token: seatToken('A') }, 'the limit was on the old account')
    assert.equal(w.record().lastEnterAccount, undefined, 'it works again: the login that Enter was pressed for is not kept')
    assert.doesNotMatch(w.logs.join('\n'), /only the reset time counts/)
    assert.match(w.logs.join('\n'), /the limit was on the login from before it .*2026-12-23T16:55:24\.052Z, after it/)
    assert.equal((await looks(w, 2 * HOUR)).outcome, 'none')
    assert.equal(w.entered(), 1, 'once')
  })
}

// -- near misses: the order --------------------------------------------------------------------------------------

test('a switch 5 s BEFORE the limit presses nothing, whichever account the refused request ran on', async () => {
  const before = LIMIT_AT - 5 * SEC
  // The session still ran on the login it had in memory: the request says A, but the switch was no answer to this limit.
  await held('request on the old account', { logins: [[before, 'B']], file: accountFile('B', before) })
  await held('request on the new account', { logins: [[before, 'B']], file: accountFile('B', before), request: requestLine(REQUEST_AT, 'B') })
})

test('a switch before the limit whose profile was fetched again after it: nothing is pressed when the refused request names the new account', async () => {
  await held('fetched again', { logins: [[LIMIT_AT - 5 * SEC, 'B']], file: accountFile('B', LIMIT_AT + 20 * SEC), request: requestLine(REQUEST_AT, 'B') })
})

test('the switch must be later than the limit by the margin', async () => {
  const inside = LIMIT_AT + 5 * SEC - 1
  await held('inside the margin', { logins: [[inside, 'B']], file: accountFile('B', inside) })
  const w = night({ logins: [[LIMIT_AT + 5 * SEC, 'B']], file: accountFile('B', LIMIT_AT + 5 * SEC) })
  assert.equal((await w.look()).outcome, 'freed', 'at the margin')
})

// -- near misses: the account ------------------------------------------------------------------------------------

test('a third account hit the limit, between two reads: nothing is recorded as the limited one, so signing in to it again presses nothing', async () => {
  // A was read at 16:52, C signed in at 16:54 and hit the limit, then B signed in. "Not on B" is not "on A".
  const w = night({ logins: [[at('16:54:00.000'), 'C'], [SIGNED_IN_AT, 'B']], request: requestLine(REQUEST_AT, 'C'), screen: pointerOn('3. Upgrade') })
  assert.equal((await w.look()).outcome, 'limited')
  assert.equal(w.record().limitAccount.token, null)
  w.signIn('C')
  w.show(PICKER)
  assert.equal((await looks(w, 20 * MIN)).outcome, 'limited')
  assert.equal(w.entered(), 0)
})

test('the same person in another organization: a request names the person only, so it proves nothing', async () => {
  await held('another organization', { logins: [[LIMIT_AT - 5 * SEC, 'A2']], file: accountFile('A2', SIGNED_IN_AT) })
})

test('the account from before the limit was never seen in the account file: nothing to match the request with', async () => {
  await held('no file before', { calmFile: null })
  await held('another login in it', { calmFile: accountFile('C', LIMIT_AT - 3 * HOUR) })
})

test('an agent with a Claude folder of its own is judged by the account file in that folder', async () => {
  const own = night({ configDir: '.claude-work' })
  own.fs.writeFile('C:\\Users\\kc\\.claude.json', accountFile('C', LIMIT_AT - 3 * HOUR))
  assert.equal((await own.look()).outcome, 'freed')
  assert.equal(own.entered(), 1)
})

test('the same account before and after the limit presses nothing, also when it signed in again after it', async () => {
  await held('never changed', { logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR) })
  await held('signed in again', { logins: [], file: accountFile('A', SIGNED_IN_AT) })
})

test('the account file names another login than the read since the limit: its time says nothing about that one', async () => {
  await held('account C in the file', { file: accountFile('C', SIGNED_IN_AT) })
})

test('signed in to the limited account again after the change was proven: nothing is pressed', async () => {
  // Nothing could be pressed on the first look (the pointer stood elsewhere), but the limit's account was learned.
  const w = night({ screen: pointerOn('3. Upgrade') })
  assert.equal((await w.look()).outcome, 'cannot_press')
  assert.equal(w.record().limitAccount.token, seatToken('A'))
  w.signIn('A')
  w.show(PICKER)
  await w.look(w.now() + 3 * MIN) // starts a read of the login now, and the last one is too old to answer for it
  assert.equal((await looks(w, 20 * MIN)).outcome, 'limited')
  assert.equal(w.entered(), 0)
})

// -- near misses: a record that cannot be read --------------------------------------------------------------------

test('a switch time that cannot be read presses nothing', async () => {
  const cases: Array<[string, string | null]> = [
    ['no account file', null],
    ['no login in it', JSON.stringify({ numStartups: 7 })],
    ['a login with no time', accountFile('B', undefined)],
    ['a time that is no number', accountFile('B', iso(SIGNED_IN_AT))],
    ['a time that has not come yet', accountFile('B', LOOK_AT + HOUR)],
  ]
  for (const [name, file] of cases) await held(name, { file })
})

test('an account file caught half written is read again on the next look, never taken as "not known" for good', async () => {
  const whole = accountFile('B', SIGNED_IN_AT)
  const w = night({ file: whole.slice(0, 40) })
  assert.equal((await w.look()).outcome, 'limited')
  assert.deepEqual([w.entered(), w.record()?.limitAccount ?? null], [0, null], 'nothing pressed, nothing recorded')
  w.fs.writeFile(w.accountPath, whole)
  assert.equal((await w.look(LOOK_AT + 75 * SEC)).outcome, 'freed')
  assert.equal(w.entered(), 1)
})

test('an account file another program holds is read again on the next look too', async () => {
  const w = night()
  const readFile = w.fs.readFile
  let held = 0
  w.fs.readFile = ((p: string) => (p === w.accountPath && w.now() === LOOK_AT ? (held++, null) : readFile(p))) as typeof readFile
  assert.equal((await w.look()).outcome, 'limited')
  assert.ok(held > 0)
  assert.deepEqual([w.entered(), w.record()?.limitAccount ?? null], [0, null], 'nothing pressed, nothing recorded')
  assert.match(w.logs.join('\n'), /the account file could not be read; only the reset time counts until it can/)
  assert.equal((await w.look(LOOK_AT + 75 * SEC)).outcome, 'freed')
})

test('a refused request that does not name its account presses nothing', async () => {
  const cases: Array<[string, string | null]> = [
    ['no request line (an older Claude Code)', null],
    ['a request with no account', requestLine(REQUEST_AT, null)],
    ['a request with something else there', requestLine(REQUEST_AT, null, { account: 'A' })],
    ['a request from long before the limit', requestLine(LIMIT_AT - 3 * MIN, 'A')],
    ['a request from after the limit', requestLine(LIMIT_AT + SEC, 'A')],
  ]
  for (const [name, request] of cases) await held(name, { request })
})

// -- the safeties that stay ---------------------------------------------------------------------------------------

test('a second limit after the press: no second Enter on a login change, only the reset frees the agent', async () => {
  const secondReset = RESETS_AT + 26 * HOUR
  const w = night({ onEnter: (ms) => (ms < RESETS_AT ? `${requestLine(ms + SEC, 'B')}\n${limitLine(ms + 2 * SEC, secondReset)}` : turnLine(ms + 2 * SEC)) })
  assert.equal((await w.look()).outcome, 'still_limited')
  assert.equal(w.record().loginProofOff.until, iso(secondReset))
  assert.equal(w.record().lastEnterAccount, seatToken('A'), 'kept with the Enter: the login at the stop it was pressed for')
  w.show(PICKER)
  await looks(w, 5 * MIN)
  w.signIn('C') // a third account, again after that limit: the proof is spent
  assert.equal((await looks(w, 3 * HOUR)).outcome, 'limited')
  assert.equal((await w.look(RESETS_AT + 2 * MIN)).outcome, 'limited', 'nor at the first limit\'s reset')
  assert.equal(w.entered(), 1, 'one press for the whole episode')
  const out = await w.look(secondReset + 2 * MIN)
  assert.deepEqual([out.how, w.entered()], ['reset_passed', 2])
})

test('the pointer on another choice is never pressed, also with this proof', async () => {
  const credits = pointerOn('3. Upgrade').replace('3. Upgrade your plan', '3. Add funds to continue with usage credits')
  for (const [name, screen] of [['wait here', pointerOn('2. Wait here')], ['upgrade', pointerOn('3. Upgrade')], ['usage credits', credits]] as const) {
    const w = night({ screen })
    assert.deepEqual([(await w.look()).outcome, w.entered()], ['cannot_press', 0], name)
  }
})

test('a screen that must not be pressed gets no key where the Helper may restart the agent: it is restarted once', async () => {
  const credits = pointerOn('3. Upgrade').replace('3. Upgrade your plan', '3. Add funds to continue with usage credits')
  const w = night({ screen: credits, restart: true })
  assert.equal((await w.look()).outcome, 'restarted')
  await looks(w, 2 * HOUR)
  assert.deepEqual([w.entered(), w.restarts.length], [0, 1])
  const safe = night({ restart: true })
  assert.equal((await safe.look()).outcome, 'freed')
  assert.deepEqual([safe.entered(), safe.restarts.length], [1, 0], 'the one Enter comes first')
})

test('a restart that failed keeps the account this proof found: refused again at the same reset it is still that stop, whatever the reads around that refusal say', async () => {
  const credits = pointerOn('3. Upgrade').replace('3. Upgrade your plan', '3. Add funds to continue with usage credits')
  const w = night({ screen: credits, restart: 'fails' })
  assert.equal((await w.look()).outcome, 'cannot_press')
  assert.deepEqual([w.restarts.length, w.record().limitRestart.stop], [1, { at: iso(LIMIT_AT), account: tokenOf('A') }])
  // The next refusal is a new limit time, and the login was read as B on both sides of it.
  const again = w.now() + 10 * MIN
  await looks(w, 9 * MIN)
  w.append(`${requestLine(again - SEC, 'A')}\n${limitLine(again)}`)
  await looks(w, 45 * MIN)
  assert.equal(w.record().limitAccount.token, tokenOf('B'), 'the reads around that refusal name B')
  assert.equal(w.restarts.length, 2, 'tried again half an hour later')
  assert.ok(w.restarts[1]! - w.restarts[0]! >= 30 * MIN)
  assert.equal(w.entered(), 0)
  // Signed in to the limited account again: no proof any more, so no third try, and no key on a screen that is safe now.
  w.signIn('A')
  w.show(PICKER)
  await w.look(w.now() + 3 * MIN) // starts a read of the login now, and the last one is too old to answer for it
  assert.equal((await looks(w, 2 * HOUR)).outcome, 'limited')
  assert.deepEqual([w.restarts.length, w.entered()], [2, 0])
})

// -- the refused request names the login in use now ---------------------------------------------------------------

/** The session is refused on this account within the next look, with the reset both limited accounts share. */
const refused = (w: ReturnType<typeof night>, name: Name, inMs = 20 * SEC) => {
  w.append(`${requestLine(w.now() + inMs - SEC, name)}\n${limitLine(w.now() + inMs)}`)
  w.show(PICKER)
}

/**
 * A stop on A whose one restart failed. Then the owner restarted the agent by hand and it works on B. What comes next is
 * a stop of its own, also at the same reset, so A is not the account to compare with any more (#527's keepStop).
 */
async function workingAfterAFailedRestart(o: Parameters<typeof night>[0] = {}) {
  const w = night({ logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails', ...o })
  await looks(w, 5 * MIN)
  w.signIn('B')
  await looks(w, 5 * MIN)
  assert.deepEqual([w.restarts.length, w.record().limitRestart.stop], [1, { at: iso(LIMIT_AT), account: tokenOf('A') }], 'the first stop')
  w.append(`${requestLine(w.now() + 9 * SEC, 'B')}\n${turnLine(w.now() + 10 * SEC)}`)
  w.show(IDLE)
  assert.equal((await looks(w, 10 * MIN)).outcome, 'none', 'it works on B')
  return w
}

/** The owner signs in to C, which has usage: the agent gets its one Enter, and not one before that. */
async function freedByC(w: ReturnType<typeof night>) {
  assert.equal((await looks(w, 6 * MIN)).outcome, 'limited')
  assert.equal(w.entered(), 0, 'no key while the limited account is signed in')
  w.signIn('C')
  await looks(w, 15 * MIN)
  assert.deepEqual([w.entered(), w.restarts.length], [1, 1], 'one Enter on the switch to C, and no other restart')
  assert.equal((await looks(w, 2 * HOUR)).outcome, 'none')
  assert.equal(w.entered(), 1, 'once')
}

/** Every refusal answers the Enter with the same limit. */
const refusedAgain = (ms: number) => limitLine(ms + 2 * SEC)

test('second stop, row 1: the other account meets a limit with the same reset and nobody switches: no key', async () => {
  const w = await workingAfterAFailedRestart({ onEnter: refusedAgain })
  refused(w, 'B')
  assert.equal((await looks(w, 40 * MIN)).outcome, 'limited')
  assert.deepEqual([w.entered(), w.restarts.length], [0, 1])
})

test('second stop, row 2: back to the limited account for five minutes, refused there, then a switch to a free one: freed', async () => {
  const w = await workingAfterAFailedRestart()
  w.signIn('A')
  await looks(w, 5 * MIN)
  refused(w, 'A')
  await freedByC(w)
})

test('second stop, row 3: back to the limited account 20 s before it is refused, then a switch to a free one: freed', async () => {
  const w = await workingAfterAFailedRestart()
  w.signIn('A')
  refused(w, 'A')
  await freedByC(w)
  assert.doesNotMatch(w.logs.join('\n'), /only the reset time counts/)
})

test('second stop, row 4: refused twice within a minute, before the login at the first refusal was read, then a switch to a free one: freed', async () => {
  const w = await workingAfterAFailedRestart()
  w.signIn('A')
  await looks(w, 5 * MIN)
  refused(w, 'A')
  await w.look(w.now() + 50 * SEC)
  const first = w.record().limitRestart.stop
  assert.equal(first.account, null, 'its login is not read yet')
  refused(w, 'A', 30 * SEC)
  await looks(w, 5 * MIN)
  assert.deepEqual(w.record().limitRestart.stop, { at: first.at, account: tokenOf('A') }, 'still that stop, and now its login is known')
  await freedByC(w)
})

test('second stop, row 5: the other account meets a limit with the same reset, then back to the first one, still at its limit: one Enter, refused, and no second one', async () => {
  const w = await workingAfterAFailedRestart({ onEnter: refusedAgain })
  refused(w, 'B')
  assert.equal((await looks(w, 6 * MIN)).outcome, 'limited')
  assert.equal(w.entered(), 0)
  w.signIn('A')
  await looks(w, 15 * MIN)
  assert.equal(w.entered(), 1)
  w.show(PICKER)
  await looks(w, 3 * HOUR)
  assert.equal(w.entered(), 1, 'the login change is spent until the reset')
})

test('a switch right before the limit: it is the limit of the account in use now, so nothing is pressed until the next switch', async () => {
  const before = LIMIT_AT - 5 * SEC
  const w = night({ logins: [[before, 'B']], file: accountFile('B', before), request: requestLine(REQUEST_AT, 'B') })
  await looks(w, 20 * MIN)
  assert.deepEqual([w.entered(), w.record().limitAccount], [0, { limitAt: iso(LIMIT_AT), token: tokenOf('B') }])
  assert.equal(w.record().limitRestart, undefined, 'no restart was made, so none is written down')
  w.signIn('C')
  await looks(w, 15 * MIN)
  assert.equal(w.entered(), 1)
})

test('the Helper had no read from before the limit: the refused request still names the account in use now', async () => {
  const w = night({ logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR) })
  noReadBefore(w)
  await looks(w, 5 * MIN)
  assert.deepEqual([w.entered(), w.record().limitAccount.token], [0, tokenOf('A')])
  w.signIn('B')
  await looks(w, 15 * MIN)
  assert.equal(w.entered(), 1)
})

/** The Helper started after its looks at the calm agent, or that read failed: nothing from right before the limit. */
const noReadBefore = (w: ReturnType<typeof night>) => {
  const { before } = w.ctx.readAccount
  w.ctx.readAccount.before = (asked: any, atMs: number) => (atMs >= LIMIT_AT ? null : before(asked, atMs))
}

test('the refused request names the account in use now only when nothing else can be meant: else it stays not known, and going back presses nothing', async () => {
  const before = LIMIT_AT - 5 * SEC
  const A2since: Parameters<typeof night>[0] = { logins: [[SIGNED_IN_AT, 'A2']], file: accountFile('A2', SIGNED_IN_AT) }
  const cases: Array<[string, Name, Parameters<typeof night>[0], boolean?]> = [
    ['the same person in another organization', 'A', { logins: [[before, 'A2']], file: accountFile('A2', before) }],
    ['the same person, no read from before, the other organization was seen earlier', 'A', { logins: [[before, 'A2']], file: accountFile('A2', before) }, true],
    ['the same person, no read from before, switched to the other organization since', 'A', { ...A2since, calmFile: null }, true],
    ['another account before, then that person, then its other organization', 'A', { ...A2since, logins: [[0, 'B'], [LIMIT_AT - MIN, 'A'], [SIGNED_IN_AT, 'A2']], calmFile: accountFile('B', LIMIT_AT - 3 * HOUR) }],
    ['the account from before was never seen in the account file, so it may be that person too', 'A', { calmFile: null, logins: [[before, 'B']], file: accountFile('B', before), request: requestLine(REQUEST_AT, 'B') }],
    ['the account file names another login than the read since', 'B', { logins: [[before, 'C']], file: accountFile('B', before), request: requestLine(REQUEST_AT, 'B') }],
    ['the request of an older Claude Code names nobody', 'A', { logins: [[before, 'B']], file: accountFile('B', before), request: requestLine(REQUEST_AT, null) }],
  ]
  for (const [name, back, o, unread] of cases) {
    const w = night(o)
    if (unread) noReadBefore(w)
    await looks(w, 10 * MIN)
    assert.equal(w.record().limitAccount.token, null, name)
    w.signIn(back)
    await looks(w, 15 * MIN)
    assert.equal(w.entered(), 0, name)
  }
})

test('refused twice, and the login changed in between: the stop stays not known, so going back to its account presses nothing', async () => {
  const cases: Array<[string, Name, Name, 'early' | 'forgotten' | null]> = [
    ['the session still speaks for the login it had', 'B', 'A', null],
    ['the same, and that person has another organization', 'A2', 'A', null],
    ['the same, and the Helper has forgotten the first organization', 'A2', 'A', 'forgotten'],
    ['the owner restarted it by hand, and the other account is at its limit too', 'B', 'B', null],
    ['the same, and that login was in use before the stop already: the session had kept its old one', 'B', 'B', 'early'],
  ]
  for (const [name, next, asked, how] of cases) {
    const w = await workingAfterAFailedRestart()
    w.signIn('A')
    await looks(w, 5 * MIN)
    refused(w, 'A', 5 * SEC)
    // The other login is there before the Helper's first read since (one a minute), and so is the next refusal.
    w.signInAt(next, w.now() + (how === 'early' ? 2 : 10) * SEC)
    await w.look(w.now() + 62 * SEC)
    // A Helper that started again knows no id any more.
    if (how === 'forgotten') w.ctx.readAccount.ids.clear()
    refused(w, asked, 10 * SEC)
    await looks(w, 6 * MIN)
    assert.equal(w.record().limitAccount.token, tokenOf(next), `${name}: both reads around the second refusal name it`)
    assert.equal(w.record().limitRestart.stop.account, null, name)
    w.signIn('A')
    await looks(w, 15 * MIN)
    assert.equal(w.entered(), 0, `${name}: A is at its limit`)
  }
})

test('the agent daemon still names the login from just before the switch: no proof any more once the refused request named the one in use', async () => {
  const before = LIMIT_AT - 5 * SEC
  const w = night({ logins: [[before, 'B']], file: accountFile('B', before), request: requestLine(REQUEST_AT, 'B') })
  await w.look()
  const wake = 'C:\\Users\\kc\\.bgos-agent\\912\\limit-wake\\limit-wake.json'
  w.fs.writeFile(wake, JSON.stringify({ login: loginTokenOf(accountFile('A', 1)), woke: null }))
  w.fs.touch(wake, w.now())
  await looks(w, 20 * MIN)
  assert.equal(w.entered(), 0, 'the limit is on the login in use')
  w.signIn('C')
  await looks(w, 15 * MIN)
  assert.equal(w.entered(), 1)
})

test('the account file is caught half written when the refused request is matched: asked again on the next look', async () => {
  const w = await workingAfterAFailedRestart()
  w.signIn('A')
  const whole = w.fs.readFile(w.accountPath)!
  refused(w, 'A')
  w.fs.writeFile(w.accountPath, whole.slice(0, 40))
  await looks(w, 3 * MIN)
  assert.notEqual(w.record().limitAccount?.limitAt, w.record().limitRestart.stop.at, 'nothing recorded for this limit yet')
  w.fs.writeFile(w.accountPath, whole)
  await freedByC(w)
  // The same with no read from before the limit, where only the request is asked.
  const calm = accountFile('A', LIMIT_AT - 3 * HOUR)
  const v = night({ logins: [], file: calm.slice(0, 40) })
  noReadBefore(v)
  await looks(v, 3 * MIN)
  assert.equal(v.record()?.limitAccount, undefined)
  v.fs.writeFile(v.accountPath, calm)
  await looks(v, 2 * MIN)
  assert.equal(v.record().limitAccount.token, tokenOf('A'))
})

// -- one failed read, and the bugs checker B planted that no test saw -----------------------------------------------

/** Some reads of this file fail from now on, as the real ones do: they give null. `fails` is asked at every read of it. */
function failReads(w: ReturnType<typeof night>, path: string, fails: (atMs: number) => boolean) {
  const { readFile, readTail } = w.fs
  const seen = { failed: 0 }
  const failsNow = (p: string) => p === path && fails(w.now()) && ++seen.failed > 0
  w.fs.readFile = ((p: string) => (failsNow(p) ? null : readFile(p))) as typeof readFile
  w.fs.readTail = ((p: string, n: number) => (failsNow(p) ? null : readTail(p, n))) as typeof readTail
  return seen
}

test('one failed read of the account file or the transcript, whichever read of that look it is: the next look has the answer', async () => {
  for (const which of ['accountPath', 'transcriptPath'] as const) {
    for (const nth of [1, 2]) {
      const w = night()
      let reads = 0
      const seen = failReads(w, w[which], (atMs) => atMs === LOOK_AT && ++reads === nth)
      await w.look()
      assert.equal(seen.failed, 1, `${which}: that look reads it ${nth} times`)
      await w.look(LOOK_AT + 75 * SEC)
      assert.equal(w.record().limitAccount.token, tokenOf('A'), `${which}, read ${nth}`)
      // A look that did not see the limit asked for no login either: the key takes one look more.
      await w.look(LOOK_AT + 150 * SEC)
      assert.equal(w.entered(), 1, `${which}, read ${nth}`)
    }
  }
})

test('the account file or the transcript is held for some minutes, and only the refused request can say whose limit it is: asked until it can', async () => {
  for (const which of ['accountPath', 'transcriptPath'] as const) {
    const w = night({ logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR) })
    noReadBefore(w)
    let look = 0
    const seen = failReads(w, w[which], (atMs) => {
      const firstOfLook = atMs !== look
      look = atMs
      // Each look finds the limit in the transcript, with its first read of it: only the reads for the proof fail.
      return atMs >= LOOK_AT && atMs < LOOK_AT + 3 * MIN && (which === 'accountPath' || !firstOfLook)
    })
    await w.look()
    await w.look(LOOK_AT + 75 * SEC)
    assert.ok(seen.failed >= 2, which)
    assert.equal(w.record()?.limitAccount, undefined, `${which}: nothing is written down as not known`)
    await w.look(LOOK_AT + 3 * MIN)
    assert.equal(w.record().limitAccount.token, tokenOf('A'), which)
    w.signIn('B')
    await looks(w, 15 * MIN)
    assert.equal(w.entered(), 1, which)
  }
})

test('a transcript that stays unreadable for the proof: no key, and after seven minutes nobody asks any more', async () => {
  const w = night()
  let look = 0
  const seen = failReads(w, w.transcriptPath, (atMs) => {
    const firstOfLook = atMs !== look
    look = atMs
    return atMs >= LOOK_AT && atMs < LOOK_AT + 20 * MIN && !firstOfLook
  })
  await looks(w, 10 * MIN)
  const asked = seen.failed
  assert.ok(asked >= 3)
  assert.equal((await looks(w, 30 * MIN)).outcome, 'limited')
  assert.deepEqual([seen.failed, w.entered(), w.record()?.limitAccount], [asked, 0, undefined])
})

test('a transcript that was read and holds no such request is an answer: not known, written down at that look', async () => {
  for (const request of [null, requestLine(LIMIT_AT + SEC, 'A')]) {
    const w = night({ request })
    await w.look()
    assert.deepEqual(w.record().limitAccount, { limitAt: iso(LIMIT_AT), token: null })
    assert.match(w.logs.join('\n'), /not known \(the refused request was not found\)/)
  }
})

test('the refused request was sent 10 s before its limit at most: an earlier one is another request', async () => {
  const early = night({ request: requestLine(LIMIT_AT - 10 * SEC, 'A') })
  assert.equal((await early.look()).outcome, 'freed', 'at the bound')
  await held('a millisecond earlier', { request: requestLine(LIMIT_AT - 10 * SEC - 1, 'A') })
  const calm = accountFile('A', LIMIT_AT - 3 * HOUR)
  for (const [ms, named] of [[10 * SEC, true], [10 * SEC + 1, false]] as const) {
    const transcript = `${requestLine(LIMIT_AT - ms, 'A')}\n${limitLine(LIMIT_AT)}`
    assert.equal(limitOnLoginNow({ accountFile: calm, transcript, limitAtMs: LIMIT_AT, stopAtMs: LIMIT_AT, account: tokenOf('A'), before: null, ids: null }), named)
  }
})

test('the account file named the next login already when the status read still gave the one before: that id is not taken for its own', async () => {
  // The read says A, the file says C, and C hits the limit. Taking C's id for A's would prove the limit to be A's.
  const w = night({ calmFile: accountFile('C', BEFORE_READ_AT - SEC), request: requestLine(REQUEST_AT, 'C'), screen: pointerOn('3. Upgrade') })
  await w.look()
  assert.equal(w.record().limitAccount.token, null)
  assert.match(w.logs.join('\n'), /not known \(the login from before was never seen in the account file\)/)
  w.signIn('C')
  w.show(PICKER)
  assert.equal((await looks(w, 20 * MIN)).outcome, 'limited')
  assert.equal(w.entered(), 0, 'C is at its limit')
})

test('a status read that gives the account by its own id is matched with the refused request too', async () => {
  const w = night({ byId: true })
  assert.equal((await w.look()).outcome, 'freed')
  assert.equal(w.record().limitAccount.token, byIdOf('A'))
})

test('the Helper first saw this login at a limit, and the agent is refused once more: that look learned whose it is, so the switch after it counts', async () => {
  const w = night({ logins: [], calmFile: null, file: accountFile('A', LIMIT_AT - 3 * HOUR) })
  await looks(w, 6 * MIN)
  assert.equal(w.record().limitAccount.token, tokenOf('A'))
  refused(w, 'A')
  const again = w.now() + 20 * SEC
  w.signInAt('B', again + 15 * SEC)
  await looks(w, 10 * MIN)
  assert.deepEqual(w.record().limitAccount, { limitAt: iso(again), token: tokenOf('A') })
  assert.equal(w.entered(), 1)
})

test('a kept stop whose account is known keeps it, also when the refused requests would name the login in use now', async () => {
  const w = night({ screen: pointerOn('3. Upgrade'), restart: 'fails' })
  await looks(w, 5 * MIN)
  const stop = { at: iso(LIMIT_AT), account: tokenOf('A') }
  assert.deepEqual([w.restarts.length, w.record().limitRestart.stop], [1, stop])
  // The Helper started again and knows no id. The other organization of that person comes back with the old time in
  // its account file, as a tool that puts a saved login back leaves it, and the agent is refused once more.
  w.ctx.readAccount.ids.clear()
  w.signInAt('A2', LIMIT_AT - HOUR)
  await looks(w, 5 * MIN)
  refused(w, 'A')
  w.show(pointerOn('3. Upgrade'))
  await looks(w, 5 * MIN)
  assert.equal(w.record().limitAccount.token, tokenOf('A2'), 'the reads around that refusal')
  assert.deepEqual(w.record().limitRestart.stop, stop)
  // Back to the limited one: no key on a screen that is safe now.
  w.signIn('A')
  w.show(PICKER)
  await w.look(w.now() + 3 * MIN) // starts a read of the login now, and the last one is too old to answer for it
  await looks(w, 2 * HOUR)
  assert.equal(w.entered(), 0)
})

// -- one person, two organizations: the request names the person, the agent's daemon the organization ----------------

test('the limit was on the second organization, unseen, and the first one was written down: back on the second one no key goes out, and the next switch frees the agent', async () => {
  // While it is back there, one of the files that say so cannot be read: no reason to let the key out either.
  for (const held of [null, 'transcriptPath', 'wakePath', 'half written'] as const) {
    const w = night({ logins: [[LIMIT_AT - 5 * SEC, 'A2'], [SIGNED_IN_AT, 'B']], screen: pointerOn('3. Upgrade'), restart: 'fails' })
    await w.look()
    w.daemonSays('A2')
    assert.deepEqual([w.record().limitAccount.token, w.restarts.length], [tokenOf('A'), 1], 'nothing on this computer named the second one before')
    w.signIn('A2')
    w.show(PICKER)
    let look = 0
    let onA2 = true
    if (held === 'half written') w.fs.writeFile(w.wakePath, w.fs.readFile(w.wakePath)!.slice(0, 20))
    else if (held) {
      failReads(w, w[held], (atMs) => {
        const firstOfLook = atMs !== look
        look = atMs
        return onA2 && (held === 'wakePath' || !firstOfLook) // the limit itself is found with the first read of a look
      })
    }
    await w.look(w.now() + 3 * MIN) // starts a read of the login now, and the last one is too old to answer for it
    assert.equal((await looks(w, HOUR)).outcome, 'limited')
    assert.deepEqual([w.entered(), w.restarts.length], [0, 1], `it is at its limit (${held})`)
    onA2 = false
    w.signIn('B')
    await looks(w, 15 * MIN)
    assert.equal(w.entered(), 1, 'the switch to a free login still counts')
  }
})

test('a daemon record that names the login in use now holds nothing back when the refused request names another person, or when it is an old one', async () => {
  // Written late, after the switch: the first login the daemon saw at this stop was the new one already.
  const late = night({ screen: pointerOn('3. Upgrade') })
  late.append(requestLine(LIMIT_AT - 4 * MIN, 'A'))
  await late.look()
  late.daemonSays('B')
  late.show(PICKER)
  await looks(late, 5 * MIN)
  assert.equal(late.entered(), 1, 'the night, with a late record')
  // The same, and back on the limited login before a key could go out.
  const back = night({ screen: pointerOn('3. Upgrade') })
  back.append(requestLine(LIMIT_AT - 4 * MIN, 'A'))
  await back.look()
  back.daemonSays('B')
  back.signIn('A')
  await back.look(back.now() + 3 * MIN) // starts a read of the login now; until it answers the daemon's word counts, as before
  back.show(PICKER)
  assert.equal((await looks(back, HOUR)).outcome, 'limited')
  assert.equal(back.entered(), 0, 'A is at its limit')
  // Left from an earlier stop, on the other organization, which has usage now.
  const old = night({ screen: pointerOn('3. Upgrade') })
  old.daemonSays('A2')
  await old.look()
  assert.equal(old.record().limitAccount.token, tokenOf('A'))
  old.signIn('A2')
  old.show(PICKER)
  await looks(old, 15 * MIN)
  assert.equal(old.entered(), 1, 'a record from before this stop')
  // From just before a switch that came right before the limit: A is free, and the owner goes back to it.
  const before = LIMIT_AT - 5 * SEC
  const free = night({ logins: [[before, 'B']], file: accountFile('B', before), request: requestLine(REQUEST_AT, 'B') })
  await free.look()
  free.daemonSays('A')
  await looks(free, 5 * MIN)
  assert.equal(free.entered(), 0, 'B is at its limit')
  free.signIn('A')
  await looks(free, 15 * MIN)
  assert.equal(free.entered(), 1, 'back on a free login')
})

test('somebody with two organizations, both seen by the Helper, is freed on a night like 23 Dec as anybody is', async () => {
  const w = night()
  noteAccountFile(w.ctx.readAccount.ids, accountFile('A2', 1))
  assert.equal((await w.look()).outcome, 'freed')
  assert.equal(w.entered(), 1)
})

test('the Helper started again around the limit and wrote down the second organization, which is free: the daemon, who saw the first one, is believed', async () => {
  const start = async (next: Name, asked: Name, earlier: Name[], before = LIMIT_AT - 1500) => {
    const w = night({ logins: [[before, next]], calmFile: null, file: accountFile(next, before), request: requestLine(REQUEST_AT, asked) })
    noReadBefore(w)
    earlier.forEach((name, i) => w.append(requestLine(LIMIT_AT - (2 - i) * MIN + 30 * SEC, name)))
    await w.look()
    assert.deepEqual([w.record().limitAccount.token, w.entered()], [tokenOf(next), 0])
    return w
  }
  const w = await start('A2', 'A', ['A'])
  w.daemonSays('A')
  await looks(w, 5 * MIN)
  assert.equal(w.entered(), 1, 'A is at its limit and A2 is not')
  // Not believed: it names the one in use; it may name another person, from right before the switch.
  const cases: Array<[string, Name, Name, Name[], Name, number?]> = [
    ['the record names the login in use', 'A2', 'A', ['A'], 'A2'],
    ['the session ran on another person until the switch', 'B', 'B', ['A'], 'A'],
    ['the session ran on another person in between', 'B', 'B', ['B', 'A'], 'A'],
    ['another person was signed in in between, while the agent did nothing', 'B', 'B', ['B'], 'A', LIMIT_AT - 10 * SEC],
    ['no earlier request says who that was', 'A2', 'A', [], 'A'],
  ]
  for (const [name, next, asked, earlier, says, signedInAt] of cases) {
    const v = await start(next, asked, earlier, signedInAt)
    v.daemonSays(says)
    assert.equal((await looks(v, 20 * MIN)).outcome, 'limited', name)
    assert.equal(v.entered(), 0, name)
    if (says === 'A' && next === 'A2') {
      v.signIn('A')
      await v.look(v.now() + 3 * MIN)
      assert.equal((await looks(v, 20 * MIN)).outcome, 'limited', name)
      assert.equal(v.entered(), 0, `${name}: back on the limited one, as the daemon says`)
    }
    v.signIn('C')
    await looks(v, 15 * MIN)
    assert.equal(v.entered(), 1, `${name}: the next switch frees it`)
  }
  // Sent ten seconds after the sign in, the refused request ran on the second one, and the daemon's record is from before
  // the switch: back on the first one, which is free, the agent works again.
  const free = await start('A2', 'A', ['A'], LIMIT_AT - 10 * SEC)
  free.daemonSays('A')
  await looks(free, 5 * MIN)
  assert.equal(free.entered(), 0, 'A2 is at its limit')
  free.signIn('A')
  await looks(free, 15 * MIN)
  assert.equal(free.entered(), 1, 'A is free')
  // The Helper kept running and had read A, another person's: nothing is left to ask the daemon.
  const before = LIMIT_AT - 1500
  const seen = night({ logins: [[before, 'B']], file: accountFile('B', before), request: requestLine(REQUEST_AT, 'B') })
  seen.append(requestLine(LIMIT_AT - 2 * MIN, 'B'))
  await seen.look()
  seen.daemonSays('A')
  assert.equal((await looks(seen, 20 * MIN)).outcome, 'limited')
  assert.equal(seen.entered(), 0, 'B is at its limit')
})

// -- a restart that was put off after the Enter (checker round 10) ------------------------------------------------

/** Claude Code leaves HOAI out since `atMs` after a slow start, and nobody can take that note away: it stands its 15 minutes. */
function leftOut(w: ReturnType<typeof night>, atMs: number) {
  const note = `${w.ctx.home}/.claude/${CONNECT_FAILURE_FILE_NAME}`
  w.fs.writeFile(note, JSON.stringify({ [CONNECT_FAILURE_KEY]: { timestamp: atMs, id: 'f00d' } }))
  const rename = w.fs.rename
  w.fs.rename = (from: string, to: string) => {
    if (to === note) throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
    rename(from, to)
  }
}

test('one person, two organizations, and the Enter went out on the daemon\'s word: the restart that was put off is made while another login than the one the DAEMON saw at the stop is signed in, whatever the Helper wrote down', async () => {
  // The Helper started again around the limit and wrote down A2, the free organization. The daemon saw A, which is at its limit.
  const heldOnA2 = async (readFailsAtTheEnter: boolean) => {
    const before = LIMIT_AT - 1500
    const w = night({ platform: 'linux', logins: [[before, 'A2']], calmFile: null, file: accountFile('A2', before), request: requestLine(REQUEST_AT, 'A'), restart: true, onEnter: refusedAgain })
    noReadBefore(w)
    w.append(requestLine(LIMIT_AT - 2 * MIN + 30 * SEC, 'A'))
    await w.look()
    assert.deepEqual([w.record().limitAccount.token, w.entered()], [tokenOf('A2'), 0])
    w.daemonSays('A')
    leftOut(w, w.now())
    // The Helper's status read may time out at the very look of the Enter: the daemon's word is then taken with nothing
    // to weigh it against, and what the Helper wrote down on the word of the refused request must not weigh later either.
    const reads = w.ctx.readAccount
    if (readFailsAtTheEnter) w.ctx.readAccount = Object.assign(() => ({ ok: false, why: 'failed' }), reads)
    const out = await w.look(w.now() + 75 * SEC)
    w.ctx.readAccount = reads
    // The fake disk stamps a file with the real clock: the refusal was written three seconds ago.
    w.fs.touch(w.transcriptPath, w.now() - 3 * SEC)
    assert.equal(w.entered(), 1, 'A is at its limit and A2 is not: one Enter, which the same limit answers')
    assert.match(out.held, /leaves HOAI out/)
    assert.equal(w.record().lastEnterOwnRead, false, 'on the daemon\'s word')
    return w
  }
  const cases: Array<[string, Name | null, number]> = [['still on the free organization', null, 1], ['back on the organization at its limit', 'A', 0], ['a third login', 'C', 1]]
  for (const readFailsAtTheEnter of [false, true]) for (const [then_, then, restarts] of cases) {
    const name = `${then_}${readFailsAtTheEnter ? ', and the status read failed at the look of the Enter' : ''}`
    const w = await heldOnA2(readFailsAtTheEnter)
    if (then) w.signIn(then)
    const last = await looks(w, 60 * MIN)
    assert.equal(w.restarts.length, restarts, name)
    assert.equal(w.entered(), 1, `${name}: one Enter in all`)
    if (restarts === 0) {
      assert.equal(last.outcome, 'limited', name)
      assert.equal(w.record().loginProofOff, undefined, `${name}: nothing is written off`)
      // The free organization again: the restart is made.
      w.signIn('A2')
      await looks(w, 5 * MIN)
      assert.equal(w.restarts.length, 1, `${name}, then the free organization again`)
    }
  }
})

/**
 * The session ran on somebody else's login (`earlier`). Its owner signed in to `limited`, which is at its limit, as the next
 * request went out; the Helper had just started and wrote that login down as the one in use, on the word of the refused request.
 * The daemon's record of the stop names `daemon`. Then one status read times out: the daemon's word is taken with nothing to
 * weigh it against, as before, one Enter goes out, the same limit answers it, and Claude Code's note holds the restart.
 * `reads`: the status reads as they were; from here on they still fail.
 */
async function heldOnTheDaemonsRecord(limited: Name, daemon: Name, earlier: Name = 'B') {
  const before = LIMIT_AT - 1500
  const w = night({ platform: 'linux', logins: [[before, limited]], calmFile: null, file: accountFile(limited, before), request: requestLine(REQUEST_AT, limited), restart: true, onEnter: refusedAgain })
  noReadBefore(w)
  w.append(requestLine(LIMIT_AT - 2 * MIN + 30 * SEC, earlier))
  await w.look()
  assert.deepEqual([w.record().limitAccount.token, w.record().limitLoginByRequest?.login, w.entered()], [tokenOf(limited), 'in_use', 0])
  w.daemonSays(daemon)
  assert.equal((await w.look(w.now() + 75 * SEC)).outcome, 'limited', 'the Helper reads the login it wrote down, and nothing says another organization: its own answer stands')
  assert.equal(w.entered(), 0)
  leftOut(w, w.now())
  const reads = w.ctx.readAccount
  const failed = { ok: false, why: 'failed' }
  w.ctx.readAccount = Object.assign(() => failed, reads, { fresh: async () => failed })
  const out = await w.look(w.now() + 75 * SEC)
  w.fs.touch(w.transcriptPath, w.now() - 3 * SEC)
  assert.equal(w.entered(), 1)
  assert.match(out.held, /leaves HOAI out/)
  assert.deepEqual([w.record().lastEnterOwnRead, w.record().lastEnterAccount], [false, tokenOf(limited)], 'the Helper keeps its own login of the stop with that Enter, and the daemon\'s')
  return { w, reads }
}

test('the daemon\'s record is the stale one and the Helper\'s own note of the login is right: with the status read silent at the look of the Enter, the put off restart is still not made on the login at its limit', async () => {
  // The daemon's last look before the stop was before the sign in to A: it names B, the login from before.
  const { w, reads } = await heldOnTheDaemonsRecord('A', 'B')
  w.ctx.readAccount = reads
  // The read answers again and names A, the login the Helper wrote down: that note still counts, so nothing is restarted.
  const last = await looks(w, 60 * MIN)
  assert.equal(w.restarts.length, 0, 'A is at its limit: no restart on it')
  assert.deepEqual([last.outcome, w.record().loginProofOff, w.record().limitRestart], ['limited', undefined, undefined], 'nothing written off, no try spent')
  w.signIn('C')
  await looks(w, 5 * MIN)
  assert.equal(w.restarts.length, 1, 'another login: the restart is made')
  assert.equal(w.entered(), 1, 'one Enter in all')
})

test('round 12: the daemon\'s record named the login from before the sign in, and its owner then signs in to that very login, which is free: the refused request names another person, so the daemon\'s name is no veto and the restart is made', async () => {
  for (const readsWork of [true, false]) {
    const name = readsWork ? 'the status read answers again' : 'no status read answers'
    const { w, reads } = await heldOnTheDaemonsRecord('A', 'B')
    if (readsWork) w.ctx.readAccount = reads
    w.signIn('B')
    const last = await looks(w, 60 * MIN)
    assert.equal(w.restarts.length, 1, `${name}: B is free, and the stop was on A`)
    assert.equal(last.outcome, 'none', name)
    assert.equal(w.entered(), 1, `${name}: one Enter in all`)
  }
})

test('round 12: the limited login stays signed in and no status read answers: the account file names the login the Helper wrote down for the stop, so nothing is restarted, nothing is written off, and another login is restarted as soon as it is there', async () => {
  const { w, reads } = await heldOnTheDaemonsRecord('A', 'B')
  const last = await looks(w, 60 * MIN)
  assert.equal(w.restarts.length, 0, 'A is at its limit and still signed in: no restart on it')
  assert.deepEqual([last.outcome, w.record().loginProofOff, w.record().limitRestart, w.record().lastEnterNoRestart?.why], ['limited', undefined, undefined, 'the_same_login'], 'nothing written off, no try spent')
  w.signIn('C')
  await looks(w, 5 * MIN)
  assert.equal(w.restarts.length, 1, 'another login, still with no status read: the restart is made')
  w.ctx.readAccount = reads
  assert.equal(w.entered(), 1, 'one Enter in all')
})

test('round 12: the Enter does not close the screen, the limited login stays signed in, no status read answers and the daemon\'s record is the stale one: one Enter for that stop, not one an hour, and the agent is restarted once another login is there', async () => {
  const before = LIMIT_AT - 1500
  const w: ReturnType<typeof night> = night({
    platform: 'linux', logins: [[before, 'A']], calmFile: null, file: accountFile('A', before), request: requestLine(REQUEST_AT, 'A'), restart: true,
    onEnter: () => {
      w.show(PICKER)
      return null
    },
  })
  noReadBefore(w)
  w.append(requestLine(LIMIT_AT - 2 * MIN + 30 * SEC, 'B'))
  await w.look()
  w.daemonSays('B')
  await w.look(w.now() + 75 * SEC)
  const failed = { ok: false, why: 'failed' }
  w.ctx.readAccount = Object.assign(() => failed, w.ctx.readAccount, { fresh: async () => failed })
  await looks(w, 6 * HOUR)
  assert.deepEqual([w.entered(), w.restarts.length, w.record().limitRestart], [1, 0, undefined], 'the account file names the login the Helper wrote down for the stop')
  w.signIn('C')
  await looks(w, 5 * MIN)
  assert.equal(w.restarts.length, 1, 'another login: restarted')
  assert.equal(w.entered(), 2, 'one Enter more, on that other login: the hour of the first one is over, and a key is asked before a restart')
})

test('round 12: the owner went to a login at its limit for a moment and back: the Helper read the free one before and after and wrote that down, but the refused request and the daemon both name the other one, so the agent is freed on the login signed in now', async () => {
  // The free login is A. The stop was on C, for some seconds around the limit.
  for (const reads of ['answer', 'fail']) {
    for (const [named, enters] of [['C', 1], ['A', 0], [null, 0]] as Array<[Name | null, number]>) {
      const name = `the reads ${reads}, the request ${named === null ? 'is gone' : `names ${named}`}`
      const w: ReturnType<typeof night> = night({
        platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT + 10 * SEC), request: named === null ? null : requestLine(REQUEST_AT, named), restart: true,
        onEnter: () => {
          w.show(PICKER)
          return null
        },
      })
      await w.look()
      assert.equal(w.record().limitAccount.token, tokenOf('A'), 'written down from the reads around the stop')
      w.daemonSays('C')
      const failed = { ok: false, why: 'failed' }
      if (reads === 'fail') w.ctx.readAccount = Object.assign(() => failed, w.ctx.readAccount, { fresh: async () => failed })
      await looks(w, 40 * MIN)
      // Both witnesses are needed: with the request gone, or naming the login in use, the Helper's own reads stand.
      if (reads === 'fail' && named !== 'C') assert.equal(w.restarts.length, 0, name)
      else assert.deepEqual([w.entered(), w.restarts.length], [enters, enters], name)
    }
  }
})

test('round 12: the Helper never knew the login of the stop, and the daemon\'s record names one from before a sign in: signed in again, that login is free, since the refused request names another person; with no such request the daemon\'s word stands', async () => {
  for (const known of [true, false]) {
    const w = night({ platform: 'linux', logins: [[LIMIT_AT - 1500, 'A']], calmFile: null, file: accountFile('A', LIMIT_AT - 1500), request: known ? requestLine(REQUEST_AT, 'A') : null, restart: true, onEnter: refusedAgain })
    noReadBefore(w)
    const failed = { ok: false, why: 'failed' }
    w.ctx.readAccount = Object.assign(() => failed, w.ctx.readAccount, { fresh: async () => failed, after: () => null })
    await w.look()
    w.daemonSays('B')
    w.signIn('C')
    leftOut(w, w.now())
    assert.match((await w.look(w.now() + 75 * SEC)).held, /leaves HOAI out/)
    w.fs.touch(w.transcriptPath, w.now() - 3 * SEC)
    assert.deepEqual([w.entered(), w.record().lastEnterAccount], [1, null])
    w.signIn('B')
    await looks(w, 40 * MIN)
    assert.equal(w.restarts.length, known ? 1 : 0, known ? 'the stop was on A, so B is free' : 'nothing rules B out')
  }
})

test('round 12: the daemon\'s name of the stop stays a veto where the refused request cannot rule it out: the request is gone from the transcript, it carries no account or one of a kind not known, or it names the person signed in now', async () => {
  const without = (w: Awaited<ReturnType<typeof heldOnTheDaemonsRecord>>['w'], change: (line: string) => string | null) => {
    const at = w.fs.stat(w.transcriptPath)!.mtimeMs
    const lines = String(w.fs.readFile(w.transcriptPath)).split('\n').map((line) => (line.includes('"api-request"') ? change(line) : line)).filter((line) => line !== null)
    w.fs.writeFile(w.transcriptPath, lines.join('\n'))
    w.fs.touch(w.transcriptPath, at)
  }
  const cases: Array<[string, (line: string) => string | null]> = [
    ['the request is gone from the transcript', () => null],
    ['the request carries no account', (line) => JSON.stringify({ ...JSON.parse(line), account: undefined })],
    ['the request carries a stamp of another kind', (line) => JSON.stringify({ ...JSON.parse(line), account: 'v2:not-a-hash' })],
    // The Helper's own note of the stop is the wrong one here, and the daemon's is right: B is at its limit.
    ['the request names the person signed in now', (line) => JSON.stringify({ ...JSON.parse(line), account: stampOf('B') })],
  ]
  for (const [name, change] of cases) {
    const { w, reads } = await heldOnTheDaemonsRecord('A', 'B')
    w.ctx.readAccount = reads
    without(w, change)
    w.signIn('B')
    const last = await looks(w, 60 * MIN)
    assert.equal(w.restarts.length, 0, `${name}: nothing says the stop was not on B, so the daemon's word stands`)
    assert.deepEqual([last.outcome, w.record().loginProofOff, w.record().limitRestart, w.record().lastEnterNoRestart?.why], ['limited', undefined, undefined, 'the_same_login'], name)
  }
})

test('the owner goes back to the limited login shortly before the put off restart can be made: the Helper asks with a read begun at that very look, not with the answer of the look before, and restarts nothing', async () => {
  const cases: Array<[string, number | null, number]> = [['the other login stays signed in', null, 1], ['back on the limited login after 5 minutes', 5 * MIN, 0], ['back on the limited login 40 s before the note ends', 14 * MIN + 20 * SEC, 0]]
  for (const [name, backAfter, restarts] of cases) {
    const w = night({ platform: 'linux', restart: true, onEnter: refusedAgain })
    leftOut(w, LOOK_AT)
    const out = await w.look()
    w.fs.touch(w.transcriptPath, w.now() - 3 * SEC)
    assert.match(out.held, /leaves HOAI out/, name)
    assert.equal(w.record().lastEnterOwnRead, true, `${name}: on the Helper's own reads`)
    if (backAfter !== null) w.signInAt('A', LOOK_AT + backAfter)
    const last = await looks(w, 25 * MIN)
    assert.equal(w.restarts.length, restarts, name)
    assert.equal(w.entered(), 1, `${name}: one Enter in all`)
    if (restarts === 0) assert.deepEqual([last.outcome, w.record().loginProofOff, w.record().limitRestart], ['limited', undefined, undefined], `${name}: nothing written off, no try spent`)
  }
})

test('a request sent a second after the sign in, or later, ran on that login: an earlier one may still have run on the login before', () => {
  const asked = (signedInAt: unknown) => refusedAroundSignIn({ accountFile: accountFile('A', signedInAt), transcript: `${requestLine(REQUEST_AT, 'A')}\n${limitLine(LIMIT_AT)}`, stopAtMs: LIMIT_AT })
  assert.deepEqual([REQUEST_AT - HOUR, REQUEST_AT - SEC, REQUEST_AT - SEC + 1, REQUEST_AT + 1, undefined].map(asked), [false, false, true, true, true])
})

test("the daemon's record can never be read: an agent of somebody with one organization is freed as before", async () => {
  const w = night()
  w.daemonSays('A')
  failReads(w, w.wakePath, () => true)
  await looks(w, 10 * MIN)
  assert.equal(w.entered(), 1)
})

test('a stop refused a second time, with a daemon record from right before the switch: it names another person, so no key goes out', async () => {
  // Refused right at the sign in by a Helper that just started, so the daemon is asked; and 19 seconds after it.
  for (const signedInMs of [18.5 * SEC, 0]) {
    const w = await workingAfterAFailedRestart()
    if (signedInMs) noReadBefore(w)
    w.signInAt('A', w.now() + signedInMs)
    refused(w, 'A')
    await looks(w, 3 * MIN)
    const { stop } = w.record().limitRestart
    assert.deepEqual([stop.account, w.record().limitLoginByRequest], [tokenOf('A'), signedInMs ? { at: stop.at, login: 'in_use' } : undefined])
    w.daemonSays('B') // the daemon's last look before the stop was before the switch
    await looks(w, 2 * MIN)
    assert.equal(w.entered(), 0)
    // Refused again. The first look at it starts a read of the login, and until that answers the daemon's word counts, as
    // before: nothing can be pressed at that one.
    refused(w, 'A')
    w.show(pointerOn('3. Upgrade'))
    await w.look(w.now() + 75 * SEC)
    w.show(PICKER)
    await freedByC(w)
  }
})

// -- near misses in the two records, which checker A's planted bugs got through ---------------------------------------

test('a stamp that is only the beginning of the right one, or one for a request with no session, names nobody', async () => {
  for (const account of ['', stampOf('A').slice(0, 16)]) await held(`the stamp "${account}"`, { request: requestLine(REQUEST_AT, null, { account }) })
  const nobody = createHash('sha256').update(`undefined:${UUID.A}`).digest('hex')
  const request = JSON.stringify({ type: 'api-request', timestamp: iso(REQUEST_AT), account: nobody })
  await held('no session id', { request })
})

test('the login in use is the limited one only when its sign in has a time, and one before the stop', async () => {
  const transcript = `${requestLine(REQUEST_AT, 'A')}\n${limitLine(LIMIT_AT)}`
  const at = (fetchedAt: unknown) => limitOnLoginNow({ accountFile: accountFile('A', fetchedAt), transcript, limitAtMs: LIMIT_AT, stopAtMs: LIMIT_AT, account: tokenOf('A'), before: null, ids: null })
  assert.equal(at(LIMIT_AT - 1), true)
  for (const time of [LIMIT_AT, LIMIT_AT + 1, undefined, null, iso(LIMIT_AT - HOUR)]) assert.equal(at(time), false, String(time))
})

test('an account file broken where the id stands: what the parser quotes of it goes nowhere', async () => {
  const broken = accountFile('A', LIMIT_AT - 3 * HOUR).replace('"accountUuid":"', '"accountUuid":')
  assert.throws(() => JSON.parse(broken), /a1111111/, 'the error itself quotes the id')
  const w = night({ calmFile: broken, file: broken })
  await looks(w, 10 * MIN) // each look checks the log, the files and the answer
  assert.equal(w.entered(), 0)
})

// -- the pure rules -----------------------------------------------------------------------------------------------

test('loginAfterLimit knows the account by either name a status read may give it, and says why when it says no', () => {
  const base = { accountFile: accountFile('B', SIGNED_IN_AT), transcript: `${requestLine(REQUEST_AT, 'A')}\n${limitLine(LIMIT_AT)}`, limitAtMs: LIMIT_AT, now: LOOK_AT, beforeId: UUID.A }
  const byId = accountTokenFrom(JSON.stringify({ loggedIn: true, accountUuid: UUID.B }))!
  for (const account of [byId, tokenOf('B')]) assert.deepEqual(loginAfterLimit({ ...base, account }), { after: true, why: 'after the limit', signedInAtMs: SIGNED_IN_AT })
  const no = loginAfterLimit({ ...base, account: tokenOf('A') })
  assert.deepEqual([no.after, no.why], [false, 'the account file does not name the login read since'])
  assert.equal(loginAfterLimit({ ...base, accountFile: '{"oauthAcc', account: byId }).why, 'unreadable')
})

test('accountAtLimitFrom: accounts that differ are the old one only with the order proven, and never on a guess', () => {
  const read = (account: string | null) => ({ readAt: 1, account })
  const [a, b] = [seatToken('A'), seatToken('B')]
  assert.equal(accountAtLimitFrom(read(a), read(b)), null, 'no order: as before')
  assert.equal(accountAtLimitFrom(read(a), read(b), true), a)
  assert.equal(accountAtLimitFrom(read(a), read(a), true), a)
  for (const [before, first] of [[null, read(b)], [read(a), null], [read(null), read(b)], [read(a), read(null)], [read('account:x'), read(b)]] as const) {
    assert.equal(accountAtLimitFrom(before, first, true), null)
  }
})
