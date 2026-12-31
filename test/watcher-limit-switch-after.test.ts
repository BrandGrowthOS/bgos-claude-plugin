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
import { checkupPass } from '../lib/agent-checkup.mjs'
import { agentServiceNamesFor, buildLaunchRecipe, listAgents } from '../lib/agent-inventory.mjs'
import { accountTokenFrom, createStatusReader, limitOnLoginNow, loginAfterLimit, noteAccountFile, peekAccount, refusedAnotherPerson, refusedAroundSignIn, refusedToo } from '../lib/claude-account-id.mjs'
import { CONNECT_FAILURE_FILE_NAME, CONNECT_FAILURE_KEY } from '../lib/claude-preseed.mjs'
import { refusalsIn } from '../lib/limit-refusals.mjs'
import { accountAtLimitFrom, limitNoticeText, parseLimitNotice, approvedMarks } from '../lib/limit-screen.mjs'
import { loginTokenOf } from '../lib/limit-wake-record.mjs'
import { freeLimitResult } from '../lib/watcher-core.mjs'
import { LIMIT_NOTICE_FILE_NAME, LIMIT_WATCH_FILE_NAME, freeLimitFor, limitFreeObservation, observeLimit, runLimitPass } from '../lib/watcher-limit.mjs'
import { FIXTURE_ORG, seatToken } from './helpers/claude-auth-status.ts'
import { limitScreen } from './helpers/limit-screens.ts'
import { memoryFs } from './helpers/memory-fs.ts'
import { rowOn, tmuxKey } from './helpers/tmux-key.ts'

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
type Name = 'A' | 'A2' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G' | 'H'
const UUID: Record<Name, string> = { A: 'a1111111-1111-4111-8111-111111111111', A2: 'a1111111-1111-4111-8111-111111111111', B: 'b2222222-2222-4222-8222-222222222222', C: 'c3333333-3333-4333-8333-333333333333', D: 'd4444444-4444-4444-8444-444444444444', E: 'e5555555-5555-4555-8555-555555555555', F: 'f6666666-6666-4666-8666-666666666666', G: '07777777-7777-4777-8777-777777777777', H: '18888888-8888-4888-8888-888888888888' }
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
    for (const [holder, key] of [[agent, 'lastEnterLogin'], [agent, 'lastEnterUnsure'], [agent.signedInCloseTo, 'login']] as const) {
      if (typeof holder?.[key] === 'string') assert.match(holder[key], /^stop:[0-9a-f]{32}$/)
      if (holder) delete holder[key]
    }
    // The list of refusals names nobody but by one way names of its own, and so does the try of a restart: they stay in the text.
    for (const one of agent.refusals ?? []) {
      assert.deepEqual(Object.keys(one).filter((key) => !['at', 'until', 'resets', 'sent', 'session', 'who', 'settled', 'person', 'login', 'left', 'answered'].includes(key)), [])
      for (const [key, kind] of [['who', 'who'], ['person', 'person'], ['login', 'on']] as const) if (one[key] !== undefined) assert.match(one[key], new RegExp(`^${kind}:[0-9a-f]{32}$`))
    }
    for (const key of ['login', 'stopOn']) if (agent.limitRestart?.[key] !== undefined) assert.match(agent.limitRestart[key], /^on:[0-9a-f]{32}$/)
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
  const home = win ? 'C:\\Users\\user' : '/home/user'
  const cwd = win ? 'E:\\001 Agent-A' : '/home/user/agent-a'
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
  /** What the screen showed when the Enter came. */
  const enteredOn: string[] = []
  const enter = () => {
    entered += 1
    enteredOn.push(shown)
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
    const key = tmuxKey(args, screen())
    assert.ok(key, 'one key by its name, on the approved row alone, never text')
    return key.pressed ? { ...enter(), stdout: key.stdout } : answer(0, key.stdout)
  }
  // The Helper's own reader and read log, over a fake `claude auth status`.
  const logins: Array<[number, Name]> = [...(o.logins ?? [[SIGNED_IN_AT, 'B'] as [number, Name]])]
  const loginNow = () => logins.filter(([from]) => from <= nowMs).at(-1)?.[1] ?? 'A'
  const reader = createStatusReader({ now: () => nowMs, read: async () => ({ read: true, signedIn: true, account: o.byId ? byIdOf(loginNow()) : tokenOf(loginNow()) }) })
  const logs: string[] = []
  const restarts: number[] = []
  const ctx: any = {
    home, env: { USER: 'user' }, platform, fs, exec,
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
    fs, ctx, logs, append, accountPath, transcriptPath: transcript, wakePath, watchPath, restarts,
    noticePath: state('912', LIMIT_NOTICE_FILE_NAME),
    entered: () => entered,
    enteredOn,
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
  own.fs.writeFile('C:\\Users\\user\\.claude.json', accountFile('C', LIMIT_AT - 3 * HOUR))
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

test('second stop, row 5: the other account meets a limit with the same reset, then back to the first one, still at its limit: no Enter, for that login\'s refusal still counts', async () => {
  const w = await workingAfterAFailedRestart({ onEnter: refusedAgain })
  refused(w, 'B')
  assert.equal((await looks(w, 6 * MIN)).outcome, 'limited')
  assert.equal(w.entered(), 0)
  w.signIn('A')
  await looks(w, 3 * HOUR)
  assert.equal(w.entered(), 0)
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
/** The Helper never learns a login by itself: its reads fail. */
const readsFail = (w: ReturnType<typeof night>) => {
  const failed = { ok: false, why: 'failed' }
  w.ctx.readAccount = Object.assign(() => failed, w.ctx.readAccount, { fresh: async () => failed, after: () => null })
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
  const wake = 'C:\\Users\\user\\.bgos-agent\\912\\limit-wake\\limit-wake.json'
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

/** The transcript is longer than the end of it that each look reads, all of that from before the stop. */
function longBefore(w: ReturnType<typeof night>) {
  const at = w.fs.stat(w.transcriptPath)!.mtimeMs
  w.fs.writeFile(w.transcriptPath, `${JSON.stringify({ type: 'user', timestamp: iso(LIMIT_AT - HOUR), message: { role: 'user', content: 'x'.repeat(300 * 1024) } })}\n${w.fs.readFile(w.transcriptPath)}`)
  w.fs.touch(w.transcriptPath, at)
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
    if (which === 'transcriptPath') longBefore(w)
    let look = 0
    const seen = failReads(w, w[which], (atMs) => {
      const firstOfLook = atMs !== look
      look = atMs
      // Each look finds the limit in the end of the transcript, with its first read of it: only the reads of the older part fail.
      return atMs >= LIMIT_AT && atMs < LOOK_AT + 3 * MIN && (which === 'accountPath' || !firstOfLook)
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

test('a transcript whose older part stays unreadable: no key, and after seven minutes the login is not written down any more, also once that part can be read', async () => {
  const w = night()
  longBefore(w)
  let look = 0
  const seen = failReads(w, w.transcriptPath, (atMs) => {
    const firstOfLook = atMs !== look
    look = atMs
    return atMs >= LIMIT_AT && atMs < LOOK_AT + 20 * MIN && !firstOfLook
  })
  await looks(w, 18 * MIN)
  assert.ok(seen.failed >= 3)
  assert.equal((await looks(w, 30 * MIN)).outcome, 'limited')
  assert.deepEqual([w.entered(), w.record()?.limitAccount], [0, undefined])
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

test('round 12: the daemon\'s name of the stop stays a veto where the refused request cannot rule it out: the request is not in the transcript, it carries no account or one of a kind not known, or it names the person signed in now', async () => {
  const without = (w: Awaited<ReturnType<typeof heldOnTheDaemonsRecord>>['w'], change: (line: string) => string | null) => {
    const at = w.fs.stat(w.transcriptPath)!.mtimeMs
    const lines = String(w.fs.readFile(w.transcriptPath)).split('\n').map((line) => (line.includes('"api-request"') ? change(line) : line)).filter((line) => line !== null)
    w.fs.writeFile(w.transcriptPath, lines.join('\n'))
    w.fs.touch(w.transcriptPath, at)
    // It was so from the start: the list of refusals never had another request.
    const watch = JSON.parse(w.fs.readFile(w.watchPath)!)
    delete watch.agents['912'].refusals
    w.fs.writeFile(w.watchPath, JSON.stringify(watch))
  }
  const cases: Array<[string, (line: string) => string | null]> = [
    ['the request is not in the transcript', () => null],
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

// -- round 13 (checker A on 12ac1c292d) ---------------------------------------------------------------------------

/** What follows an Enter: with `turn` a turn that got through first, then a request that ran on this login and is refused with
 *  this reset. `long`: that turn alone is more than the Helper reads of a transcript. */
const refusedOn = (named: Name | null, resetsAtMs = RESETS_AT, o: { turn?: boolean; long?: boolean } = {}) => (ms: number) =>
  [
    ...(o.long ? [JSON.stringify({ type: 'user', timestamp: iso(ms + SEC), message: { role: 'user', content: 'x'.repeat(300 * 1024) } })] : []),
    ...(o.turn ? [requestLine(ms + SEC, named), turnLine(ms + 2 * SEC)] : []),
    requestLine(ms + 3 * SEC, named),
    limitLine(ms + 4 * SEC, resetsAtMs),
  ].join('\n')
/** The fake disk stamps a file with the real clock: the last line of the transcript is three seconds old. */
const writtenJustNow = (w: ReturnType<typeof night>) => w.fs.touch(w.transcriptPath, w.now() - 3 * SEC)

test('round 13: the login signed in now is refused right after the Enter, at the reset of the stop or within a minute of it: that request names another person than the one refused at the stop, so it is a limit of that login\'s own and no restart is made on it, held or not', async () => {
  for (const seconds of [0, 30]) for (const turn of [true, false]) for (const hold of [false, true]) for (const named of ['A', null, 'B', 'C'] as const) {
    const name = `reset ${seconds} s later, ${turn ? 'after a turn' : 'at once'}, ${hold ? 'held' : 'not held'}, the refused request names ${named ?? 'nobody'}`
    const resetsAtMs = RESETS_AT + seconds * SEC
    const w = night({ platform: 'linux', restart: true, onEnter: refusedOn(named, resetsAtMs, { turn }) })
    if (hold) leftOut(w, LOOK_AT)
    const out = await w.look()
    writtenJustNow(w)
    w.show(PICKER)
    await looks(w, 40 * MIN)
    // The session from before the switch still speaks for A: a new one is what is left. So it is where the request says nothing.
    const oldSession = named === 'A' || named === null
    assert.deepEqual([w.entered(), w.restarts.length], [1, oldSession ? 1 : 0], name)
    if (oldSession) continue
    assert.equal(out.outcome, 'still_limited', name)
    assert.deepEqual([w.record().loginProofOff?.until, w.record().lastEnterRefusedAt, w.record().limitRestart], [iso(resetsAtMs), undefined, undefined], `${name}: only its reset counts now, and no try is spent`)
  }
})

test('round 13: the turn after the Enter is longer than what the Helper reads of a transcript, so the refused request of the stop is gone from it by the time of the next refusal: it is still known whose limit that is', async () => {
  for (const turn of [false, true]) for (const hold of [false, true]) for (const [named, restarts] of [['A', 1], ['B', 0]] as const) {
    const name = `${turn ? 'the turn is seen' : 'the turn has left it too'}, ${hold ? 'held' : 'not held'}, refused on ${named}`
    const w = night({ platform: 'linux', restart: true, onEnter: refusedOn(named, RESETS_AT, { turn, long: true }) })
    if (hold) leftOut(w, LOOK_AT)
    await w.look()
    writtenJustNow(w)
    w.show(PICKER)
    await looks(w, 40 * MIN)
    assert.deepEqual([w.entered(), w.restarts.length], [1, restarts], name)
  }
  // The same with the owner back on A, whose old session was refused, while the restart waits: nothing is written off for that.
  const w = night({ platform: 'linux', restart: true, onEnter: refusedOn('A', RESETS_AT, { long: true }) })
  leftOut(w, LOOK_AT)
  await w.look()
  writtenJustNow(w)
  w.signIn('A')
  await looks(w, 40 * MIN)
  assert.deepEqual([w.restarts.length, w.record().loginProofOff], [0, undefined], 'A is at its limit')
  w.signIn('C')
  await looks(w, 5 * MIN)
  assert.equal(w.restarts.length, 1, 'C is free')
})

test('round 13: the Helper was started again since, and the refused request of the stop is not in the transcript any more: a request that names the login signed in now, another one than at the stop, is that login\'s own limit', async () => {
  for (const [named, restarts] of [['A', 1], ['B', 0]] as const) {
    const w = night({ platform: 'linux', restart: true, request: null, onEnter: refusedOn(named) })
    await w.look()
    assert.equal(w.entered(), 0, 'nothing says whose limit it is')
    // What the look at the stop would have written down with the request there.
    const watch = JSON.parse(w.fs.readFile(w.watchPath)!)
    watch.agents['912'] = { limitAccount: { limitAt: iso(LIMIT_AT), token: tokenOf('A') } }
    w.fs.writeFile(w.watchPath, JSON.stringify(watch))
    w.ctx.readAccount.ids.clear()
    await w.look(w.now() + 75 * SEC)
    writtenJustNow(w)
    await looks(w, 10 * MIN)
    assert.deepEqual([w.entered(), w.restarts.length], [1, restarts], `refused on ${named}`)
  }
})

test('round 13: a restart waits after a refusal that was still the old login\'s, and its owner starts the agent by hand on the new login, which is refused at the same reset: a stop of its own, so nothing is restarted until a third login is there', async () => {
  for (const seconds of [0, 30]) {
    const name = `reset ${seconds} s later`
    const w = night({ platform: 'linux', restart: true, onEnter: refusedOn('A', RESETS_AT, { turn: true }) })
    leftOut(w, LOOK_AT)
    assert.match((await w.look()).held, /leaves HOAI out/, name)
    writtenJustNow(w)
    assert.equal(typeof w.record().lastEnterRefusedAt, 'string', name)
    await looks(w, 5 * MIN)
    w.append(`${requestLine(w.now() + SEC, 'B')}\n${limitLine(w.now() + 2 * SEC, RESETS_AT + seconds * SEC)}`)
    writtenJustNow(w)
    w.show(PICKER)
    assert.equal((await looks(w, 40 * MIN)).outcome, 'limited', name)
    assert.deepEqual([w.entered(), w.restarts.length, w.record().loginProofOff], [1, 0, undefined], `${name}: B is at its own limit`)
    w.signIn('C')
    await looks(w, 15 * MIN)
    assert.equal(w.restarts.length, 1, `${name}: C is free`)
  }
})

test('round 13: a restart failed, and its owner starts the agent by hand on the new login, which is refused at once at the same reset: that login is at its limit too, so no key and no restart on it, nor back on the first one, until a third login is there', async () => {
  // With the status reads failing the login change is the daemon's word alone.
  for (const reads of ['answer', 'fail']) for (const [named, own] of [['B', true], ['A', false]] as const) {
    const w = night({ logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
    await looks(w, 5 * MIN)
    w.daemonSays('A')
    if (reads === 'fail') readsFail(w)
    w.signIn('B')
    await looks(w, 5 * MIN)
    assert.deepEqual([w.restarts.length, w.record().limitRestart.stop], [1, { at: iso(LIMIT_AT), account: tokenOf('A') }], `the first stop, the reads ${reads}`)
    w.append(`${requestLine(w.now() + SEC, named)}\n${limitLine(w.now() + 2 * SEC)}`)
    writtenJustNow(w)
    w.show(PICKER)
    await looks(w, 20 * MIN)
    if (!own) {
      assert.equal(w.entered(), 1, 'the old session, refused once more on A: still that stop, and B is free')
      continue
    }
    await looks(w, 2 * HOUR)
    assert.deepEqual([w.entered(), w.restarts.length, w.record().limitRestart.stop?.account], [0, 1, tokenOf('A')], `B is at its limit too, the reads ${reads}`)
    w.signIn('A')
    await looks(w, 2 * HOUR)
    assert.deepEqual([w.entered(), w.restarts.length], [0, 1], 'A still is')
    w.signIn('C')
    await looks(w, 15 * MIN)
    assert.deepEqual([w.entered(), w.restarts.length], [1, 1], 'C is free: its one Enter')
  }
})

test('round 13: the owner was on a login at its limit for a moment, and goes back to it: the Helper wrote down the free one it read before and after, but the refused request and the daemon\'s record both name the login signed in now, so no usage is back: no key, no restart, and none for one that waited', async () => {
  // The free login the Helper wrote down is A. The stop was on C.
  const start = async (o: Parameters<typeof night>[0] = {}) => {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT + 10 * SEC), request: requestLine(REQUEST_AT, 'C'), restart: true, onEnter: refusedAgain, ...o })
    await w.look()
    assert.equal(w.record().limitAccount.token, tokenOf('A'), 'written down from the reads around the stop')
    w.daemonSays('C')
    return w
  }
  for (const screen of [PICKER, pointerOn('3. Upgrade')]) for (const forgets of [false, true]) {
    const name = `${screen === PICKER ? 'the pointer on the safe choice' : 'the pointer elsewhere'}${forgets ? ', the Helper started again' : ''}`
    const w = await start({ screen })
    if (forgets) w.ctx.readAccount.ids.clear()
    w.signIn('C')
    assert.equal((await looks(w, 3 * HOUR)).outcome, 'limited', name)
    assert.deepEqual([w.entered(), w.restarts.length, w.record().limitRestart], [0, 0, undefined], `${name}: C is at its limit`)
    w.signIn('A')
    await looks(w, 15 * MIN)
    assert.equal(w.restarts.length, 1, `${name}: A is free`)
  }
  // The Enter went out on the free login or on a third one, and its restart waits. The daemon writes its record again meanwhile.
  for (const free of ['A', 'B'] as const) for (const forgets of [false, true]) {
    const name = `the Enter went out on ${free}${forgets ? ', and the Helper was started again since' : ''}`
    const w = await start()
    if (free === 'B') w.signIn('B')
    leftOut(w, w.now())
    let out: any
    for (let i = 0; i < 3 && w.entered() === 0; i++) out = await w.look(w.now() + 75 * SEC)
    assert.match(out.held, /leaves HOAI out/, name)
    writtenJustNow(w)
    w.daemonSays(free)
    if (forgets) w.ctx.readAccount.ids.clear()
    w.signIn('C')
    // While Claude Code's note still stands, from the first look that has a read of the login since: its owner is not told of
    // a restart that waits for that note, since none will come.
    await w.look(w.now() + 75 * SEC)
    out = await w.look(w.now() + 75 * SEC)
    assert.deepEqual([out.outcome, out.noLogin, out.held], ['limited', 'the_same_login', undefined], `${name}: C is at its limit, and that is said`)
    assert.equal((await looks(w, 60 * MIN)).outcome, 'limited', name)
    assert.deepEqual([w.entered(), w.restarts.length, w.record().loginProofOff, w.record().limitRestart], [1, 0, undefined, undefined], `${name}: C is at its limit, nothing is written off`)
    w.signIn(free)
    await looks(w, 5 * MIN)
    assert.deepEqual([w.entered(), w.restarts.length], [1, 1], `${name}: free again`)
  }
  // Back on C while the answer to an Enter on B is waited for: the look itself had seen B.
  let back = () => {}
  const w = await start({ onEnter: (ms) => (back(), refusedAgain(ms)) })
  back = () => w.signIn('C')
  w.signIn('B')
  let out: any
  for (let i = 0; i < 3 && w.entered() === 0; i++) out = await w.look(w.now() + 75 * SEC)
  assert.deepEqual([w.entered(), out.noLogin, w.restarts.length, w.record().loginProofOff], [1, 'the_same_login', 0, undefined], 'C is at its limit: no restart right after the Enter')
  writtenJustNow(w)
  await looks(w, 30 * MIN)
  assert.equal(w.restarts.length, 0, 'nor later')
  w.signIn('B')
  await looks(w, 5 * MIN)
  assert.equal(w.restarts.length, 1, 'B is free')
})

test('round 13: the same with no word of the daemon\'s, or one from before that moment: the refused request names the login signed in now, and the login the Helper wrote down is known to be another person\'s, so that note is the wrong one', async () => {
  for (const daemon of [null, 'A'] as const) for (const reads of ['answer', 'fail']) {
    const name = `the daemon ${daemon === null ? 'wrote nothing down' : `names ${daemon}`}, the reads ${reads}`
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT + 10 * SEC), request: requestLine(REQUEST_AT, 'C'), restart: true, onEnter: refusedAgain })
    await w.look()
    if (daemon !== null) w.daemonSays(daemon)
    const failed = { ok: false, why: 'failed' }
    if (reads === 'fail') w.ctx.readAccount = Object.assign(() => failed, w.ctx.readAccount, { fresh: async () => failed })
    w.signIn('C')
    await looks(w, 2 * HOUR)
    assert.deepEqual([w.entered(), w.restarts.length], [0, 0], `${name}: C is at its limit`)
    w.signIn('B')
    await looks(w, 15 * MIN)
    assert.equal(w.restarts.length, reads === 'fail' && daemon === null ? 0 : 1, `${name}: B is free`)
  }
})

test('round 13: the file that names the login signed in cannot be read, or is half written, when the owner is back on the login at its limit: that is no answer, so nothing is pressed or restarted, and a free login counts once it can be read', async () => {
  for (const file of ['held', 'half written'] as const) for (const waited of [false, true]) {
    const name = `${file}${waited ? ', a restart waits since an Enter on the free login' : ''}`
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT + 10 * SEC), request: requestLine(REQUEST_AT, 'C'), restart: true, onEnter: refusedAgain })
    await w.look()
    w.daemonSays('C')
    if (waited) {
      leftOut(w, w.now())
      for (let i = 0; i < 3 && w.entered() === 0; i++) await w.look(w.now() + 75 * SEC)
      writtenJustNow(w)
    }
    const entered = w.entered()
    w.signIn('C')
    const whole = w.fs.readFile(w.accountPath)!
    let held = true
    if (file === 'held') failReads(w, w.accountPath, () => held)
    else w.fs.writeFile(w.accountPath, whole.slice(0, 40))
    await looks(w, 2 * HOUR)
    assert.deepEqual([w.entered(), w.restarts.length, w.record().loginProofOff], [entered, 0, undefined], `${name}: C is at its limit`)
    held = false
    w.signIn('B')
    await looks(w, 15 * MIN)
    assert.equal(w.restarts.length, 1, `${name}: B is free`)
  }
})
test('round 13: the Helper never knew the login of the stop and the daemon\'s record is from before the sign in to it: back on the login the refused request names nothing is restarted, and any other one is', async () => {
  const start = async () => {
    const w = night({ platform: 'linux', logins: [[LIMIT_AT - 10 * SEC, 'A']], calmFile: null, file: accountFile('A', LIMIT_AT - 10 * SEC), request: requestLine(REQUEST_AT, 'A'), restart: true, onEnter: refusedAgain })
    noReadBefore(w)
    const failed = { ok: false, why: 'failed' }
    w.ctx.readAccount = Object.assign(() => failed, w.ctx.readAccount, { fresh: async () => failed, after: () => null })
    await w.look()
    w.daemonSays('B')
    return w
  }
  for (const [then, restarts] of [['A', 0], ['B', 1], ['C', 1]] as const) {
    const w = await start()
    w.signIn('C')
    leftOut(w, w.now())
    assert.match((await w.look(w.now() + 75 * SEC)).held, /leaves HOAI out/)
    writtenJustNow(w)
    assert.deepEqual([w.entered(), w.record().lastEnterAccount], [1, null])
    w.signIn(then)
    const last = await looks(w, 40 * MIN)
    assert.deepEqual([w.entered(), w.restarts.length], [1, restarts], `then ${then}`)
    if (restarts) continue
    assert.deepEqual([last.outcome, last.noLogin, w.record().loginProofOff, w.record().limitRestart], ['limited', 'the_same_login', undefined, undefined], 'nothing written off, no try spent')
    w.signIn('C')
    await looks(w, 5 * MIN)
    assert.equal(w.restarts.length, 1, 'C is free')
  }
  // The owner never left A.
  for (const screen of [PICKER, pointerOn('3. Upgrade')]) {
    const w = await start()
    w.show(screen)
    await looks(w, 3 * HOUR)
    assert.deepEqual([w.entered(), w.restarts.length], [0, 0], 'A is at its limit and still signed in')
    w.signIn('C')
    await looks(w, 15 * MIN)
    assert.equal(w.restarts.length, 1, 'C is free')
  }
})

test('round 13: one person with two organizations, and the Helper never knew the login of the stop: the refused request names that person on both, so the account file and the daemon\'s record say which one is at its limit, and the other one is still freed', async () => {
  const cases: Array<[string, { earlier?: Name; since?: number; looked?: boolean }]> = [
    ['the session had been on that person for minutes', { earlier: 'A' }],
    ['the first message of a session', {}],
    ['the owner was on somebody else, tried this login and was refused', { earlier: 'B', since: LIMIT_AT - 40 * SEC }],
    ['the owner switched before the Helper looked for the first time', { looked: false }],
    ['the same, and the session had been on somebody else', { looked: false, earlier: 'B', since: LIMIT_AT - 40 * SEC }],
  ]
  for (const [name, { earlier, since = LIMIT_AT - 3 * HOUR, looked = true }] of cases) {
    const w = night({ platform: 'linux', logins: [], calmFile: earlier === 'B' ? accountFile('B', LIMIT_AT - 5 * HOUR) : null, request: earlier ? `${requestLine(LIMIT_AT - 5 * MIN, earlier)}\n${requestLine(REQUEST_AT, 'A')}` : requestLine(REQUEST_AT, 'A'), file: looked ? accountFile('A', since) : accountFile('A2', LIMIT_AT + 5 * SEC), restart: true, onEnter: refusedAgain })
    noReadBefore(w)
    readsFail(w)
    if (looked) {
      await w.look()
      w.daemonSays('A')
      await looks(w, 10 * MIN)
      assert.deepEqual([w.entered(), w.restarts.length], [0, 0], `${name}: A is at its limit`)
      w.signIn('A2')
    } else {
      await w.look()
      w.daemonSays('A')
    }
    await looks(w, 10 * MIN)
    assert.deepEqual([w.entered(), w.restarts.length], [1, 1], `${name}: the other organization is free`)
  }
})
test('round 13: a restart failed, its owner starts the agent by hand on another person\'s login, which is refused too, and then signs in to that person\'s other organization: that one is free', async () => {
  const w = night({ logins: [], file: accountFile('B', LIMIT_AT - 3 * HOUR), calmFile: accountFile('B', LIMIT_AT - 3 * HOUR), request: requestLine(REQUEST_AT, 'B'), screen: pointerOn('3. Upgrade'), restart: 'fails' })
  w.signInAt('B', LIMIT_AT - 3 * HOUR)
  await looks(w, 5 * MIN)
  w.signIn('A')
  await looks(w, 5 * MIN)
  assert.deepEqual([w.restarts.length, w.record().limitRestart.stop], [1, { at: iso(LIMIT_AT), account: tokenOf('B') }])
  w.append(`${requestLine(w.now() + SEC, 'A')}\n${limitLine(w.now() + 2 * SEC)}`)
  writtenJustNow(w)
  w.show(PICKER)
  await looks(w, 2 * HOUR)
  assert.deepEqual([w.entered(), w.restarts.length], [0, 1], 'A is at its limit too')
  w.signIn('A2')
  await looks(w, 15 * MIN)
  assert.equal(w.entered(), 1, 'the other organization is free')
})
test('round 13: one person with two organizations, and the restart on the free one failed: one more message of the old session is refused, and the other two tries are still made', async () => {
  const w = night({ logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
  await looks(w, 5 * MIN)
  w.signIn('A2')
  await looks(w, 5 * MIN)
  assert.equal(w.restarts.length, 1)
  w.append(`${requestLine(w.now() + SEC, 'A')}\n${limitLine(w.now() + 2 * SEC)}`)
  writtenJustNow(w)
  await looks(w, 2 * HOUR)
  assert.deepEqual([w.entered(), w.restarts.length], [0, 3])
})
test('round 13: what the account file proved for the stop is kept through one more refusal after a restart that failed: back on that login nothing is restarted', async () => {
  const w = night({ platform: 'linux', logins: [], calmFile: null, file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
  noReadBefore(w)
  readsFail(w)
  await w.look()
  w.daemonSays('B')
  await looks(w, 5 * MIN)
  assert.equal(w.restarts.length, 0, 'A is at its limit')
  w.signIn('A2')
  await looks(w, 5 * MIN)
  assert.equal(w.restarts.length, 1, 'its first try')
  w.append(`${requestLine(w.now() + SEC, 'A')}\n${limitLine(w.now() + 2 * SEC)}`)
  writtenJustNow(w)
  await looks(w, 5 * MIN)
  assert.equal(w.record().refusals.length, 2, 'the stop and the last refusal')
  w.signIn('A')
  await looks(w, 2 * HOUR)
  assert.equal(w.restarts.length, 1, 'A still is')
  w.signIn('A2')
  await looks(w, 5 * MIN)
  assert.equal(w.restarts.length, 2, 'A2 is free')
})
test('round 13: a damaged list of refusals, or a name in it of a kind not known here, is no proof: with the limited login still signed in nothing goes out, and the list is written anew', async () => {
  const damaged: any[] = [...['', 'on:v2:0123', `login:${'0'.repeat(32)}`, 5, undefined].map((login) => (one: any) => ({ ...one, login })), (one: any) => ({ ...one, at: 'yesterday' }), (one: any) => ({ ...one, until: null }), () => null, () => 'x']
  for (const damage of damaged) {
    const w = night({ platform: 'linux', logins: [], calmFile: null, file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: true, onEnter: refusedAgain })
    noReadBefore(w)
    readsFail(w)
    await w.look()
    w.daemonSays('A')
    await looks(w, 5 * MIN)
    const watch = JSON.parse(w.fs.readFile(w.watchPath)!)
    const good = watch.agents['912'].refusals
    const name = JSON.stringify(damage(good[0]))
    assert.match(good[0].login, /^on:/)
    watch.agents['912'] = { ...watch.agents['912'], limitAt: iso(LIMIT_AT), refusals: good.map(damage) }
    w.fs.writeFile(w.watchPath, JSON.stringify(watch))
    await looks(w, 5 * MIN)
    assert.deepEqual([w.entered(), w.restarts.length], [0, 0], `${name}: A is at its limit and still signed in`)
    assert.deepEqual(w.record().refusals, good, name)
  }
})
test('round 13: one person with two organizations: the owner was on the limited one for a moment and the reads around it named the free one, but the daemon\'s record names the limited one: back on it nothing is pressed or restarted', async () => {
  for (const screen of [PICKER, pointerOn('3. Upgrade')]) for (const forgets of [false, true]) {
    const name = `${screen === PICKER ? 'the pointer on the safe choice' : 'the pointer elsewhere'}${forgets ? ', the Helper started again' : ''}`
    const w = night({ platform: 'linux', logins: [[0, 'A2']], calmFile: accountFile('A2', LIMIT_AT - 3 * HOUR), file: accountFile('A2', LIMIT_AT + 10 * SEC), request: requestLine(REQUEST_AT, 'A'), restart: true, onEnter: refusedAgain, screen })
    await w.look()
    assert.equal(w.record().limitAccount.token, tokenOf('A2'), name)
    w.daemonSays('A')
    if (forgets) w.ctx.readAccount.ids.clear()
    w.signIn('A')
    await looks(w, 2 * HOUR)
    assert.deepEqual([w.entered(), w.restarts.length], [0, 0], `${name}: A is at its limit`)
    w.signIn('B')
    await looks(w, 15 * MIN)
    assert.equal(w.restarts.length, 1, `${name}: B is free`)
  }
})
test('round 13: the owner was on a login at its limit for a moment, the Helper was started again since, and no word of the daemon\'s helps: the login it wrote down is learned again while it is signed in, so back on the limited one nothing goes out', async () => {
  for (const daemon of [null, 'B'] as const) {
    const w = night({ platform: 'linux', logins: [[0, 'B']], calmFile: accountFile('B', LIMIT_AT - 3 * HOUR), file: accountFile('B', LIMIT_AT + 10 * SEC), request: requestLine(REQUEST_AT, 'A'), restart: true, onEnter: refusedAgain })
    await w.look()
    assert.equal(w.record().limitAccount.token, tokenOf('B'))
    if (daemon) w.daemonSays(daemon)
    w.ctx.readAccount.ids.clear()
    await looks(w, 5 * MIN)
    w.signIn('A')
    await looks(w, 2 * HOUR)
    assert.deepEqual([w.entered(), w.restarts.length], [0, 0], `the daemon's record ${daemon}: A is at its limit`)
  }
})
test('round 13: the account file dates the sign in to the login in use before the refused request, and that request names its person: this is the login at its limit, whatever the daemon\'s record from before that sign in says', async () => {
  // Ten seconds before the stop the owner went from one organization to the other, or from another person. They never left.
  for (const earlier of ['A2', 'B'] as const) for (const screen of [PICKER, pointerOn('3. Upgrade')]) {
    const name = `${earlier}, ${screen === PICKER ? 'the pointer on the safe choice' : 'the pointer elsewhere'}`
    const w = night({ platform: 'linux', logins: [[LIMIT_AT - 10 * SEC, 'A']], calmFile: null, file: accountFile('A', LIMIT_AT - 10 * SEC), request: `${requestLine(LIMIT_AT - 5 * MIN, earlier)}\n${requestLine(REQUEST_AT, 'A')}`, restart: true, onEnter: refusedAgain, screen })
    noReadBefore(w)
    readsFail(w)
    await w.look()
    // The first look of a Helper that finds the record of one from before that note, with the daemon's record there already.
    const watch = JSON.parse(w.fs.readFile(w.watchPath)!)
    delete watch.agents['912'].refusals
    w.fs.writeFile(w.watchPath, JSON.stringify(watch))
    w.daemonSays(earlier)
    await looks(w, 3 * HOUR)
    assert.deepEqual([w.entered(), w.restarts.length], [0, 0], `${name}: A is at its limit and still signed in`)
    w.signIn(earlier)
    await looks(w, 15 * MIN)
    assert.equal(w.restarts.length, 1, `${name}: ${earlier} is free, though the daemon's record names it`)
  }
  // The Helper knew that login too, and only its later reads fail. The daemon's record is no reason for an Enter here either.
  const w = night({ platform: 'linux', logins: [[0, 'A']], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: true, onEnter: refusedAgain })
  await w.look()
  assert.equal(w.record().limitAccount.token, tokenOf('A'))
  w.daemonSays('B')
  readsFail(w)
  await looks(w, 3 * HOUR)
  assert.deepEqual([w.entered(), w.restarts.length], [0, 0], 'the note, the request and the account file all name A')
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

// -- round 14 (checker A on a8087e247b) --------------------------------------------------------------------------------

test('round 14: the daemon\'s record is from before the sign in to the limited login, and names the one in use again. The first refused request has left the end of the transcript by the next refusal: what the account file proved for the stop still says whose limit it was', async () => {
  for (const daemon of ['B', 'A', null] as const) for (const hold of [true, false]) for (const [named, restarts] of [['A', 1], ['B', 0]] as const) {
    const name = `the daemon says ${daemon}, ${hold ? 'held' : 'not held'}, refused on ${named}`
    const when = LIMIT_AT - 10 * SEC
    const w = night({ platform: 'linux', logins: [[0, 'B'], [when, 'A']], calmFile: accountFile('B', LIMIT_AT - 3 * HOUR), file: accountFile('A', when), restart: true, onEnter: refusedOn(named, RESETS_AT, { turn: true, long: true }) })
    await w.look()
    assert.match(w.record().refusals[0].login, /^on:/, 'proved at the first look')
    if (daemon) w.daemonSays(daemon)
    if (hold) leftOut(w, w.now())
    w.signIn('B')
    await looks(w, 5 * MIN)
    writtenJustNow(w)
    await looks(w, 40 * MIN)
    assert.deepEqual([w.entered(), w.restarts.length], [1, restarts], name)
  }
})

test('round 14: a restart failed, and the new login was refused too. While the last question before the next try is asked its owner signs in to that login again: both refusals count, so nothing goes out and no try is spent', async () => {
  for (const latest of ['A', 'B'] as const) for (const to of ['A', 'B', 'C'] as const) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
    await looks(w, 5 * MIN)
    w.signIn('B')
    await looks(w, 5 * MIN)
    assert.equal(w.restarts.length, 1)
    w.append(`${requestLine(w.now() + SEC, latest)}\n${limitLine(w.now() + 2 * SEC)}`)
    writtenJustNow(w)
    await looks(w, 5 * MIN)
    w.signIn('C')
    // Another person's refusal is a stop of its own, whose first try is due at once: at the second look, for the Helper reads who is
    // signed in once a minute (round 17).
    if (latest === 'B') await w.look(w.now() + 75 * SEC)
    else while (w.now() < w.restarts[0]! + 29 * MIN - 15 * SEC) await w.look(w.now() + 75 * SEC)
    assert.equal(w.restarts.length, 1, 'the next try is not due yet')
    const { fresh } = w.ctx.readAccount
    let asked = 0
    w.ctx.readAccount.fresh = async (...args: any[]) => {
      if (asked++ === 0) w.signIn(to)
      return fresh(...args)
    }
    const out = await w.look(w.now() + 75 * SEC)
    const limited = to === 'A' || to === latest
    assert.deepEqual([asked, w.restarts.length, w.record().limitRestart.tries], [1, limited ? 1 : 2, limited || latest === 'B' ? 1 : 2], `last refused on ${latest}, then ${to}`)
    if (limited) assert.deepEqual([out.outcome, out.noLogin], ['limited', 'the_same_login'], `last refused on ${latest}, then ${to}`)
  }
})

test('round 14: the restart right after a refused Enter did not go out: the login change is good for the other two tries, half an hour apart, and is written off only after the third, or once the new login is refused itself', async () => {
  for (const [fails, later, tries, back] of [[1, null, 2, true], [2, null, 3, true], [3, null, 3, false], [1, 'A', 2, true], [1, 'B', 1, false]] as const) for (const hold of [false, true]) {
    const name = `${fails} failed, ${later ? `then refused on ${later}` : 'no other refusal'}${hold ? ', after a wait' : ''}`
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: true, onEnter: refusedOn('A') })
    const made: number[] = []
    const { restart } = w.ctx
    w.ctx.restart = async (...args: any[]) => (made.push(w.now()) <= fails ? { how: 'failed', message: 'busy', restartedAtMs: null, ok: false, back: false } : restart(...args))
    await looks(w, 5 * MIN)
    if (hold) leftOut(w, w.now())
    w.signIn('B')
    let out: any
    while (made.length === 0) {
      const entered = w.entered()
      out = await w.look(w.now() + 75 * SEC)
      if (w.entered() > entered) writtenJustNow(w)
      assert.ok(w.now() < LIMIT_AT + HOUR, name)
    }
    assert.deepEqual([out.outcome, out.failed, w.record().loginProofOff, w.record().limitRestart.tries], ['restart_due', true, undefined, 1], name)
    assert.match(freeLimitResult(out).detail, /The Helper pressed Enter once\. Claude still showed the limit\. The last restart did not work\. Tap Restart, or wait up to half an hour/)
    assert.equal(w.fs.readFile(w.noticePath), null, 'its owner is told when it is back, or when only the reset is left')
    out = await w.look(w.now() + 75 * SEC)
    assert.deepEqual([out.outcome, out.failed, w.record().loginProofOff], ['restart_due', true, undefined], `${name}: a look while the next try is ahead`)
    if (later) w.append(`${requestLine(w.now() + SEC, later)}\n${limitLine(w.now() + 2 * SEC)}`)
    writtenJustNow(w)
    const until = w.now() + 2 * HOUR
    while (made.length < tries && w.now() < until) out = await w.look(w.now() + 75 * SEC)
    if (fails === 3) assert.deepEqual([out.outcome, JSON.parse(w.fs.readFile(w.noticePath)!).notRestarted], ['cannot_restart', true], `${name}: no try is left, and its owner is told at that look`)
    while (w.now() < until) out = await w.look(w.now() + 75 * SEC)
    assert.deepEqual([made.length, w.restarts.length, w.entered()], [tries, back ? 1 : 0, 1], name)
    for (let i = 1; i < made.length; i++) assert.ok(made[i]! - made[i - 1]! >= 30 * MIN, `${name}: half an hour apart`)
    assert.equal(w.record().loginProofOff === undefined, back, name)
    assert.equal(JSON.parse(w.fs.readFile(w.noticePath)!).outcome, back ? 'restarted' : fails === 3 ? 'not_taken' : 'still_limited', name)
  }
})

test('round 14: the Helper wrote down the wrong login for the stop, and an Enter went out on a third one. Back on the login of that note, which is free, the restart is made: the refused request and the other record of the stop both name somebody else', async () => {
  for (const long of [false, true]) for (const silent of [false, true]) for (const [back, restarts] of [['A', 1], ['B', 1], ['C', 0]] as const) {
    const name = `${long ? 'a long turn' : 'a short turn'}, ${silent ? 'the reads fail by then' : 'the reads answer'}, then ${back}`
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT + 10 * SEC), request: requestLine(REQUEST_AT, 'C'), restart: true, onEnter: refusedOn('C', RESETS_AT, { turn: true, long }) })
    await w.look()
    assert.equal(w.record().limitAccount.token, tokenOf('A'), 'the reads around the stop')
    w.daemonSays('C')
    if (silent) readsFail(w)
    w.signIn('B')
    leftOut(w, w.now())
    await looks(w, 4 * MIN)
    writtenJustNow(w)
    assert.deepEqual([w.entered(), w.record().lastEnterOwnRead], [1, !silent], name)
    w.signIn(back)
    await looks(w, 40 * MIN)
    assert.deepEqual([w.entered(), w.restarts.length, w.record().loginProofOff], [1, restarts, undefined], name)
  }
})

test('round 14: a note of the stop is not wrong on the word of the refused request alone, and with a note that is wrong a reader that answers "signed out" still holds the restart back', async () => {
  for (const [name, daemon, signedOut, restarts] of [['two records say so', 'C', false, 1], ['the request alone', 'A', false, 0], ['signed out by the reader', 'C', true, 0]] as const) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT + 10 * SEC), request: requestLine(REQUEST_AT, 'C'), restart: true, onEnter: refusedOn('C', RESETS_AT, { turn: true }) })
    await w.look()
    w.daemonSays(daemon)
    readsFail(w)
    w.signIn('B')
    leftOut(w, w.now())
    await looks(w, 4 * MIN)
    writtenJustNow(w)
    assert.deepEqual([w.entered(), w.record().lastEnterOwnRead], [1, false], name)
    w.signIn('A')
    const out = { ok: false, why: 'signed_out' }
    if (signedOut) w.ctx.readAccount = Object.assign(() => out, w.ctx.readAccount, { fresh: async () => out })
    await looks(w, 40 * MIN)
    assert.equal(w.restarts.length, restarts, name)
  }
})

test('round 14: one person with two organizations: the Helper wrote one down for the stop, and by its date the account file proved the other. Neither is taken for free, a third login is', async () => {
  for (const [back, restarts] of [['A2', 0], ['A', 0], ['C', 1]] as const) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: true, onEnter: refusedOn('A') })
    await w.look()
    assert.match(w.record().refusals[0].login, /^on:/, back)
    const watch = JSON.parse(w.fs.readFile(w.watchPath)!)
    watch.agents['912'].limitAccount.token = tokenOf('A2')
    w.fs.writeFile(w.watchPath, JSON.stringify(watch))
    w.signIn('B')
    leftOut(w, w.now())
    await looks(w, 4 * MIN)
    writtenJustNow(w)
    assert.equal(w.entered(), 1, back)
    w.signIn(back)
    await looks(w, 40 * MIN)
    assert.equal(w.restarts.length, restarts, back)
  }
})

test('round 14: the refused request is out of reach for a while, and the account file proved the login of the stop. Its owner is back on that login for a while, or on the same person\'s other one that the Helper wrote down, then on a third one: the login change is not used up meanwhile', async () => {
  for (const back of ['A', 'A2'] as const) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: true, onEnter: refusedOn('A', RESETS_AT, { long: true }) })
    let outOfReach = true
    longReadsFail(w, () => outOfReach)
    await w.look()
    if (back === 'A2') {
      const watch = JSON.parse(w.fs.readFile(w.watchPath)!)
      watch.agents['912'].limitAccount.token = tokenOf('A2')
      w.fs.writeFile(w.watchPath, JSON.stringify(watch))
    }
    w.signIn('B')
    leftOut(w, w.now())
    while (w.entered() === 0) await w.look(w.now() + 75 * SEC)
    writtenJustNow(w)
    w.signIn(back)
    await looks(w, 30 * MIN)
    assert.deepEqual([w.restarts.length, w.record().loginProofOff], [0, undefined], back)
    outOfReach = false
    w.signIn('C')
    await looks(w, 5 * MIN)
    assert.equal(w.restarts.length, 1, back)
  }
})

test('round 14: a restart failed, the new login was refused too, and an Enter went out on a third one before the next try was due. That try is made all the same: not on either refused login, but on the third one', async () => {
  for (const [back, restarts] of [['B', 0], ['A', 0], ['C', 1]] as const) {
    let fails = 2
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: true, onEnter: refusedOn('B') })
    const { restart } = w.ctx
    w.ctx.restart = async (...args: any[]) => (fails-- > 0 ? { how: 'failed', message: 'busy', restartedAtMs: null, ok: false, back: false } : restart(...args))
    await looks(w, 5 * MIN)
    w.signIn('B')
    await looks(w, 5 * MIN)
    assert.deepEqual([fails, w.record().limitRestart.tries], [1, 1], back)
    w.append(`${requestLine(w.now() + SEC, 'B')}\n${limitLine(w.now() + 2 * SEC)}`)
    writtenJustNow(w)
    await looks(w, 4 * MIN)
    w.signIn('C')
    // The refusal of the new login is a stop of its own, whose first try is due at once (round 17). It fails too.
    await looks(w, 3 * MIN)
    assert.deepEqual([fails, w.record().limitRestart.tries], [0, 1], back)
    w.show(PICKER)
    let out: any
    while (w.entered() === 0) out = await w.look(w.now() + 75 * SEC)
    writtenJustNow(w)
    assert.deepEqual([out.outcome, out.failed, w.record().loginProofOff], ['restart_due', true, undefined], `${back}: the next try is not due yet, but it is left`)
    assert.deepEqual([w.entered(), w.record().lastEnterAccount, w.record().lastEnterStopAt], [1, tokenOf('A'), iso(LIMIT_AT)], `${back}: kept with the stop it was pressed for`)
    w.signIn(back)
    await looks(w, 40 * MIN)
    assert.deepEqual([w.entered(), w.restarts.length], [1, restarts], back)
  }
})

test('round 14: while the next try is ahead its owner signs in to the limited login again: a look says that, and not that it tries again by itself. On the new login the try is made', async () => {
  let fails = 1
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: true, onEnter: refusedOn('A') })
  const { restart } = w.ctx
  w.ctx.restart = async (...args: any[]) => (fails-- > 0 ? { how: 'failed', message: 'busy', restartedAtMs: null, ok: false, back: false } : restart(...args))
  await looks(w, 5 * MIN)
  w.signIn('B')
  while (fails > 0) await w.look(w.now() + 75 * SEC)
  writtenJustNow(w)
  w.signIn('A')
  await looks(w, 5 * MIN)
  const out = await w.look(w.now() + 75 * SEC)
  assert.deepEqual([out.outcome, out.noLogin, out.failed], ['limited', 'the_same_login', undefined])
  await looks(w, 40 * MIN)
  assert.deepEqual([w.restarts.length, w.record().loginProofOff], [0, undefined], 'no try on the limited login, and nothing is written off')
  w.signIn('B')
  await looks(w, 5 * MIN)
  assert.deepEqual([w.restarts.length, w.record().limitRestart.tries], [1, 2])
})

test('round 14: the end of the transcript begins between the first refusal and the request before it: that request is looked for further up', async () => {
  const pad = (ms: number, size: number) => JSON.stringify({ type: 'user', timestamp: iso(ms + SEC), message: { role: 'user', content: 'x'.repeat(size) } })
  const cutAfter = (after: (ms: number) => string) => (ms: number) => `${pad(ms, 256 * 1024 - 40 - `${limitLine(LIMIT_AT)}\n${pad(ms, 0)}\n${after(ms)}\n`.length)}\n${after(ms)}`
  const isCut = (w: ReturnType<typeof night>, name: string) => {
    const tail = w.fs.readTail(w.transcriptPath, 256 * 1024)!
    assert.deepEqual([w.entered(), tail.includes(iso(LIMIT_AT)), tail.includes(iso(REQUEST_AT))], [1, true, false], name)
  }
  const when = LIMIT_AT - 10 * SEC
  for (const [named, restarts] of [['A', 1], ['B', 0]] as const) {
    const w = night({ platform: 'linux', logins: [[0, 'B'], [when, 'A']], calmFile: accountFile('B', LIMIT_AT - 3 * HOUR), file: accountFile('A', when), restart: true, onEnter: cutAfter(refusedOn(named, RESETS_AT)) })
    await w.look()
    w.daemonSays('B')
    w.signIn('B')
    leftOut(w, w.now())
    while (w.entered() === 0) await w.look(w.now() + 75 * SEC)
    writtenJustNow(w)
    isCut(w, `refused on ${named}`)
    await looks(w, 60 * MIN)
    assert.equal(w.restarts.length, restarts, `refused on ${named}`)
  }
  // The Helper wrote down A for a stop of C's: that this note is wrong is known from that request too.
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT + 10 * SEC), request: requestLine(REQUEST_AT, 'C'), restart: true, onEnter: cutAfter(refusedOn('C', RESETS_AT, { turn: true })) })
  await w.look()
  w.daemonSays('C')
  w.signIn('B')
  leftOut(w, w.now())
  while (w.entered() === 0) await w.look(w.now() + 75 * SEC)
  writtenJustNow(w)
  isCut(w, 'a wrong note')
  w.signIn('A')
  await looks(w, 40 * MIN)
  assert.equal(w.restarts.length, 1, 'a wrong note')
})

test('round 14: the login of the stop is known, and its request is out of reach: a daemon\'s record that names the login in use now does not make a refusal of that login the stop\'s own', () => {
  const transcript = [limitLine(LIMIT_AT), requestLine(LIMIT_AT + 5 * MIN, 'B'), limitLine(LIMIT_AT + 5 * MIN + SEC)].join('\n')
  const another = (account: string | null) => refusedAnotherPerson({ transcript, limitAtMs: LIMIT_AT + 5 * MIN + SEC, stopAtMs: LIMIT_AT, accountFile: accountFile('B', LIMIT_AT + MIN), account, stopIsNow: true, ids: null })
  assert.deepEqual([another(tokenOf('A')), another(null)], [true, false], 'with no login known the daemon\'s word is all there is')
})

test('round 14: the login refused since the stop is held back for the minute after its reset too, in which this computer\'s clock may be ahead', async () => {
  // The reset stands in one of two fields.
  const other = JSON.stringify({ ...JSON.parse(limitLine(LIMIT_AT + 5 * MIN + SEC)), apiErrorParams: undefined, quotaLimits: { resetsAt: RESETS_AT / 1000 } })
  for (const refusal of [limitLine(LIMIT_AT + 5 * MIN + SEC), other]) {
    const transcript = [requestLine(REQUEST_AT, 'A'), limitLine(LIMIT_AT), requestLine(LIMIT_AT + 5 * MIN, 'B'), refusal].join('\n')
    const at = (now: number) => refusedToo({ refusals: refusalsIn(transcript).refusals, stopAtMs: LIMIT_AT, now, accountFile: accountFile('B', LIMIT_AT + MIN), loginName: null, account: tokenOf('A'), stopIsNow: false, ids: null })
    assert.deepEqual([RESETS_AT - 1, RESETS_AT, RESETS_AT + 59 * SEC, RESETS_AT + MIN].map(at), [true, true, true, false])
  }
})

test('round 14: the Helper is cut off in the middle of the restart after an Enter: the try is spent, the login change is not, so the two tries left are made', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: 'fails', onEnter: refusedOn('A') })
  const { restart } = w.ctx
  const cut: string[] = []
  w.ctx.restart = async (...args: any[]) => {
    cut.push(w.fs.readFile(w.watchPath)!)
    return restart(...args)
  }
  await looks(w, 5 * MIN)
  w.signIn('B')
  while (w.entered() === 0) await w.look(w.now() + 75 * SEC)
  writtenJustNow(w)
  // What the disk held at that moment is all that a Helper that starts again knows.
  w.fs.writeFile(w.watchPath, cut[0]!)
  const { limitRestart: cutOff, loginProofOff } = w.record()
  assert.deepEqual([cutOff.tries, cutOff.back, cutOff.failed, loginProofOff.afterTry], [1, undefined, undefined, cutOff.at], 'one write has the try and the proof it writes off')
  await looks(w, 3 * HOUR)
  assert.deepEqual([w.restarts.length, w.entered(), w.record().loginProofOff !== undefined], [3, 1, true])
})

test('round 14: Claude Code leaves HOAI out while the next try is ahead: a look names that wait, during which the Restart button would not help either', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: true, onEnter: refusedOn('A') })
  w.ctx.restart = async () => {
    leftOut(w, w.now())
    return { how: 'failed', message: 'busy', restartedAtMs: null, ok: false, back: false }
  }
  await looks(w, 5 * MIN)
  w.signIn('B')
  let out: any
  while (w.entered() === 0) out = await w.look(w.now() + 75 * SEC)
  writtenJustNow(w)
  assert.match(freeLimitResult(out).detail, /^Not fixed yet: The Helper pressed Enter once, and after a slow start, Claude Code leaves HOAI out/)
  out = await w.look(w.now() + 75 * SEC)
  assert.match(freeLimitResult(out).detail, /^Not fixed yet: after a slow start, Claude Code leaves HOAI out/)
  out = await looks(w, 17 * MIN)
  assert.match(freeLimitResult(out).detail, /The last restart did not work/)
})

test('round 14: the long end of the transcript is read only for a refusal that the usual end of it does not join to the last one known, and once', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: 'fails', onEnter: refusedOn('A', RESETS_AT, { long: true }) })
  await looks(w, 5 * MIN)
  w.signIn('B')
  while (w.entered() === 0) await w.look(w.now() + 75 * SEC)
  writtenJustNow(w)
  await w.look(w.now() + 75 * SEC)
  const { readTail } = w.fs
  let long = 0
  w.fs.readTail = (path: string, bytes: number) => {
    if (bytes > 1024 * 1024) long++
    return readTail(path, bytes)
  }
  await looks(w, 10 * MIN)
  assert.equal(long, 0, 'nothing was written since the last look')
  refusedNext(w, 'A')
  await looks(w, 5 * MIN)
  assert.equal(long, 0, 'one more, right after the last one')
  muchElse(w, 310)
  refusedNext(w, 'A')
  await looks(w, 15 * MIN)
  assert.equal(long, 1, 'one more, after much else')
})

// -- round 15 (checker A on 52fb65a359) ---------------------------------------------------------------------------

/** What a look finds after the Helper was started again: a reader that knows nobody yet, over the login signed in then. */
function helperStartsAgain(w: ReturnType<typeof night>, signedIn: Name) {
  w.ctx.readAccount = peekAccount(createStatusReader({ now: w.now, read: async () => ({ read: true, signedIn: true, account: tokenOf(signedIn) }) }))
}
/** Looks until `ready`, the fake disk's clock put right after an Enter. */
async function looksUntil(w: ReturnType<typeof night>, ready: () => boolean, what: string) {
  const end = w.now() + 3 * HOUR
  let last: any
  while (!ready()) {
    assert.ok(w.now() < end, `never seen: ${what}`)
    const entered = w.entered()
    last = await w.look(w.now() + 75 * SEC)
    if (w.entered() > entered) writtenJustNow(w)
  }
  return last
}
/** Reads of more than the usual end of the transcript give null from now on, while `fails` says so. */
function longReadsFail(w: ReturnType<typeof night>, fails: () => boolean = () => true) {
  const { readTail } = w.fs
  const seen = { asked: 0, failed: 0 }
  w.fs.readTail = (path: string, bytes: number) => {
    if (path !== w.transcriptPath || bytes <= 1024 * 1024) return readTail(path, bytes)
    seen.asked++
    return fails() && ++seen.failed > 0 ? null : readTail(path, bytes)
  }
  return seen
}
/** One more message in the agent's session, on this login, and Claude refuses it. */
function refusedNext(w: ReturnType<typeof night>, name: Name | null, inMs = 0) {
  w.append(`${requestLine(w.now() + inMs + SEC, name)}\n${limitLine(w.now() + inMs + 2 * SEC)}`)
  writtenJustNow(w)
}
/** What a check up says of this agent where nothing else is wrong with it. */
const checkupWords = (now: number, limitFree: unknown) =>
  checkupPass({
    now, assistantId: '912', claudeAlive: true, daemonAlive: true, descendants: [], agentState: null, stateFresh: false, activityMs: [now - HOUR], beaconHeartbeatAtMs: now - 10 * SEC,
    launchStatus: null, hasSupervisor: true, hasLaunchRecipe: false, messagesDeliveredAtMs: null, lastTranscriptActivityAtMs: now - HOUR, stuckScreen: null, runningVersion: '0.92.89',
    installedVersion: '0.92.89', publishedVersion: '0.92.89', belowFloor: false, update: { jobDeadlineAtMs: null, validationPendingSinceMs: null, drainSinceMs: null, stagedNeverApplied: false },
    transcriptError: { kind: 'rate_limit', resetAt: iso(RESETS_AT) }, lastRestartAtMs: null, attempts: 0, limitFree,
  } as any) as { actions: any[] }
/** The session did this much else meanwhile. */
const muchElse = (w: ReturnType<typeof night>, kib: number) => {
  if (kib > 0) w.append(JSON.stringify({ type: 'user', timestamp: iso(w.now()), message: { role: 'user', content: 'x'.repeat(kib * 1024) } }))
}

test('round 15: the Helper is stopped right after any one of its writes around the restart that follows a refused Enter: whatever is on the disk then, every try that is left is made, three in all, and no second Enter', async () => {
  for (const when of ['at the look of the Enter', 'after a wait', 'at the second try', 'at the third try'] as const) {
    const start = async () => {
      const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: 'fails', onEnter: refusedOn('A') })
      await looks(w, 4 * MIN)
      const saves: Array<{ body: string; tries: number; spent: boolean }> = []
      const { rename } = w.fs
      w.fs.rename = (from: string, to: string) => {
        rename(from, to)
        const record = to === w.watchPath ? w.record() : null
        if (record?.lastEnterAt) saves.push({ body: w.fs.readFile(to)!, tries: record.limitRestart?.tries ?? 0, spent: record.loginProofOff !== undefined })
      }
      if (when === 'after a wait') leftOut(w, w.now())
      w.signIn('B')
      await looksUntil(w, () => w.restarts.length === (when === 'at the third try' ? 3 : when === 'at the second try' ? 2 : 1), when)
      return { w, saves }
    }
    const { length } = (await start()).saves
    assert.ok(length >= 2, `${when}: the Enter, and the try`)
    for (let i = 0; i < length; i++) {
      const { w, saves } = await start()
      const [save, made] = [saves[i]!, w.restarts.length]
      if (when === 'at the third try' && save.tries < 3) continue
      assert.ok(!(save.spent && save.tries === 0), `${when}, write ${i + 1} of ${length}: the login change is never written off without the try it is written off for`)
      w.fs.writeFile(w.watchPath, save.body)
      writtenJustNow(w)
      helperStartsAgain(w, 'B')
      await looks(w, 170 * MIN)
      assert.deepEqual([w.entered(), save.tries + w.restarts.length - made], [1, 3], `${when}, write ${i + 1} of ${length}`)
    }
  }
})

test('round 15: the restart went out and the Helper was stopped before it could write that down: a refusal after it is the new session\'s own, unless it names the person of the stop. Then the old session still stands, and so do the other tries', async () => {
  for (const [name, refused, launches] of [['the refusal names nobody, and the new session has a connector', null, 1], ['it names the new login', 'B', 1], ['it names the login of the stop', 'A', 2], ['no refusal', undefined, 2]] as const) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: true, onEnter: refusedOn('A') })
    const { restart } = w.ctx
    const launched: string[] = []
    w.ctx.restart = async (...args: any[]) => (launched.push(w.fs.readFile(w.watchPath)!) === 1 ? { how: 'marker', message: 'sent', restartedAtMs: w.now(), ok: true, back: false } : restart(...args))
    await looks(w, 5 * MIN)
    w.signIn('B')
    await looksUntil(w, () => launched.length === 1, name)
    // What the disk held as the restart went out is all that a Helper that starts again knows.
    w.fs.writeFile(w.watchPath, launched[0]!)
    if (refused === null) w.fs.writeFile(`${rowOf(w).credentialsPath}.lock`, JSON.stringify({ pid: 78, heartbeatAt: w.now() + SEC, bootedAt: w.now() + SEC }))
    if (refused !== undefined) refusedNext(w, refused)
    writtenJustNow(w)
    helperStartsAgain(w, 'B')
    await looks(w, 6 * HOUR)
    assert.deepEqual([w.entered(), launched.length], [1, launches], name)
  }
  // The Helper goes on, and knows that it went out: one restart on that login change, answered or not, and no second Enter.
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: true, onEnter: refusedOn('A') })
  let launched = 0
  w.ctx.restart = async () => (launched++, { how: 'marker', message: 'sent', restartedAtMs: w.now(), ok: true, back: false })
  await looks(w, 5 * MIN)
  w.signIn('B')
  await looks(w, 6 * HOUR)
  assert.deepEqual([w.entered(), launched], [1, 1])
})

test('round 15: a restart failed, and then Claude refuses a request that names nobody: no session was started, so that is the old one\'s, and the other two tries go out', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: 'fails', onEnter: refusedOn('A') })
  await looks(w, 5 * MIN)
  w.signIn('B')
  await looksUntil(w, () => w.restarts.length === 1, 'the first try')
  refusedNext(w, null)
  await looks(w, 3 * HOUR)
  assert.deepEqual([w.entered(), w.restarts.length], [1, 3])
})

test('round 15: a login Claude refused stays out until that refusal expires, however much was written to the transcript since, and also while the older part of it cannot be read', async () => {
  for (const [refused, restarts] of [['B', 1], ['A', 3]] as const) for (const kib of [0, 310, 8500]) for (const long of ['is read', 'fails from now on', 'fails at the look the try is due'] as const) {
    const name = `refused on ${refused}, ${kib} KiB since, the longer read ${long}`
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
    await looks(w, 4 * MIN)
    w.signIn('B')
    await looks(w, 5 * MIN)
    refusedNext(w, refused)
    await looks(w, 5 * MIN)
    w.signIn('C')
    muchElse(w, kib)
    refusedNext(w, 'C')
    await looks(w, 5 * MIN)
    w.signIn('B')
    w.append('{}')
    writtenJustNow(w)
    // C's refusal is a stop of its own, with tries of its own on a free B: one at once, one half an hour later (round 17).
    const due = () => w.restarts.at(-1)! + 30 * MIN
    longReadsFail(w, () => long === 'fails from now on' || (long !== 'is read' && w.now() >= due() && w.now() < due() + 75 * SEC))
    await looks(w, 42 * MIN)
    assert.deepEqual([w.entered(), w.restarts.length], [0, restarts], name)
  }
})

test('round 15: two logins were refused while the Helper was not running, the first of them far up the transcript by now. While that part cannot be read nothing goes out, on any login; then it is known who was refused', async () => {
  for (const kib of [310, 8500]) for (const [first, back, restarts] of [['B', 'B', 1], ['A', 'B', 2]] as const) {
    const name = `${kib} KiB, refused on ${first}, then on C, and back on ${back}`
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
    await looks(w, 4 * MIN)
    w.signIn('B')
    await looks(w, 5 * MIN)
    assert.equal(w.restarts.length, 1, name)
    refusedNext(w, first)
    muchElse(w, kib)
    refusedNext(w, 'C', 30 * SEC)
    w.signIn(back)
    let reads = false
    const long = longReadsFail(w, () => !reads)
    const out = await looks(w, 45 * MIN)
    assert.ok(long.failed > 0, name)
    assert.deepEqual([w.entered(), w.restarts.length, out.outcome], [0, 1, 'limited'], `${name}: nobody can say yet`)
    reads = true
    await looks(w, 5 * MIN)
    assert.deepEqual([w.entered(), w.restarts.length], [0, restarts], name)
    // Read once, and written down: not at every look.
    const asked = long.asked
    await looks(w, 20 * MIN)
    assert.equal(long.asked, asked, `${name}: that part of the transcript is not read again`)
  }
})

test('round 15: one rule says how long a refusal counts: until its own reset and the minute after it. Claude gave none: the hours or days such a limit lasts. A login that has answered since is free at once', async () => {
  const words = (line: string, text: string) => {
    const entry = JSON.parse(line)
    return JSON.stringify({ ...entry, apiErrorParams: undefined, message: { ...entry.message, content: [{ type: 'text', text }] } })
  }
  const cases: Array<[string, (atMs: number) => string[], number]> = [
    ['its own reset, two hours on', (ms) => [limitLine(ms + SEC, ms + 2 * HOUR)], 2 * HOUR + MIN],
    ['no reset, a session limit', (ms) => [words(limitLine(ms + SEC), "You've hit your session limit")], 5 * HOUR + MIN],
    ['no reset, a weekly limit', (ms) => [words(limitLine(ms + SEC), "You've hit your weekly limit")], 7 * 24 * HOUR],
    ['refused for two hours after it was refused until the reset of the stop', (ms) => [limitLine(ms + SEC), requestLine(ms + 2 * SEC, 'B'), limitLine(ms + 3 * SEC, ms + 2 * HOUR)], RESETS_AT - LIMIT_AT],
  ]
  for (const [name, lines, lastsMs] of cases) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
    await looks(w, 4 * MIN)
    w.signIn('B')
    await looks(w, 5 * MIN)
    const refusedAt = w.now()
    w.append([requestLine(refusedAt, 'B'), ...lines(refusedAt)].join('\n'))
    writtenJustNow(w)
    // The stop goes on, on a login nobody else is on: the session is refused on A again.
    w.append(`${requestLine(w.now() + 10 * SEC, 'A')}\n${limitLine(w.now() + 11 * SEC)}`)
    writtenJustNow(w)
    const until = Math.min(refusedAt + lastsMs, refusedAt + 10 * HOUR)
    while (w.now() + 6 * MIN < until) await w.look(w.now() + 5 * MIN)
    assert.equal(w.restarts.length, 1, `${name}: B is refused still`)
    const before = w.restarts.length
    await looks(w, 40 * MIN)
    assert.equal(w.restarts.length > before, lastsMs < 10 * HOUR, name)
    assert.equal(w.entered(), 0, name)
  }
  // B is refused, and answers again or does not. Then the agent stops on C, and its owner signs in to B.
  const answers: Array<[string, Name, boolean, number]> = [
    ['B has answered since', 'B', false, 1],
    ['somebody of that person has, with C signed in: it may have been their other organization', 'B', true, 0],
    ['only C has', 'C', true, 0],
  ]
  for (const [name, who, onC, restarts] of answers) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: true })
    await looks(w, 4 * MIN)
    w.signIn('B')
    refusedNext(w, 'B')
    await looks(w, 3 * MIN)
    if (onC) w.signIn('C')
    w.append(`${requestLine(w.now() + SEC, who)}\n${turnLine(w.now() + 9 * SEC)}`)
    writtenJustNow(w)
    await looks(w, 5 * MIN)
    if (!onC) w.signIn('C')
    refusedNext(w, 'C')
    await looks(w, 5 * MIN)
    const before = w.restarts.length
    w.signIn('B')
    await looks(w, 20 * MIN)
    assert.equal(w.restarts.length - before, restarts, name)
  }
})

test('round 15: a refusal that the account file proves to be on the login in use counts, also where the stop before it names the same person: no more tries on that login. On a free one they go on', async () => {
  // Signed in to C two seconds before the limit. The daemon's record is from before that and no status read answers, so nothing
  // on this computer says at first that the stop was C's.
  for (const reader of ['silent', 'answers again'] as const) for (const [then, restarts] of [['nobody', 1], ['B, and back', 1], ['B', 3]] as const) {
    const name = `${then}, the reader ${reader}`
    const w = night({ platform: 'linux', logins: [[0, 'A'], [LIMIT_AT - 2 * SEC, 'C']], file: accountFile('C', LIMIT_AT + 3 * MIN), request: requestLine(REQUEST_AT, 'C'), screen: pointerOn('3. Upgrade'), restart: 'fails', onEnter: refusedOn('C') })
    const reads = w.ctx.readAccount
    readsFail(w)
    await w.look()
    w.daemonSays('A')
    await looks(w, 7 * MIN)
    assert.equal(w.restarts.length, 1, `${name}: the first try`)
    w.show(PICKER)
    await looksUntil(w, () => w.entered() === 1, 'the Enter')
    await looks(w, 10 * MIN)
    // Its owner starts the agent by hand on C, and Claude refuses it there.
    refusedNext(w, 'C')
    w.daemonSays('C')
    if (reader !== 'silent') w.ctx.readAccount = reads
    await looks(w, 3 * MIN)
    if (then !== 'nobody') w.signIn('B')
    if (then === 'B, and back') {
      await looks(w, 3 * MIN)
      w.signIn('C')
    }
    await looks(w, 100 * MIN)
    assert.deepEqual([w.entered(), w.restarts.length], [1, restarts], name)
  }
})

test('round 15: the same where the refusal that is proven is the answer to the Enter: the restart after it does not go out on the login that was just refused', async () => {
  // Signed in to B 13 s before the limit; the daemon's record says A still.
  const w = night({ platform: 'linux', logins: [[0, 'A'], [LIMIT_AT - 13 * SEC, 'B']], file: accountFile('B', LIMIT_AT + MIN), request: requestLine(REQUEST_AT, 'B'), restart: 'fails', onEnter: refusedOn('B') })
  readsFail(w)
  await w.look()
  w.daemonSays('A')
  await looksUntil(w, () => w.entered() === 1, 'the Enter')
  await looks(w, 2 * HOUR)
  assert.deepEqual([w.entered(), w.restarts.length], [1, 0], 'B is at its limit')
  w.signIn('C')
  await looks(w, 5 * MIN)
  assert.equal(w.restarts.length, 1, 'C is not')
  // The file says at the look of the Enter that A was refused, and only then: A2 is signed in by the next one.
  const orgs = night({ platform: 'linux', logins: [], file: accountFile('B', LIMIT_AT - 3 * HOUR), calmFile: accountFile('B', LIMIT_AT - 3 * HOUR), request: requestLine(REQUEST_AT, 'B'), restart: 'fails', onEnter: refusedOn('A') })
  readsFail(orgs)
  await orgs.look()
  orgs.daemonSays('B')
  await looks(orgs, 3 * MIN)
  orgs.signIn('A')
  await looksUntil(orgs, () => orgs.entered() === 1, 'the Enter')
  assert.deepEqual(orgs.record().refusals.map((one: any) => typeof one.login), ['string', 'string'], 'both logins, at the look of the Enter')
})

test('round 15: a refusal in a new session is known to be the same person\'s as the stop once both were seen while that person was signed in, so the tries go on for a login that is free', async () => {
  const w = night({ platform: 'linux', logins: [[0, 'A'], [LIMIT_AT - 2 * SEC, 'C']], file: accountFile('C', LIMIT_AT + 3 * MIN), request: requestLine(REQUEST_AT, 'C'), restart: 'fails', onEnter: refusedOn('C') })
  readsFail(w)
  await w.look()
  w.daemonSays('A')
  await looksUntil(w, () => w.entered() === 1, 'the Enter')
  await looks(w, 10 * MIN)
  const other = 'synthetic-session-15'
  w.append(`${requestLine(w.now() + SEC, null, { sessionId: other, account: stampOf('C', other) })}\n${limitLine(w.now() + 2 * SEC).replace(SID, other)}`)
  writtenJustNow(w)
  await looks(w, 3 * MIN)
  assert.equal(w.restarts.length, 0, 'C is at its limit')
  w.signIn('B')
  await looks(w, 100 * MIN)
  assert.deepEqual([w.entered(), w.restarts.length], [1, 3], 'B is not')
})

test('round 15: the login is read once more right before a restart goes out: signed in to the limited one again, to a third one, signed out, or a file nobody can read just then, and the try that was written down for it is taken back', async () => {
  const flows = [['after a wait', PICKER], ['at the look of the Enter', PICKER], ['a screen no key is safe on', pointerOn('3. Upgrade')], ['no limit screen', IDLE]] as const
  for (const [flow, screen] of flows) for (const [to, atOnce, restarts] of [['A', 0, 0], ['B', 1, 1], ['C', 0, 1], ['signed out', 0, 0], ['held', 0, 1]] as const) {
    const name = `${flow}, then ${to}`
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen, restart: true, onEnter: refusedOn('A') })
    await looks(w, 5 * MIN)
    if (flow === 'after a wait') leftOut(w, w.now())
    if (screen === IDLE) writtenJustNow(w)
    w.signIn('B')
    const { rename, readFile } = w.fs
    let turned: number | null = null
    w.fs.rename = (from: string, dest: string) => {
      rename(from, dest)
      if (turned !== null || dest !== w.watchPath || !w.record()?.limitRestart) return
      turned = w.now()
      if (to === 'signed out') {
        w.fs.writeFile(w.accountPath, JSON.stringify({ numStartups: 8 }))
        const nobody = { ok: false, why: 'signed_out' }
        w.ctx.readAccount = Object.assign(() => nobody, w.ctx.readAccount, { fresh: async () => nobody })
      }
      else if (to === 'held') w.fs.readFile = ((path: string) => (path === w.accountPath && w.now() === turned ? null : readFile(path))) as typeof readFile
      else w.signIn(to)
    }
    const out = await looksUntil(w, () => turned !== null, name)
    assert.equal(w.restarts.length, atOnce, `${name}: at that look`)
    if (!atOnce) {
      assert.deepEqual([w.record().limitRestart, w.record().loginProofOff, w.fs.readFile(w.noticePath)], [undefined, undefined, null], `${name}: no try is spent, nothing is written off, and nobody is told`)
      assert.match(freeLimitResult(out).detail, to === 'A' ? /the one signed in right now, so it was not restarted/ : to === 'C' ? /The Claude login changed again just now, so it was not restarted yet/ : to === 'held' ? /could not read which Claude login is signed in/ : /Nobody is signed in to Claude/, name)
    }
    await looks(w, 42 * MIN)
    assert.deepEqual([w.restarts.length, w.entered()], [restarts, screen === PICKER ? 1 : 0], name)
  }
})

test('round 15: the try that did not go out cannot be taken back: nothing is restarted at that look, and it counts as a try, so two are left and never four in all', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: 'fails', onEnter: refusedOn('A') })
  await looks(w, 5 * MIN)
  w.signIn('B')
  const { rename, writeFile } = w.fs
  let turned: number | null = null
  w.fs.writeFile = (path: string, ...rest: any[]) => {
    if (path.startsWith(w.watchPath) && turned === w.now()) throw new Error('busy')
    return (writeFile as any)(path, ...rest)
  }
  w.fs.rename = (from: string, dest: string) => {
    rename(from, dest)
    if (turned !== null || dest !== w.watchPath || !w.record()?.limitRestart) return
    turned = w.now()
    w.signIn('A')
  }
  await looksUntil(w, () => turned !== null, 'the try')
  assert.deepEqual([w.restarts.length, w.record().limitRestart.tries], [0, 1])
  assert.match(w.logs.join('\n'), /its try could not be taken back/)
  await looks(w, HOUR)
  assert.equal(w.restarts.length, 0, 'A is at its limit')
  w.signIn('B')
  await looks(w, 3 * HOUR)
  assert.deepEqual([w.entered(), w.restarts.length, w.record().limitRestart.tries], [1, 2, 3])
})

test('round 15: three restarts did not go out, and nobody was refused but the first login: Fix and the owner\'s notice say that the Helper could not restart the agent, and to tap Restart. Not that Claude refuses the new login, nor that nothing was pressed', async () => {
  const COULD_NOT = /The Helper tried three times to restart the agent on another Claude login, and that did not work\. .*[Tt]ap Restart now/
  for (const [flow, screen] of [['after an Enter', PICKER], ['no limit screen', IDLE]] as const) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen, restart: 'fails', onEnter: refusedOn('A') })
    await looks(w, 5 * MIN)
    if (screen === IDLE) writtenJustNow(w)
    w.signIn('B')
    await looksUntil(w, () => w.restarts.length === 2, flow)
    const told: string[] = []
    const { rename } = w.fs
    w.fs.rename = (from: string, to: string) => {
      rename(from, to)
      if (to === w.noticePath) told.push(limitNoticeText(parseLimitNotice(w.fs.readFile(to))!))
    }
    let out: any = await looksUntil(w, () => w.restarts.length === 3, flow)
    assert.match(freeLimitResult(out).detail, COULD_NOT, `${flow}: the look of the third`)
    const notices = new Set<string>([w.fs.readFile(w.noticePath)!])
    for (let i = 0; i < 60; i++) {
      out = await w.look(w.now() + 75 * SEC)
      assert.match(freeLimitResult(out).detail, COULD_NOT, `${flow}: look ${i + 1} after the third`)
      assert.deepEqual([freeLimitResult(out).step, freeLimitResult(out).outcome], ['fail', 'not_fixed'], flow)
      notices.add(w.fs.readFile(w.noticePath)!)
    }
    assert.equal(notices.size, 1, flow)
    assert.deepEqual(told.map((text) => COULD_NOT.test(text)), [true], `${flow}: told once, at the third, and nothing else before it`)
    const notice = parseLimitNotice([...notices][0])!
    assert.match(limitNoticeText(notice), COULD_NOT, flow)
    assert.doesNotMatch(limitNoticeText(notice), /still refuses|waits for the limit/, flow)
    // The check up plans no limit step by then: its own words for the limit say the same.
    const row = listAgents({ home: w.ctx.home, env: {}, platform: 'linux', fs: w.fs, pidAlive: w.ctx.pidAlive, execSync: w.ctx.execSync, now: w.now(), uid: 501 }).find((a: any) => a.assistantId === '912')!
    const limitFree: any = limitFreeObservation(row, w.ctx)
    if (!limitFree.usageBack) {
      const { actions } = checkupWords(w.now(), limitFree)
      assert.match(actions.find((a: any) => a.causes.includes('C9')).ownerAction.text, COULD_NOT, flow)
    }
    // On the limited login again no restart would help: it says which login is signed in.
    w.signIn('A')
    await looks(w, 5 * MIN)
    out = await w.look(w.now() + 75 * SEC)
    assert.equal(out.outcome, 'limited', flow)
    assert.doesNotMatch(freeLimitResult(out).detail, COULD_NOT, flow)
    // And where the new login is refused itself, it is that.
    w.signIn('B')
    refusedNext(w, 'B')
    await looks(w, 5 * MIN)
    out = await w.look(w.now() + 75 * SEC)
    assert.equal(out.outcome, 'limited', flow)
    assert.equal(w.restarts.length, 3, flow)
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

test('round 15: the owner signs in to another organization of the same person: the old session\'s next refusal at the same reset says nothing of the new login, so its restarts go on, also where only the daemon names the login of the stop', async () => {
  const flows = [['the Enter is refused', PICKER, 1, 1], ['no key is safe', pointerOn('3. Upgrade'), 0, 3]] as const
  for (const since of ['before the first look', 'later'] as const) for (const reader of ['answers', 'silent'] as const) for (const [flow, screen, enters, restarts] of flows) {
    const name = `signed in ${since}, the reader ${reader}, ${flow}`
    const o: Parameters<typeof night>[0] = since === 'later' ? { logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR) } : { logins: [[SIGNED_IN_AT, 'A2']], file: accountFile('A2', SIGNED_IN_AT) }
    const w = night({ platform: 'linux', ...o, screen, restart: enters ? true : 'fails', onEnter: refusedOn('A') })
    if (reader === 'silent') readsFail(w)
    await w.look()
    w.daemonSays('A')
    if (since === 'later') {
      await looks(w, 5 * MIN)
      w.signIn('A2')
    }
    await looksUntil(w, () => (enters ? w.entered() : w.restarts.length) === 1, name)
    if (enters) {
      assert.equal(w.restarts.length, 1, `${name}: at the look of the Enter`)
    } else {
      await looks(w, 5 * MIN)
      refusedNext(w, 'A')
    }
    await looks(w, 100 * MIN)
    assert.deepEqual([w.entered(), w.restarts.length], [enters, restarts], name)
  }
})

test('round 15: a restart went out on the other organization and Claude refuses it there too, at the same reset: that one is the new login\'s own, and it is on the list', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: true, onEnter: refusedOn('A') })
  w.ctx.restart = async () => {
    w.restarts.push(w.now())
    return { how: 'marker', message: 'not back', restartedAtMs: w.now(), ok: true, back: false }
  }
  await looks(w, 5 * MIN)
  w.signIn('A2')
  await looksUntil(w, () => w.restarts.length === 1, 'the restart')
  await looks(w, 2 * MIN)
  refusedNext(w, 'A2')
  await looks(w, 5 * MIN)
  const { refusals, limitRestart } = w.record()
  assert.deepEqual(refusals.map((one: any) => one.login === limitRestart.login), [...refusals.slice(1).map(() => false), true], JSON.stringify(refusals))
})

test('round 15: the try is on the disk, but it cannot be read back at that moment: it is taken back, nothing goes out, and the next look makes it as the first of three', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: true, onEnter: refusedOn('A') })
  await looks(w, 5 * MIN)
  w.signIn('B')
  const { rename, readFile } = w.fs
  let [held, done] = [false, false]
  w.fs.rename = (from: string, to: string) => {
    rename(from, to)
    if (!done && to === w.watchPath && w.record()?.limitRestart) held = done = true
  }
  w.fs.readFile = ((path: string) => {
    if (!held || path !== w.watchPath) return readFile(path)
    held = false
    return null
  }) as typeof readFile
  await looksUntil(w, () => done, 'the try')
  assert.deepEqual([w.restarts.length, w.record().limitRestart, w.record().loginProofOff], [0, undefined, undefined])
  await looks(w, 5 * MIN)
  assert.deepEqual([w.entered(), w.restarts.length, w.record().limitRestart.tries], [1, 1, 1])
})

test('round 15: a login change that an earlier try would have used up, and did not, never comes back into force with a try for a later limit: that one has its three tries', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: 'fails', onEnter: refusedOn('A') })
  await looks(w, 5 * MIN)
  w.signIn('B')
  let disk = ''
  const { restart } = w.ctx
  w.ctx.restart = async (...asked: any[]) => {
    disk ||= w.fs.readFile(w.watchPath)!
    return restart(...asked)
  }
  await looksUntil(w, () => w.restarts.length === 1, 'the first try')
  // The Helper was stopped with that try on the disk. Its owner starts the agent by hand on B, and it works for hours.
  w.fs.writeFile(w.watchPath, disk)
  w.restarts.length = 0
  for (let i = 0; i < 20; i++) {
    w.append(`${requestLine(w.now() + SEC, 'B')}\n${turnLine(w.now() + 5 * SEC)}`)
    writtenJustNow(w)
    await w.look(w.now() + 75 * SEC)
  }
  await looks(w, 5 * HOUR)
  muchElse(w, 300)
  w.append(`${requestLine(w.now() + SEC, 'B')}\n${limitLine(w.now() + 2 * SEC, RESETS_AT + 9 * HOUR)}`)
  writtenJustNow(w)
  w.show(pointerOn('3. Upgrade'))
  await looks(w, 5 * MIN)
  w.signIn('C')
  await looks(w, 2 * HOUR)
  assert.deepEqual([w.entered(), w.restarts.length], [1, 3])
})

test('round 15: no restart went out for a limit without an Enter: the owner is not told of an Enter that was for an earlier limit', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: 'fails' })
  await looks(w, 5 * MIN)
  w.signIn('B')
  await looksUntil(w, () => w.entered() === 1, 'the Enter, which is answered')
  for (let i = 0; i < 170; i++) {
    w.append(`${requestLine(w.now() + SEC, 'B')}\n${turnLine(w.now() + 5 * SEC)}`)
    writtenJustNow(w)
    await w.look(w.now() + 75 * SEC)
  }
  w.append(`${requestLine(w.now() + SEC, 'B')}\n${limitLine(w.now() + 2 * SEC, RESETS_AT + 9 * HOUR)}`)
  writtenJustNow(w)
  w.show(IDLE)
  await looks(w, 5 * MIN)
  w.signIn('C')
  await looks(w, 100 * MIN)
  const notice = JSON.parse(w.fs.readFile(w.noticePath)!)
  assert.deepEqual([w.entered(), w.restarts.length, notice.notRestarted, notice.pressedAt ?? null], [1, 3, true, null])
})

test('round 15: the owner goes back to the refused login while the Helper reads the screen, signs in to a third one, signs out, or the file is held: no Enter goes out at that look, none is spent, and with a free login there it goes out at a later one', async () => {
  for (const to of ['A', 'held', 'C', 'signed out'] as const) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR) })
    await looks(w, 5 * MIN)
    w.signIn('B')
    const nobody = { ok: false, why: 'signed_out' }
    const reads = w.ctx.readAccount
    const { exec } = w.ctx
    const { readFile } = w.fs
    let turned: number | null = null
    w.ctx.exec = async (program: string, args: string[]) => {
      const out = await exec(program, args)
      if (turned === null && args[2] === 'capture-pane') {
        turned = w.now()
        if (to === 'A' || to === 'C') w.signIn(to)
        else if (to === 'signed out') {
          w.fs.writeFile(w.accountPath, JSON.stringify({ numStartups: 8 }))
          w.ctx.readAccount = Object.assign(() => nobody, reads, { fresh: async () => nobody })
        } else w.fs.readFile = ((path: string) => (path === w.accountPath && w.now() === turned ? null : readFile(path))) as typeof readFile
      }
      return out
    }
    const out = await looksUntil(w, () => turned !== null, 'the screen is read')
    assert.deepEqual([w.entered(), w.record().lastEnterAt, out.outcome], [0, undefined, 'limited'], to)
    assert.match(freeLimitResult(out).detail, to === 'A' ? /the one signed in right now/ : to === 'C' ? /The Claude login changed again just now/ : to === 'held' ? /could not read which Claude login is signed in/ : /Nobody is signed in to Claude/)
    await looks(w, 10 * MIN)
    if (to === 'A' || to === 'signed out') {
      assert.equal(w.entered(), 0, to)
      w.ctx.readAccount = reads
      w.signIn('B')
      await looks(w, 5 * MIN)
    }
    assert.equal(w.entered(), 1, to)
  }
})

test('round 15: one person, two organizations: an answer on the one does not end the refusal of the other, also once a third login was signed in', async () => {
  for (const third of [false, true]) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: true })
    await looks(w, 5 * MIN)
    const works = async (name: Name, times: number) => {
      for (let i = 0; i < times; i++) {
        w.append(`${requestLine(w.now() + SEC, name)}\n${turnLine(w.now() + 5 * SEC)}`)
        writtenJustNow(w)
        await w.look(w.now() + 75 * SEC)
      }
    }
    w.signIn('A2')
    await looks(w, 5 * MIN)
    assert.equal(w.entered(), 1, 'A2 is free, and it answers')
    await works('A2', 60)
    if (third) {
      w.signIn('B')
      await works('B', 1)
    }
    refusedNext(w, third ? 'B' : 'A2')
    w.show(PICKER)
    await looks(w, 5 * MIN)
    const before = [w.entered(), w.restarts.length]
    w.signIn('A')
    await looks(w, HOUR)
    assert.deepEqual([w.entered(), w.restarts.length], before, `A is refused until its reset${third ? ', a third login since' : ''}`)
  }
})

test('round 15: the login changes while the restart authority looks at the agent\'s processes: it is asked there once more, nothing is restarted, and the try is taken back', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: true, onEnter: refusedOn('A') })
  const { restart } = w.ctx
  let said: unknown
  w.ctx.restart = async (row: unknown, opts: any) => {
    if (said !== undefined) return restart(row, opts)
    assert.equal(opts.loginMoved(), null, 'not yet')
    w.signIn('A')
    said = opts.loginMoved()
    // As lib/agent-relaunch.mjs relaunchOnNewLogin answers it.
    return { ok: false, back: false, how: 'none', message: 'the Claude login changed', restartedAtMs: w.now(), moved: said }
  }
  await looks(w, 5 * MIN)
  w.signIn('B')
  const out = await looksUntil(w, () => said !== undefined, 'the restart')
  assert.equal(said, 'the_same_login')
  assert.deepEqual([w.record().limitRestart, w.record().loginProofOff, w.fs.readFile(w.noticePath)], [undefined, undefined, null])
  assert.match(freeLimitResult(out).detail, /the one signed in right now, so it was not restarted/)
  await looks(w, 5 * MIN)
  assert.equal(w.restarts.length, 0, 'A is at its limit')
  w.signIn('B')
  await looks(w, 5 * MIN)
  assert.deepEqual([w.entered(), w.restarts.length, w.record().limitRestart.tries], [1, 1, 1])
})

test('round 15: the daemon names a login the Helper never saw: from before a sign in seconds before the limit it says nothing, so the refused login gets no more tries; where that session was on the same person for a minute by then, it names their other organization, and the free one goes on', async () => {
  const start = (w: ReturnType<typeof night>, helper: string) => { if (helper === 'started again') helperStartsAgain(w, 'C') }
  for (const helper of ['first looks after the sign in', 'started again'] as const) {
    const w = night({ platform: 'linux', logins: [[0, 'A'], [LIMIT_AT - 2 * SEC, 'C']], ...(helper === 'started again' ? {} : { calmFile: accountFile('C', LIMIT_AT - 2 * SEC) }), file: accountFile('C', LIMIT_AT + 3 * MIN), request: requestLine(REQUEST_AT, 'C'), restart: 'fails', onEnter: refusedOn('C') })
    readsFail(w)
    await w.look()
    start(w, helper)
    readsFail(w)
    w.daemonSays('A')
    await looksUntil(w, () => w.entered() === 1, 'the Enter')
    await looks(w, 5 * MIN)
    refusedNext(w, 'C')
    await looks(w, 110 * MIN)
    assert.deepEqual([w.entered(), w.restarts.length], [1, 0], `the Helper ${helper}: C is at its limit`)
  }
  for (const helper of ['saw both', 'started again'] as const) {
    const w = night({ platform: 'linux', logins: [[SIGNED_IN_AT, 'A2']], file: accountFile('A2', SIGNED_IN_AT), request: `${requestLine(LIMIT_AT - 5 * MIN, 'A')}\n${requestLine(REQUEST_AT, 'A')}`, restart: 'fails', onEnter: refusedOn('A') })
    readsFail(w)
    await w.look()
    if (helper === 'started again') helperStartsAgain(w, 'A2')
    readsFail(w)
    w.daemonSays('A')
    await looksUntil(w, () => w.entered() === 1, 'the Enter')
    await looks(w, 100 * MIN)
    assert.deepEqual([w.entered(), w.restarts.length], [1, 3], `the Helper ${helper}: A2 is free`)
  }
})

test('round 15: a saved login is put back with the date its file had before: what the other organization answered in between does not count as its own', async () => {
  const first = accountFile('A', LIMIT_AT - 3 * HOUR)
  const w = night({ platform: 'linux', logins: [], file: first, restart: true })
  await looks(w, 5 * MIN)
  w.signIn('A2')
  await looks(w, 5 * MIN)
  for (let i = 0; i < 60; i++) {
    w.append(`${requestLine(w.now() + SEC, 'A2')}\n${turnLine(w.now() + 5 * SEC)}`)
    writtenJustNow(w)
    await w.look(w.now() + 75 * SEC)
  }
  refusedNext(w, 'A2')
  w.show(PICKER)
  await looks(w, 5 * MIN)
  const before = [w.entered(), w.restarts.length]
  w.signIn('A')
  w.fs.writeFile(w.accountPath, first)
  await looks(w, HOUR)
  assert.deepEqual([w.entered(), w.restarts.length], before, 'A is refused until its reset')
})

test('round 15: a look that cannot read what was done before does nothing at all: no Enter, no restart, no word to the owner, and the tries and the refusals stay on the disk', async () => {
  for (const [name, screen, asked] of [['the limit screen', PICKER, false], ['no safe key', pointerOn('3. Upgrade'), false], ['no limit screen', IDLE, false], ['Fix', PICKER, true]] as const) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: 'fails', screen, onEnter: refusedOn('A') })
    await looks(w, 2 * MIN)
    w.daemonSays('A')
    await looks(w, 3 * MIN)
    if (screen === IDLE) writtenJustNow(w)
    w.signIn('B')
    if (screen === PICKER) await looksUntil(w, () => w.entered() === 1, 'the Enter')
    await looks(w, 2 * HOUR)
    const [made, entered, disk, told] = [w.restarts.length, w.entered(), w.fs.readFile(w.watchPath), w.fs.readFile(w.noticePath)]
    assert.equal(made, 3, `${name}: all three tries`)
    const { readFile } = w.fs
    let failed = 0
    w.fs.readFile = ((path: string) => {
      if (path !== w.watchPath || failed > 0) return readFile(path)
      failed++
      throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
    }) as typeof readFile
    const row = listAgents({ home: w.ctx.home, env: w.ctx.env, platform: 'linux', fs: w.fs, pidAlive: w.ctx.pidAlive } as any).find((one: any) => one.assistantId === '912')!
    const out = asked ? await freeLimitFor(row, w.ctx, { asked: true }) : await w.look(w.now() + 75 * SEC)
    assert.deepEqual([w.fs.readFile(w.watchPath), w.fs.readFile(w.noticePath)], [disk, told], name)
    assert.deepEqual([failed, out.outcome], [1, 'waiting'], name)
    assert.match(freeLimitResult(out).detail, /^Not fixed yet: The Helper could not read its own notes about this agent just now, so it did nothing\. Try again in a minute\.$/)
    await looks(w, 2 * HOUR)
    assert.deepEqual([w.restarts.length, w.entered()], [made, entered], name)
  }
})

test('round 15: the Enter is answered on the other organization, and that one is refused right after it, at the same reset: a limit of its own, so no restart on it', async () => {
  for (const reader of ['answers', 'silent'] as const) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: 'fails', onEnter: (ms) => [requestLine(ms + SEC, 'A2'), turnLine(ms + 2 * SEC), requestLine(ms + 4 * SEC, 'A2'), limitLine(ms + 5 * SEC)].join('\n') })
    if (reader === 'silent') readsFail(w)
    await w.look()
    w.daemonSays('A')
    await looks(w, 5 * MIN)
    w.signIn('A2')
    await looksUntil(w, () => w.entered() === 1, 'the Enter')
    await looks(w, 100 * MIN)
    assert.deepEqual([w.entered(), w.restarts.length], [1, 0], `the reader ${reader}`)
  }
})

test('round 15: the Helper is off for ten minutes, the other organization answers twice, and its file is dated again since, or cannot be read at the first look: the refused login stays refused', async () => {
  for (const file of ['dated once', 'dated between the two answers', 'dated after both', 'held at that look'] as const) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: 'fails', screen: pointerOn('3. Upgrade') })
    await looks(w, 5 * MIN)
    const at = w.now()
    w.signInAt('A2', at + SEC)
    for (const minute of [1, 5]) w.append(`${requestLine(at + minute * MIN, 'A2')}\n${turnLine(at + minute * MIN + 3 * SEC)}`)
    w.show(IDLE)
    if (file.startsWith('dated ') && file !== 'dated once') w.fs.writeFile(w.accountPath, accountFile('A2', at + (file === 'dated after both' ? 6 : 3) * MIN))
    w.fs.touch(w.transcriptPath, at + 5 * MIN + 3 * SEC)
    const { readFile } = w.fs
    if (file === 'held at that look') w.fs.readFile = ((path: string) => (path === w.accountPath ? null : readFile(path))) as typeof readFile
    await w.look(at + 10 * MIN)
    w.fs.readFile = readFile
    await looks(w, 2 * MIN)
    refusedNext(w, 'A2')
    w.show(pointerOn('3. Upgrade'))
    await looks(w, 5 * MIN)
    const before = [w.entered(), w.restarts.length]
    w.signIn('A')
    await looks(w, 2 * HOUR)
    assert.deepEqual([w.entered(), w.restarts.length], before, file)
  }
})

test('round 15: the Enter was answered on the other organization, its owner starts a new session there, and that one is refused at the same reset: its own limit, though the answer is not in this transcript', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: 'fails', onEnter: (ms) => `${requestLine(ms + SEC, 'A2')}\n${turnLine(ms + 2 * SEC)}` })
  await looks(w, 5 * MIN)
  w.signIn('A2')
  await looksUntil(w, () => w.entered() === 1, 'the Enter')
  w.show(IDLE)
  await looks(w, 5 * MIN)
  const other = 'synthetic-session-15'
  w.fs.writeFile(w.transcriptPath, `${requestLine(w.now() + SEC, null, { sessionId: other, account: stampOf('A2', other) })}\n${limitLine(w.now() + 2 * SEC).replace(SID, other)}\n`)
  writtenJustNow(w)
  w.show(PICKER)
  await looks(w, 100 * MIN)
  assert.deepEqual([w.entered(), w.restarts.length], [1, 0], 'A2 is at its limit')
  const { refusals } = w.record()
  assert.equal(refusals.length, 2)
  assert.ok(refusals[1].login && refusals[1].login !== refusals[0].login, 'and the list knows that it was A2')
})

test('round 15: the Helper is stopped in the middle of the third restart after a refused Enter: no try is left, so Fix and the owner\'s notice say that it could not restart the agent', async () => {
  for (const turn of [false, true]) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: 'fails', onEnter: refusedOn('A', RESETS_AT, { turn }) })
    await looks(w, 5 * MIN)
    w.signIn('B')
    const { restart } = w.ctx
    let disk: string | null = null
    w.ctx.restart = async (...asked: any[]) => {
      if (w.restarts.length === 2) disk = w.fs.readFile(w.watchPath)
      return restart(...asked)
    }
    await looksUntil(w, () => w.restarts.length === 3, 'the third')
    // As it was on the disk when that restart was asked for: no result, and nothing said.
    w.fs.writeFile(w.watchPath, disk!)
    w.fs.rm(w.noticePath)
    const out: any = await w.look(w.now() + 75 * SEC)
    const words = /tried three times to restart the agent/
    assert.equal(out.outcome, 'cannot_restart', turn ? 'the Enter was answered once before that' : 'refused at once')
    assert.match(freeLimitResult(out).detail, words)
    assert.match(limitNoticeText(parseLimitNotice(w.fs.readFile(w.noticePath))!), words)
    await looks(w, 3 * HOUR)
    assert.deepEqual([w.entered(), w.restarts.length], [1, 3])
  }
})

test('round 15: three restarts failed for one limit, its owner\'s own Restart helped, and a later limit has another reset: it has three of its own, also where the Helper was off in between', async () => {
  for (const off of [false, true]) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: 'fails', screen: pointerOn('3. Upgrade') })
    await looks(w, 5 * MIN)
    w.signIn('B')
    await looksUntil(w, () => w.restarts.length === 3, 'all three')
    const at = w.now()
    w.append(`${requestLine(at + SEC, 'B')}\n${turnLine(at + 5 * SEC)}`)
    writtenJustNow(w)
    w.show(IDLE)
    if (!off) await looks(w, 40 * MIN)
    w.append(`${requestLine(at + 41 * MIN, 'B')}\n${limitLine(at + 41 * MIN + SEC, RESETS_AT + 9 * HOUR)}`)
    w.fs.touch(w.transcriptPath, at + 41 * MIN + SEC)
    w.show(pointerOn('3. Upgrade'))
    await w.look(at + 45 * MIN)
    await looks(w, 5 * MIN)
    // Claude Code leaves HOAI out for a while, so the first of them waits. Until then nothing has failed for this limit.
    leftOut(w, w.now())
    w.signIn('C')
    const out = await looks(w, 5 * MIN)
    const row = listAgents({ home: w.ctx.home, env: w.ctx.env, platform: 'linux', fs: w.fs, pidAlive: w.ctx.pidAlive } as any).find((one: any) => one.assistantId === '912')!
    const seen: any = limitFreeObservation(row, w.ctx)
    assert.deepEqual([w.restarts.length, seen.how, seen.cannotRestart], [3, 'login_changed', undefined], 'the check up does not say that the Helper could not restart it')
    assert.doesNotMatch(freeLimitResult(out).detail, /tried three times|could not restart/)
    await looks(w, 2 * HOUR)
    assert.deepEqual([w.entered(), w.restarts.length], [0, 6], off ? 'the Helper was off' : 'the Helper saw it work')
  }
})

// -- round 16 (checker A on c5cbea7285) ---------------------------------------------------------------------------

/** A refusal as Claude Code writes it where Claude gave no reset. `type`: the kind of limit, where it names one. `plain`: its
 *  words as one string, not as a list of parts. */
const undatedLine = (atMs: number, words: string, { type, plain }: { type?: string; plain?: boolean } = {}) => {
  const { apiErrorParams: _dated, ...line } = JSON.parse(limitLine(atMs))
  return JSON.stringify({
    ...line,
    ...(type ? { apiErrorParams: { rate_limit_info: { status: 'rejected', rateLimitType: type } } } : {}),
    message: { ...line.message, content: plain ? words : [{ type: 'text', text: words }] },
  })
}
/** A session limit with its reset: one that is forgotten an hour after it, where a weekly one is kept in mind for seven days. */
const sessionLine = (atMs: number, resetsAtMs: number) =>
  JSON.stringify({ ...JSON.parse(undatedLine(atMs, "You've hit your session limit")), apiErrorParams: { rate_limit_info: { status: 'rejected', resetsAt: resetsAtMs / 1000, rateLimitType: 'five_hour' } } })
/** One more message on this login, and this refusal of it. */
const refusedWith = (w: ReturnType<typeof night>, name: Name | null, refusal: (atMs: number) => string) => {
  w.append(`${requestLine(w.now() + SEC, name)}\n${refusal(w.now() + 2 * SEC)}`)
  writtenJustNow(w)
}
/** The agent as the Helper lists it. */
const rowOf = (w: ReturnType<typeof night>): any =>
  listAgents({ home: w.ctx.home, env: w.ctx.env, platform: w.ctx.platform, fs: w.fs, pidAlive: w.ctx.pidAlive, execSync: w.ctx.execSync, now: w.now(), uid: 501 }).find((row: any) => row.assistantId === '912')
/** Never sooner than half an hour after the one before. */
const halfAnHourApart = (restarts: number[]) => restarts.every((ms, i) => i === 0 || ms - restarts[i - 1]! >= 30 * MIN)

test('round 16: Claude refuses the stopped agent again and again, with no reset or another one each time, and it never worked in between: that is one stop, so it has three tries in all, half an hour apart', async () => {
  for (const reset of ['none', 'none, and the request names nobody', 'a minute later each time'] as const) for (const goesBack of [true, false]) {
    const name = `${reset}, ${goesBack ? 'its owner goes back to the limited login each time' : 'the free login stays signed in'}`
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
    await looks(w, 4 * MIN)
    for (let i = 0; i < 5; i++) {
      if (goesBack || i === 0) w.signIn('A')
      refusedWith(w, reset === 'none, and the request names nobody' ? null : 'A', (ms) => (reset.startsWith('none') ? undatedLine(ms, 'Weekly limit reached') : limitLine(ms, RESETS_AT + i * 61 * SEC)))
      await looks(w, 6 * MIN)
      if (goesBack || i === 0) w.signIn('B')
      await looks(w, 7 * MIN)
    }
    assert.ok(w.restarts.length >= 1 && w.restarts.length <= 3 && halfAnHourApart(w.restarts), `${name}: ${w.restarts.map((ms) => Math.round((ms - w.restarts[0]!) / MIN))}`)
    await looks(w, 100 * MIN)
    if (reset === 'none, and the request names nobody') assert.ok(w.restarts.length <= 3 && halfAnHourApart(w.restarts), name)
    else {
      assert.deepEqual([w.restarts.length, w.record().limitRestart.tries, halfAnHourApart(w.restarts)], [3, 3, true], name)
      // As before: that screen is not safe to press, and its owner is asked to tap Restart.
      assert.equal((await w.look(w.now() + 75 * SEC)).outcome, 'cannot_press', name)
    }
    assert.equal(w.entered(), 0, name)
  }
})

test('round 16: three tries were made for a refusal without a reset. The next one has its own three where it is another limit: the agent worked in between, another person is refused, or the first one has run out by then', async () => {
  for (const next of ['it worked', 'it worked while the Helper was off', 'another person', 'it ran out', 'it ran out a few minutes ago', 'its reset passed'] as const) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
    await looks(w, 4 * MIN)
    // The week it was stopped for first is over: it worked since.
    w.append(`${requestLine(w.now() + SEC, 'A')}\n${turnLine(w.now() + 2 * SEC)}`)
    await looks(w, 4 * MIN)
    const reset = w.now() + 3 * HOUR
    refusedWith(w, 'A', (ms) => (next === 'its reset passed' ? limitLine(ms, reset) : undatedLine(ms, 'Session limit reached')))
    await looks(w, 4 * MIN)
    w.signIn('B')
    await looksUntil(w, () => w.restarts.length === 3, 'all three')
    await looks(w, 40 * MIN)
    assert.equal(w.restarts.length, 3, next)
    if (next === 'it worked') {
      w.append(`${requestLine(w.now() + SEC, 'B')}\n${turnLine(w.now() + 5 * SEC)}`)
      writtenJustNow(w)
      await looks(w, 5 * MIN)
    }
    if (next === 'it worked while the Helper was off') {
      w.append(`${requestLine(w.now() + SEC, 'A')}\n${turnLine(w.now() + 5 * SEC)}`)
      for (let i = 0; i < 3; i++) muchElse(w, 300)
    }
    if (next === 'it ran out') await w.look(LIMIT_AT + 6 * HOUR)
    if (next === 'it ran out a few minutes ago') await w.look(reset + 2 * HOUR + 2 * MIN)
    if (next === 'its reset passed') {
      // The weekly limit holds it by then.
      refusedWith(w, 'A', (ms) => limitLine(ms, RESETS_AT))
      await looks(w, 30 * MIN)
      assert.equal(w.restarts.length, 3, `${next}: not yet`)
      await w.look(reset + 59 * SEC)
      assert.equal(w.restarts.length, 3, `${next}: not yet`)
      await looks(w, 100 * MIN)
      assert.deepEqual([w.restarts.length, halfAnHourApart(w.restarts), w.entered()], [6, true, 0], next)
      continue
    }
    const refused = next === 'another person' ? 'C' : 'A'
    w.signIn(refused)
    await looks(w, 11 * MIN)
    refusedWith(w, refused, (ms) => undatedLine(ms, 'Session limit reached'))
    await looks(w, 6 * MIN)
    w.signIn('B')
    await looks(w, 100 * MIN)
    assert.deepEqual([w.restarts.length, halfAnHourApart(w.restarts), w.entered()], [6, true, 0], next)
  }
})

test('round 16: how long a refusal without a reset counts is its own: a weekly one for seven days also where its words are one string, or only its kind says so', async () => {
  for (const [name, words, o, hours] of [
    ['a session limit', 'Session limit reached', {}, 5],
    ['weekly, its words as one string', 'Weekly limit reached', { plain: true }, 168],
    ['only the kind says that it is weekly', 'You have reached your usage limit', { type: 'seven_day' }, 168],
    ['the week of one model', 'You have reached your usage limit', { type: 'seven_day_opus', plain: true }, 168],
  ] as const) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
    await looks(w, 4 * MIN)
    w.signIn('B')
    const t = w.now() + 2 * SEC
    refusedWith(w, 'B', (ms) => undatedLine(ms, words, o))
    await looks(w, 3 * MIN)
    w.signIn('C')
    refusedNext(w, 'C')
    await looks(w, 5 * MIN)
    refusedWith(w, 'C', (ms) => limitLine(ms, t + 200 * HOUR))
    await looks(w, 5 * MIN)
    w.signIn('B')
    await looks(w, 5 * MIN)
    const before = w.restarts.length
    for (const at of [...(hours > 5 ? [6 * HOUR, 6 * HOUR + 75 * SEC, 100 * HOUR] : []), hours * HOUR + 59 * SEC]) {
      await w.look(t + at)
      assert.equal(w.restarts.length, before, `${name}: ${at / HOUR} h after it B is still refused`)
    }
    await w.look(t + hours * HOUR + 60 * SEC)
    await looks(w, 5 * MIN)
    assert.equal(w.restarts.length, before + 1, `${name}: then B is free`)
  }
})

test('round 16: the login that was refused after an Enter stays out for as long as that refusal of its own counts, not for the reset of the limit before it, nor for ever', async () => {
  for (const first of ['no reset', 'a week', 'three hours'] as const) for (const [then, restarts] of [['Session limit reached', 1], ['Weekly limit reached', 0]] as const) {
    const name = `the first limit: ${first}, then on B: ${then}`
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: 'fails', onEnter: (ms) => `${requestLine(ms + SEC, 'B')}\n${undatedLine(ms + 2 * SEC, then)}` })
    await looks(w, 4 * MIN)
    if (first !== 'a week') {
      refusedWith(w, 'A', (ms) => (first === 'no reset' ? undatedLine(ms, 'Session limit reached') : limitLine(ms, ms + 3 * HOUR)))
      await looks(w, 5 * MIN)
    }
    w.signIn('B')
    await looksUntil(w, () => w.entered() === 1, name)
    const own = w.now()
    await looks(w, 5 * MIN)
    const { until } = w.record().loginProofOff
    assert.ok(Math.abs(Date.parse(until) - own - (restarts ? 5 : 168) * HOUR) < 5 * MIN, `${name}: ${until}`)
    await w.look(own + 6 * HOUR)
    w.signIn('A')
    await looks(w, 11 * MIN)
    refusedWith(w, 'A', (ms) => limitLine(ms, RESETS_AT + 4 * HOUR))
    w.show(pointerOn('3. Upgrade'))
    await looks(w, 5 * MIN)
    w.signIn('B')
    await looks(w, 10 * MIN)
    assert.deepEqual([w.restarts.length, w.entered()], [restarts, 1], name)
  }
})

test('round 16: a login was refused while the Helper was off, and more was written after that than any one read brings: the transcript is read back to the last refusal that is known, so no try goes out on that login', async () => {
  for (const reader of ['whole', 'in parts', 'a part cannot be read'] as const) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
    await looks(w, 4 * MIN)
    w.signIn('B')
    await looksUntil(w, () => w.restarts.length === 1, 'the first try')
    refusedNext(w, 'B')
    for (let i = 0; i < 5; i++) muchElse(w, reader === 'whole' ? 6_600 : 300)
    refusedNext(w, 'C', 30 * SEC)
    let parts = 0
    let fails = reader === 'a part cannot be read'
    if (reader !== 'whole') {
      // As the real disk gives it (lib/watcher-bundle.mjs nodeFs readLinesFrom), in parts of 200 KiB.
      ;(w.fs as any).readLinesFrom = (path: string, from: number) => {
        parts += 1
        if (fails && parts % 3 === 0) return null
        const bytes = Buffer.from(w.fs.readFile(path)!, 'utf8')
        const whole = bytes.indexOf('\n', Math.min(bytes.length, from + 200 * 1024))
        const next = whole < 0 ? bytes.length : whole + 1
        return { text: bytes.subarray(from, next).toString('utf8'), next: next < bytes.length ? next : null }
      }
      const { readTail } = w.fs
      w.fs.readTail = (path: string, bytes: number) => {
        assert.ok(bytes <= 256 * 1024, 'never all of it at once where it can be read in parts')
        return readTail(path, bytes)
      }
    }
    await w.look(w.now() + 100 * SEC)
    await w.look(w.now() + 31 * MIN)
    await w.look(w.now() + 2 * MIN)
    assert.deepEqual([w.restarts.length, w.entered()], [1, 0], `${reader}: B is at its limit`)
    if (reader === 'whole') continue
    if (fails) assert.equal(w.record().refusals.length, 1, 'nothing is known of what could not be read')
    fails = false
    await looks(w, 3 * MIN)
    const read = parts
    assert.ok(read >= 4, reader)
    w.signIn('A2')
    await looks(w, 10 * MIN)
    assert.deepEqual([w.restarts.length, parts], [2, read], `${reader}: a free login gets the next try, and that part is not read again`)
  }
})

const HELD = 'The usage limit that stopped this agent has reset, but the Claude login signed in right now is at a usage limit of its own. Sign in to another Claude login, or wait for that limit to reset.'
const MAY_BE_HELD = 'The usage limit that stopped this agent has reset, but the Claude login signed in right now may be at a usage limit of its own. Sign in to another Claude login, or tap Restart to try this one.'

test('round 16: the reset of the stop has passed, but the login signed in now is refused until later: no Enter on it. A free login gets it, at once or days later, and so does the refused one when its own time is over', async () => {
  for (const then of ['the free login signs in at the reset', 'a day later', 'nobody else: its own time runs out'] as const) for (const how of ['proven by the file', 'a request that names it'] as const) {
    const name = `${then}, ${how}`
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade') })
    await looks(w, 4 * MIN)
    w.signIn('B')
    if (how !== 'proven by the file') w.fs.writeFile(w.accountPath, accountFile('B', w.now() + 5 * SEC))
    const own = w.now() + 30 * HOUR
    refusedWith(w, 'B', (ms) => limitLine(ms, own))
    await looks(w, 4 * MIN)
    w.signIn('C')
    const reset = w.now() + 20 * MIN
    refusedWith(w, 'C', (ms) => sessionLine(ms, reset))
    await looks(w, 4 * MIN)
    w.signIn(then === 'the free login signs in at the reset' ? 'C' : 'B')
    w.show(PICKER)
    await w.look(reset + 59 * SEC)
    assert.equal(w.entered(), 0, `${name}: not yet`)
    let out = await w.look(reset + 60 * SEC)
    if (then === 'the free login signs in at the reset') {
      assert.equal(w.entered(), 1, name)
      continue
    }
    assert.deepEqual([w.entered(), out.outcome], [0, 'limited'], `${name}: B is refused`)
    // A request only names the person, and they may have another organization that is free.
    const sure = how === 'proven by the file'
    assert.equal(freeLimitResult(out).detail, `Not fixed yet: ${sure ? HELD : MAY_BE_HELD}`, name)
    assert.equal(limitFreeObservation(rowOf(w), w.ctx)!.refusedHere, sure ? 'its_own_limit' : 'maybe_its_own_limit', name)
    const told = limitNoticeText(parseLimitNotice(w.fs.readFile(w.noticePath)!)!)
    assert.match(told, sure ? /is at a usage limit of its own until 2026-12-2\d \d\d:\d\d UTC\. Sign in to another Claude login, or wait for that\.$/ : /may be at a usage limit of its own, so the Helper waits\./, name)
    w.fs.rm(w.noticePath)
    await looks(w, 5 * MIN)
    await w.look(reset + 6 * HOUR)
    await looks(w, 5 * MIN)
    await w.look(reset + 24 * HOUR)
    out = await looks(w, 5 * MIN)
    assert.deepEqual([w.entered(), out.outcome], [0, 'limited'], `${name}: B is refused still, and the agent is not forgotten`)
    assert.equal(w.fs.readFile(w.noticePath), null, `${name}: told once`)
    if (then === 'a day later') {
      w.signIn('C')
      await looks(w, 3 * MIN)
    } else {
      await w.look(own + 59 * SEC)
      assert.equal(w.entered(), 0, `${name}: not yet`)
      await looks(w, 3 * MIN)
    }
    assert.equal(w.entered(), 1, `${name}: freed`)
    await looks(w, 2 * HOUR)
    assert.equal((await w.look(w.now() + 75 * SEC)).outcome, 'none', name)
  }
})

test('round 16: at the reset nobody can read just now who is signed in: no Enter at that look, and the next one asks again', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade') })
  await looks(w, 4 * MIN)
  w.signIn('B')
  refusedNext(w, 'B')
  await looks(w, 4 * MIN)
  w.signIn('C')
  const reset = w.now() + 20 * MIN
  refusedWith(w, 'C', (ms) => limitLine(ms, reset))
  await looks(w, 4 * MIN)
  w.show(PICKER)
  const { readFile } = w.fs
  w.fs.readFile = ((path: string) => (path === w.accountPath ? '{"oauth' : readFile(path))) as typeof readFile
  await w.look(reset + 2 * MIN)
  assert.equal(w.entered(), 0)
  w.fs.readFile = readFile
  await w.look(reset + 3 * MIN)
  assert.equal(w.entered(), 1)
})

test('round 16: the owner goes back to a refused login while the Enter is written down, or right before the key: no key goes out, and that Enter is not spent, so the free login gets it as soon as it is there', async () => {
  // On Windows the key is pressed by a program of its own, so there is nothing to ask once it was started.
  for (const [platform, when] of [['linux', 'while it is written down'], ['linux', 'right before the key'], ['win32', 'while it is written down']] as const) for (const wake of ['the login changed', 'the reset passed'] as const) for (const undo of ['taken back', 'cannot be taken back'] as const) {
    const name = `${platform}, ${wake}, ${when}, ${undo}`
    const w = night({ platform, logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade') })
    await looks(w, 4 * MIN)
    let [refused, free]: [Name, Name] = ['A', 'B']
    let reset = 0
    if (wake === 'the reset passed') {
      ;[refused, free] = ['B', 'C']
      w.signIn('B')
      refusedNext(w, 'B')
      await looks(w, 4 * MIN)
      w.signIn('C')
      reset = w.now() + 20 * MIN
      refusedWith(w, 'C', (ms) => limitLine(ms, reset))
      await looks(w, 4 * MIN)
    }
    const enterPath = [...w.fs.files.keys()].find((path) => path.endsWith('limit-enter.json'))
    assert.equal(enterPath, undefined, 'no Enter yet')
    const { rename, writeFile } = w.fs
    const { exec } = w.ctx
    let turned: number | null = null
    const turn = () => {
      turned = w.now()
      w.signIn(refused)
    }
    w.fs.rename = (from: string, dest: string) => {
      rename(from, dest)
      if (turned === null && when === 'while it is written down' && dest.endsWith('limit-enter.json')) turn()
    }
    let captures = 0
    w.ctx.exec = async (program: string, args: string[]) => {
      const out = await exec(program, args)
      if (args[2] === 'capture-pane' && w.record()?.lastEnterAt && ++captures === 1 && when === 'right before the key' && turned === null) turn()
      return out
    }
    w.fs.writeFile = (path: string, ...rest: any[]) => {
      if (undo === 'cannot be taken back' && turned === w.now() && /limit-(enter|watch)\.json/.test(path)) throw new Error('busy')
      return (writeFile as any)(path, ...rest)
    }
    if (wake === 'the login changed') w.signIn('B')
    w.show(PICKER)
    if (wake === 'the reset passed') await w.look(reset + 60 * SEC)
    else await looksUntil(w, () => turned !== null, 'the Enter')
    assert.ok(turned !== null, name)
    assert.equal(w.entered(), 0, `${name}: no key`)
    const spent = w.now()
    if (undo === 'taken back') assert.deepEqual([w.record().lastEnterAt, w.record().lastEnterHow, [...w.fs.files.keys()].some((path) => path.endsWith('limit-enter.json') && JSON.parse(w.fs.readFile(path)!).lastEnterAt)], [undefined, undefined, false], name)
    await looks(w, 10 * MIN)
    assert.equal(w.entered(), 0, `${name}: that login is refused`)
    w.signIn(free)
    await looks(w, 5 * MIN)
    assert.equal(w.entered(), undo === 'taken back' ? 1 : 0, name)
    if (undo === 'cannot be taken back') {
      // Nobody can say that it did not go out: it holds the key for its hour.
      await looks(w, 40 * MIN)
      assert.equal(w.entered(), 0, name)
      await looks(w, 12 * MIN)
      assert.ok(w.entered() === 1 && w.now() - spent >= HOUR, name)
    }
  }
})

test('round 16: the owner signs out after the login was read, and before the try is written down: no session is started with nobody signed in', async () => {
  for (const screen of [PICKER, pointerOn('3. Upgrade'), IDLE]) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen, restart: true, onEnter: refusedOn('A') })
    await looks(w, 5 * MIN)
    if (screen === IDLE) writtenJustNow(w)
    w.signIn('B')
    const reads = w.ctx.readAccount
    let out = false
    w.ctx.readAccount = Object.assign((...asked: any[]) => reads(...asked), reads, {
      fresh: async (...asked: any[]) => {
        const read = await reads.fresh(...asked)
        out = true
        w.fs.writeFile(w.accountPath, JSON.stringify({ numStartups: 8 }))
        return read
      },
    })
    await looksUntil(w, () => out, 'the read right before it')
    assert.deepEqual([w.restarts.length, w.record().limitRestart], [0, undefined])
  }
  // The same where Claude's answer to the Enter is seen at a later look.
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: true, onEnter: () => null })
  await looks(w, 5 * MIN)
  w.signIn('B')
  await looksUntil(w, () => w.entered() === 1, 'the Enter')
  refusedNext(w, 'A')
  let out = false
  const reads = w.ctx.readAccount
  w.ctx.readAccount = Object.assign((...asked: any[]) => reads(...asked), reads, {
    fresh: async (...asked: any[]) => {
      const read = await reads.fresh(...asked)
      out = true
      w.fs.writeFile(w.accountPath, JSON.stringify({ numStartups: 8 }))
      return read
    },
  })
  await looksUntil(w, () => out, 'the read right before the restart')
  assert.deepEqual([w.restarts.length, w.record().limitRestart], [0, undefined], 'at a later look')
})

test('round 16: the Helper was cut off in a restart, and the next refusal names nobody (an older Claude Code): it is the new session\'s only where a connector of the agent booted since. Else the tries left are made, and nobody is told that Claude refused a restart that never went out', async () => {
  for (const screen of [PICKER, pointerOn('3. Upgrade')]) for (const wentOut of [false, 'by its lock', 'by its live marker'] as const) {
    const name = `${screen === PICKER ? 'after an Enter' : 'no Enter'}, ${wentOut ? `it went out, ${wentOut}` : 'it did not go out'}`
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen, restart: 'fails', onEnter: refusedOn('A') })
    const lock = `${rowOf(w).credentialsPath}.lock`
    // The connector of the session that stands at its limit.
    w.fs.writeFile(lock, JSON.stringify({ pid: 77, heartbeatAt: LIMIT_AT, bootedAt: LIMIT_AT - 6 * HOUR }))
    const { restart } = w.ctx
    const cut: string[] = []
    w.ctx.restart = async (...args: any[]) => {
      cut.push(w.fs.readFile(w.watchPath)!)
      return restart(...args)
    }
    await looks(w, 5 * MIN)
    w.signIn('B')
    await looksUntil(w, () => w.restarts.length === 1, name)
    // What the disk held at that moment is all that a Helper that starts again knows.
    w.fs.writeFile(w.watchPath, cut[0]!)
    w.fs.rm(w.noticePath)
    const bootedAt = w.now() + 20 * SEC
    if (wentOut === 'by its lock') w.fs.writeFile(lock, JSON.stringify({ pid: 78, heartbeatAt: bootedAt, bootedAt }))
    if (wentOut === 'by its live marker') w.fs.writeFile(rowOf(w).liveMarkerPath, JSON.stringify({ firstLiveAt: iso(LIMIT_AT - 5 * HOUR), lastLiveAt: iso(bootedAt + SEC), bootedAt: iso(bootedAt) }))
    await w.look(w.now() + 3 * MIN)
    refusedNext(w, null)
    w.show(screen)
    await looks(w, 5 * MIN)
    const told = w.fs.readFile(w.noticePath)
    // Where no key is safe it is told that, between two tries too.
    if (!wentOut && screen === PICKER) assert.equal(told, null, `${name}: ${told}`)
    if (!wentOut) assert.doesNotMatch(told ?? '', /still_limited/, name)
    await looks(w, 3 * HOUR)
    assert.deepEqual([w.restarts.length, w.record().limitRestart.tries], wentOut ? [1, 1] : [3, 3], name)
    if (!wentOut && screen === PICKER) assert.equal(JSON.parse(w.fs.readFile(w.noticePath)!).notRestarted, true, name)
  }
})

test('round 16: the Helper cannot read the login itself, only the agent\'s daemon named the one of the stop, and three restarts failed: Fix says that, and not that nothing was pressed. Back on the refused login, or signed out, it says that', async () => {
  for (const screen of [PICKER, pointerOn('3. Upgrade'), IDLE]) for (const request of [requestLine(REQUEST_AT, 'A'), requestLine(REQUEST_AT, null)]) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), request, screen, restart: 'fails', onEnter: request.includes('"account"') ? refusedOn('A') : (ms) => limitLine(ms + 2 * SEC) })
    readsFail(w)
    await w.look()
    w.daemonSays('A')
    await looks(w, 3 * MIN)
    w.signIn('B')
    writtenJustNow(w)
    const which = `${screen === PICKER ? 'picker' : screen === IDLE ? 'idle' : 'unsafe'}, ${request.includes('"account"') ? 'the request names A' : 'it names nobody'}`
    await looksUntil(w, () => w.restarts.length === 3, `three tries: ${which}`)
    const says = async (outcome: string, words: RegExp, what: string) => {
      const out = await looks(w, 5 * MIN)
      assert.equal(out.outcome, outcome, `${what}: ${which}`)
      assert.match(freeLimitResult(out).detail, words, `${what}: ${which}`)
      assert.equal(limitFreeObservation(rowOf(w), w.ctx)!.cannotRestart, outcome === 'cannot_restart' ? true : undefined, what)
    }
    await says('cannot_restart', /tried three times to restart the agent on another Claude login, and that did not work\. Tap Restart now\.$/, 'B')
    w.signIn('A')
    await says('limited', /The Claude login that hit the limit is the one signed in right now/, 'A again')
    w.fs.writeFile(w.accountPath, JSON.stringify({ numStartups: 8 }))
    await says('limited', /Nobody is signed in to Claude on this computer right now/, 'signed out')
    w.signIn('B')
    await says('cannot_restart', /tried three times/, 'B again')
    assert.equal(w.restarts.length, 3)
  }
})

test('round 16: a stop keeps its tries for as long as the agent stands on a refusal that came before the first one ran out', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
  await looks(w, 4 * MIN)
  // The week it was stopped for first is over: it worked since.
  w.append(`${requestLine(w.now() + SEC, 'A')}\n${turnLine(w.now() + 2 * SEC)}`)
  await looks(w, 4 * MIN)
  const first = w.now()
  refusedWith(w, 'A', (ms) => undatedLine(ms, 'Session limit reached'))
  await looks(w, 4 * MIN)
  w.signIn('B')
  await looksUntil(w, () => w.restarts.length === 3, 'all three')
  await w.look(first + 4 * HOUR + 50 * MIN)
  refusedWith(w, 'A', (ms) => undatedLine(ms, 'Session limit reached'))
  for (const hours of [4.9, 5.5, 6.5, 7, 9.7]) {
    await w.look(first + hours * HOUR)
    assert.equal(limitFreeObservation(rowOf(w), w.ctx)!.cannotRestart, true, `${hours} h: its owner reads that no restart worked`)
  }
  assert.equal(w.restarts.length, 3)
})

test('round 16: three restarts failed, then the choices can be pressed again and Claude refuses the Enter too: no try is left, so none is promised', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails', onEnter: refusedOn('A') })
  await looks(w, 4 * MIN)
  w.signIn('B')
  await looksUntil(w, () => w.restarts.length === 3, 'all three')
  w.show(PICKER)
  let out: any
  while (w.entered() === 0) out = await w.look(w.now() + 75 * SEC)
  assert.equal(out.outcome, 'cannot_restart')
  await looks(w, 3 * HOUR)
  assert.deepEqual([w.restarts.length, w.entered()], [3, 1])
})

test('round 16: a refusal with no reset is looked at right after the agent worked, or after another login was refused: at that very look no try of the stop before it counts', async () => {
  for (const next of ['it worked', 'C is refused'] as const) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
    await looks(w, 4 * MIN)
    refusedWith(w, 'A', (ms) => undatedLine(ms, 'Session limit reached'))
    await looks(w, 4 * MIN)
    w.signIn('B')
    await looksUntil(w, () => w.restarts.length === 3, 'all three')
    if (next === 'it worked') w.append(`${requestLine(w.now() + SEC, 'A')}\n${turnLine(w.now() + 2 * SEC)}`)
    refusedWith(w, next === 'it worked' ? 'A' : 'C', (ms) => undatedLine(ms + 5 * SEC, 'Session limit reached'))
    const out = await w.look(w.now() + 75 * SEC)
    assert.equal(out.outcome, 'limited', next)
    assert.equal(limitFreeObservation(rowOf(w), w.ctx)!.cannotRestart, undefined, next)
  }
})

test('round 16: the old session of a restart that failed is refused again with no reset, and by then the owner is on the refused login again, or on that person\'s other organization: nothing goes out on either', async () => {
  for (const back of ['A', 'A2'] as const) for (const again of [false, true]) {
    const name = `${back}${again ? ', and the Helper was started again' : ''}`
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT + 10 * SEC), screen: pointerOn('3. Upgrade'), restart: 'fails' })
    await looks(w, 4 * MIN)
    // The account file proves neither: Claude Code fetched that profile again after the refusal.
    w.fs.writeFile(w.accountPath, accountFile('A', w.now() + 5 * SEC))
    refusedWith(w, 'A', (ms) => undatedLine(ms, 'Weekly limit reached'))
    await looks(w, 4 * MIN)
    w.signIn('B')
    await looksUntil(w, () => w.restarts.length === 1, 'the first try')
    if (back === 'A2') {
      w.signIn('A2')
      await looks(w, 5 * MIN)
      w.fs.writeFile(w.accountPath, accountFile('A2', w.now() + 5 * SEC))
    }
    const before = w.restarts.length
    refusedWith(w, 'A', (ms) => undatedLine(ms, 'Weekly limit reached'))
    await looks(w, 5 * MIN)
    if (back === 'A') w.signIn('A')
    if (again) helperStartsAgain(w, back)
    await looks(w, 100 * MIN)
    assert.deepEqual([w.restarts.length, w.entered()], [before, 0], name)
  }
})

test('round 16: a stop that was held past its reset is let go an hour after usage is back, as any other', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade') })
  await looks(w, 4 * MIN)
  w.signIn('B')
  refusedWith(w, 'B', (ms) => limitLine(ms, w.now() + 30 * HOUR))
  await looks(w, 4 * MIN)
  w.signIn('C')
  const reset = w.now() + 20 * MIN
  refusedWith(w, 'C', (ms) => sessionLine(ms, reset))
  await looks(w, 4 * MIN)
  w.signIn('B')
  w.show(IDLE)
  for (const hours of [0.1, 1, 2, 3, 8]) assert.equal((await w.look(reset + hours * HOUR)).outcome, 'limited', `${hours} h`)
  w.signIn('C')
  const outcomes = []
  for (const minutes of [2, 30, 59, 63, 90]) outcomes.push((await w.look(reset + 8 * HOUR + minutes * MIN)).outcome)
  assert.deepEqual([outcomes, w.entered()], [['no_picker', 'no_picker', 'no_picker', 'none', 'none'], 0])
})

test('round 16: the account file names nobody at any look, only the Helper\'s own reads do: that is no sign out, and the agent is restarted', async () => {
  const w = night({ platform: 'linux', logins: [], calmFile: null, file: null, screen: pointerOn('3. Upgrade'), restart: true })
  await looks(w, 5 * MIN)
  w.ctx.readAccount = peekAccount(createStatusReader({ now: w.now, read: async () => ({ read: true, signedIn: true, account: tokenOf('B') }) }))
  await looks(w, 10 * MIN)
  assert.equal(w.restarts.length, 1)
})

test('round 16: the same where three restarts failed, and those reads say that the owner is back on the login at its limit: they are not asked to tap Restart on it', async () => {
  const w = night({ platform: 'linux', logins: [], calmFile: null, file: null, screen: pointerOn('3. Upgrade'), restart: 'fails' })
  await looks(w, 5 * MIN)
  let login: Name = 'B'
  w.ctx.readAccount = peekAccount(createStatusReader({ now: w.now, read: async () => ({ read: true, signedIn: true, account: tokenOf(login) }) }))
  await looksUntil(w, () => w.restarts.length === 3, 'all three')
  assert.equal((await looks(w, 5 * MIN)).outcome, 'cannot_press')
  login = 'A'
  const out = await looks(w, 5 * MIN)
  assert.deepEqual([out.outcome, out.noLogin], ['limited', 'the_same_login'])
})

const SID2 = '8c1f0000-0000-4000-8000-000000000913'
/** The owner starts the agent by hand: a new session, with a transcript of its own. */
function startedByHand(w: ReturnType<typeof night>, id = SID2) {
  const path = w.transcriptPath.replace(SID, id)
  w.fs.writeFile([...w.fs.files.keys()].find((file) => file.endsWith('session-id'))!, `${id}\n`)
  const append = (name: Name, line: string) => {
    w.fs.writeFile(path, `${w.fs.readFile(path) ?? ''}${requestLine(w.now() + SEC, name, { sessionId: id, account: stampOf(name, id) })}\n${line}\n`)
    w.fs.touch(path, w.now())
  }
  return { refused: (name: Name, refusal: (atMs: number) => string) => append(name, refusal(w.now() + 2 * SEC)), answered: (name: Name) => append(name, turnLine(w.now() + 2 * SEC)) }
}

test('round 16: three restarts failed, the owner starts the agent by hand and that login is refused too: that is another stop, with tries of its own, also where nobody can say whose the first one was', async () => {
  for (const [name, second, o] of [
    ['the first login was never learned', 'B', {}],
    ['one person, two organizations, both proven', 'A2', { logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR) }],
  ] as const) for (const reset of ['its own reset', 'no reset'] as const) {
    const w = night({ platform: 'linux', screen: pointerOn('3. Upgrade'), restart: 'fails', ...(o as any) })
    await looks(w, 4 * MIN)
    if (second === 'A2') w.signIn('A2')
    await looksUntil(w, () => w.restarts.length === 3, `${name}: all three`)
    await looks(w, 10 * MIN)
    startedByHand(w).refused(second, (ms) => (reset === 'no reset' ? undatedLine(ms, 'Weekly limit reached') : limitLine(ms, RESETS_AT + 30 * HOUR)))
    await looks(w, 12 * MIN)
    assert.equal(w.restarts.length, 3, `${name}, ${reset}: nothing on the login that was refused`)
    w.signIn('C')
    await looks(w, 100 * MIN)
    assert.deepEqual([w.restarts.length, halfAnHourApart(w.restarts.slice(3)), w.entered()], [6, true, 0], `${name}, ${reset}`)
  }
})

test('round 16: a restart failed, and the old session is refused once more with a session limit: at that reset its weekly limit still counts, so no Enter on it', async () => {
  for (const failed of [true, false]) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
    await looks(w, 4 * MIN)
    if (failed) {
      w.signIn('B')
      await looksUntil(w, () => w.restarts.length === 1, 'the first try')
      w.fs.writeFile(w.accountPath, accountFile('A', LIMIT_AT - 3 * HOUR))
      w.fs.touch(w.accountPath, w.now())
    }
    await looks(w, 4 * MIN)
    const reset = w.now() + 40 * MIN
    refusedWith(w, 'A', (ms) => sessionLine(ms, reset))
    await looks(w, 5 * MIN)
    w.show(PICKER)
    const out = await w.look(reset + 61 * SEC)
    await looks(w, 5 * MIN)
    assert.deepEqual([w.entered(), out.noLogin], [0, 'its_own_limit'], failed ? 'after a restart that failed' : 'no restart')
  }
})

test('round 16: at the reset of another person\'s stop, in a session of its own: the login signed in now was refused before, and only its request says so', async () => {
  const w = night({ platform: 'linux', onEnter: (ms) => `${requestLine(ms + SEC, 'B')}\n${turnLine(ms + 2 * SEC)}` })
  await looks(w, 5 * MIN)
  assert.equal(w.entered(), 1, 'freed on B')
  const session = startedByHand(w)
  session.answered('B')
  await looks(w, 90 * MIN)
  const reset = Math.round((w.now() + 40 * MIN) / 1000) * 1000
  session.refused('B', (ms) => sessionLine(ms, reset))
  w.show(PICKER)
  // Seen by nobody: the Helper is off, and the owner is on A again when it starts.
  await w.ctx.sleep(8 * MIN)
  w.signIn('A')
  await w.ctx.sleep(4 * MIN)
  helperStartsAgain(w, 'A')
  await looks(w, 10 * MIN)
  await w.look(reset - 3 * MIN)
  const out = await w.look(reset + 61 * SEC)
  assert.deepEqual([w.entered(), out.noLogin], [1, 'maybe_its_own_limit'])
})

test('round 16: at the reset the login signed in then was refused with no reset of its own: the owner reads no time that Claude never gave, and that it may be at its limit', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade') })
  await looks(w, 4 * MIN)
  w.signIn('B')
  refusedWith(w, 'B', (ms) => undatedLine(ms, 'Weekly limit reached'))
  await looks(w, 4 * MIN)
  assert.notEqual(w.record().refusals.at(-1).login, null, 'proven')
  w.signIn('C')
  const reset = w.now() + 20 * MIN
  refusedWith(w, 'C', (ms) => sessionLine(ms, reset))
  await looks(w, 4 * MIN)
  w.signIn('B')
  w.show(PICKER)
  const out = await w.look(reset + 61 * SEC)
  assert.deepEqual([w.entered(), out.noLogin, freeLimitResult(out).detail], [0, 'maybe_its_own_limit', `Not fixed yet: ${MAY_BE_HELD}`])
  assert.doesNotMatch(limitNoticeText(parseLimitNotice(w.fs.readFile(w.noticePath)!)!), /until/)
})

test('round 16: one person with two organizations, and the old session is refused again while the other one is signed in, and then the first again: that is one stop, with three tries', async () => {
  for (const reset of ['no reset', 'another reset each time'] as const) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
    await looks(w, 4 * MIN)
    w.signIn('B')
    await looksUntil(w, () => w.restarts.length === 3, 'all three')
    await looks(w, 10 * MIN)
    for (const [i, name] of (['A2', 'A', 'A2'] as const).entries()) {
      w.signIn(name)
      await looks(w, 5 * MIN)
      refusedWith(w, 'A', (ms) => (reset === 'no reset' ? undatedLine(ms, 'Weekly limit reached') : sessionLine(ms, ms + 9 * HOUR + i * 20 * MIN)))
      await looks(w, 5 * MIN)
      w.signIn('B')
      await looks(w, 100 * MIN)
      assert.equal(w.restarts.length, 3, `${reset}, refused once more with ${name} signed in`)
    }
  }
})

test('round 16: the last tries were made for a session limit of a login whose weekly limit still counts: once the shorter one is over they are used up all the same', async () => {
  // An older Claude Code writes no name with a refusal: the longer limit is known from the tries before it then.
  for (const named of ['A', null] as const) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
    await looks(w, 4 * MIN)
    w.signIn('B')
    await looksUntil(w, () => w.restarts.length === 1, 'the first try')
    // For five hours, as it names no reset.
    refusedWith(w, named, (ms) => undatedLine(ms, 'Session limit reached'))
    if (named === null) {
      // It may be the refusal of the login signed in by then: only one signed in since is known to be another.
      await looks(w, 3 * MIN)
      w.signIn('C')
    }
    await looksUntil(w, () => w.restarts.length === 3, 'the other two')
    await looks(w, 5 * MIN)
    await w.look(w.now() + 5 * HOUR)
    for (const reset of ['its reset', 'no reset'] as const) {
      w.signIn('A')
      await looks(w, 5 * MIN)
      refusedWith(w, 'A', (ms) => (reset === 'no reset' ? undatedLine(ms, 'Weekly limit reached') : limitLine(ms, RESETS_AT)))
      await looks(w, 5 * MIN)
      w.signIn('B')
      await looks(w, 100 * MIN)
      assert.deepEqual([w.restarts.length, w.entered()], [3, 0], `the shorter one names ${named ?? 'nobody'}, refused once more, ${reset}`)
    }
  }
})

test('round 16: three restarts failed and the owner was back on the login at its limit for a while: as soon as they sign in to a free one Fix says what is true, and not that this is the login that hit the limit', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
  await looks(w, 4 * MIN)
  w.signIn('B')
  await looksUntil(w, () => w.restarts.length === 3, 'all three')
  await looks(w, 10 * MIN)
  w.signIn('A')
  assert.equal((await looks(w, 10 * MIN)).noLogin, 'the_same_login')
  const at = w.now()
  w.signIn('C')
  for (const s of [10, 40, 85, 160]) {
    const out = await w.look(at + s * SEC)
    // After two minutes it has read that login itself, and names the screen: the same tap.
    assert.match(freeLimitResult(out).detail, s < 120 ? /tried three times to restart the agent on another Claude login, and that did not work/ : /Could not press Enter here .* Tap Restart now/, `${s} s after the sign in`)
  }
})

test('round 16: the Helper wrote down the login it read before and after the stop, and that was not the one refused: the old session answers the Enter on a third login with the refusal of that same person, so it is that stop still and not the new login\'s own limit', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT + 10 * SEC), request: requestLine(REQUEST_AT, 'C'), restart: true, onEnter: refusedOn('C') })
  await w.look()
  assert.equal(w.record().limitAccount.token, tokenOf('A'), 'written down from the reads around the stop')
  w.signIn('B')
  await looksUntil(w, () => w.entered() === 1, 'the Enter')
  await looks(w, 3 * MIN)
  assert.equal(w.restarts.length, 1, 'B is free')
})

test('round 16: the last try was made for a later refusal of the same stop, and once the first one is over Claude refuses again: that is one stop still, with no new tries', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
  await looks(w, 4 * MIN)
  // It worked again, and is stopped anew with no reset: for five hours, as each one below.
  w.append(`${requestLine(w.now() + SEC, 'A')}\n${turnLine(w.now() + 2 * SEC)}`)
  await looks(w, 4 * MIN)
  const refuse = () => refusedWith(w, 'A', (ms) => undatedLine(ms, 'Session limit reached'))
  refuse()
  const stopAt = w.now()
  await looks(w, 4 * MIN)
  w.signIn('B')
  await looksUntil(w, () => w.restarts.length === 2, 'two tries')
  for (const after of [4, 6]) {
    w.signIn('A')
    await w.look(stopAt + after * HOUR)
    // More than a look reads of the transcript: what is known of the refusal before it stands on the record alone.
    muchElse(w, 300)
    refuse()
    await looks(w, 5 * MIN)
    w.signIn('B')
    await looks(w, 100 * MIN)
    assert.equal(w.restarts.length, 3, `refused again after ${after} h`)
  }
})

test('round 16: at the reset the login signed in then has two limits of its own: the owner reads when the later one is over', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade') })
  await looks(w, 4 * MIN)
  w.signIn('B')
  const week = RESETS_AT + 30 * HOUR
  refusedWith(w, 'B', (ms) => limitLine(ms, week))
  await looks(w, 4 * MIN)
  refusedWith(w, 'B', (ms) => sessionLine(ms, ms + 3 * HOUR))
  await looks(w, 4 * MIN)
  w.signIn('C')
  const reset = w.now() + 20 * MIN
  refusedWith(w, 'C', (ms) => sessionLine(ms, reset))
  await looks(w, 4 * MIN)
  w.signIn('B')
  w.show(PICKER)
  assert.equal((await w.look(reset + 61 * SEC)).noLogin, 'its_own_limit')
  assert.deepEqual([w.entered(), parseLimitNotice(w.fs.readFile(w.noticePath)!)!.resetsAt], [0, iso(week)])
})

test('round 16: the week of a login is used up, and a new session the owner starts by hand on it is refused for a shorter time, or twice: that is one stop, with three tries half an hour apart, whatever runs out first', async () => {
  const start = () => night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
  const short = (ms: number) => undatedLine(ms, 'Session limit reached')
  // The shorter one runs out, and the week is used up still.
  for (const [other, before] of [['B', 2], ['A2', 2], ['B', 0]] as const) {
    const w = start()
    await looks(w, 4 * MIN)
    if (before > 0) {
      w.signIn(other)
      await looksUntil(w, () => w.restarts.length === before, `${other}: two tries`)
      await looks(w, 5 * MIN)
      w.signIn('A')
      await looks(w, 4 * MIN)
    }
    const session = startedByHand(w)
    session.refused('A', short)
    await looks(w, 4 * MIN)
    w.signIn(other)
    await looksUntil(w, () => w.restarts.length === 3, `${other}: the third`)
    w.signIn('A')
    await looks(w, 6 * HOUR)
    session.refused('A', (ms) => limitLine(ms, RESETS_AT))
    await looks(w, 5 * MIN)
    w.signIn('C')
    await looks(w, 100 * MIN)
    assert.equal(w.restarts.length, 3, `refused for its week again, the tries were made with ${other} signed in, ${before} of them before the shorter one`)
  }
  // Refused twice in the new session, and once more while nobody could read whose that is.
  for (const tries of [2, 3]) for (const third of ['weekly', 'short'] as const) {
    const w = start()
    await looks(w, 4 * MIN)
    w.signIn('B')
    await looksUntil(w, () => w.restarts.length === 1, 'the first try')
    await looks(w, 3 * MIN)
    w.signIn('A')
    await looks(w, 3 * MIN)
    const session = startedByHand(w)
    session.refused('A', (ms) => limitLine(ms, RESETS_AT))
    await looks(w, 5 * MIN)
    session.refused('A', short)
    await looks(w, 5 * MIN)
    w.signIn('B')
    await looksUntil(w, () => w.restarts.length === tries, `${tries} tries`)
    session.refused('A', third === 'weekly' ? (ms) => limitLine(ms, RESETS_AT) : short)
    await looks(w, 5 * MIN)
    w.signIn('C')
    await looks(w, 150 * MIN)
    assert.deepEqual([w.restarts.length, halfAnHourApart(w.restarts)], [3, true], `after ${tries} tries, then ${third}`)
  }
})

test('round 16: two logins with nearly the same reset, and the last tries were made for the second one: refused again it has no new ones', async () => {
  for (const apart of [-40, 40]) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
    await looks(w, 4 * MIN)
    w.signIn('B')
    await looksUntil(w, () => w.restarts.length === 1, 'the first try')
    const session = startedByHand(w)
    session.refused('B', (ms) => limitLine(ms, RESETS_AT + apart * SEC))
    await looks(w, 10 * MIN)
    w.signIn('C')
    // One was made for the first stop. The second one is another person's, so it has three of its own (round 17).
    await looksUntil(w, () => w.restarts.length === 4, 'three for the second')
    await looks(w, 10 * MIN)
    w.signIn('B')
    await looks(w, 5 * MIN)
    session.refused('B', (ms) => undatedLine(ms, 'Weekly limit reached'))
    await looks(w, 5 * MIN)
    w.signIn('C')
    await looks(w, 100 * MIN)
    assert.equal(w.restarts.length, 4, `${apart} s apart`)
  }
})

// -- round 17 (checkers A and B on 4864b4ab2e) ---------------------------------------------------------------------

test('round 17: the pointer moves to the choice that costs money after the screen was approved, at any moment until the key: no key goes out', async () => {
  const credits = '3. Add funds to continue with usage credits'
  const safe = PICKER.replace('3. Upgrade your plan', credits)
  const onCredits = safe.replace('❯ 1. Stop', '  1. Stop').replace(`  ${credits}`, `❯ ${credits}`)
  assert.ok(onCredits.includes(`❯ ${credits}`) && !onCredits.includes('❯ 1. Stop'))
  for (const when of ['never', 'while the Enter is written down', 'while the files are asked for the login', 'at the last look at the screen', 'right after that look', 'at the key itself'] as const) for (const wake of ['the login changed', 'the reset passed'] as const) {
    const name = `${wake}, ${when}`
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: safe })
    await looks(w, 4 * MIN)
    let moved = false
    let captures = 0
    const move = () => {
      moved = true
      w.show(onCredits)
    }
    const { exec } = w.ctx
    w.ctx.exec = async (program: string, args: string[]) => {
      const capture = args[2] === 'capture-pane'
      if (capture) captures++
      if (capture && captures === 2 && when === 'at the last look at the screen') move()
      if (!capture && !moved && when === 'at the key itself') move()
      const out = await exec(program, args)
      if (capture && captures === 2 && when === 'right after that look') move()
      return out
    }
    const { readTail, rename } = w.fs
    w.fs.readTail = (path: string, bytes: number) => {
      // The approved screen, the Enter written down: from here on every read of the transcript is one more moment for it.
      if (path === w.transcriptPath && !moved && w.record()?.lastEnterAt && w.entered() === 0 && when === 'while the files are asked for the login') move()
      return readTail(path, bytes)
    }
    w.fs.rename = (from: string, dest: string) => {
      rename(from, dest)
      if (dest.endsWith('limit-enter.json') && when === 'while the Enter is written down') move()
    }
    if (wake === 'the login changed') w.signIn('B')
    const out: any = wake === 'the login changed' ? await looksUntil(w, () => captures > 0, 'the approved screen') : await w.look(RESETS_AT + 61 * SEC)
    assert.equal(moved, when !== 'never', name)
    assert.deepEqual(w.enteredOn.map((screen) => screen === safe), when === 'never' ? [true] : [], `${name}: no key on anything but Stop and wait`)
    if (moved) assert.deepEqual([out.outcome, out.reason], ['not_pressed', 'screen_changed'], `${name}: and that is what the look says`)
  }
})

test('round 17: the login changes right after the last look at the screen: that is still seen, and no key goes out', async () => {
  for (const to of ['A', null] as const) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR) })
    await looks(w, 4 * MIN)
    const { exec } = w.ctx
    let captures = 0
    w.ctx.exec = async (program: string, args: string[]) => {
      const out = await exec(program, args)
      if (args[2] === 'capture-pane' && ++captures === 2) to === null ? w.fs.writeFile(w.accountPath, JSON.stringify({ numStartups: 8 })) : w.signIn(to)
      return out
    }
    w.signIn('B')
    await looksUntil(w, () => captures >= 2, 'the last look')
    assert.deepEqual([w.entered(), w.record().lastEnterAt], [0, undefined], `${to ?? 'nobody'}: no key, and that Enter is taken back`)
  }
})

test('round 17: the Helper was cut off in a restart and the next refusal names nobody: it is the new session\'s only where the agent\'s connector started after that restart and before that refusal. Any other time proves nothing, and the tries that are left are made', async () => {
  for (const by of ['the lock', 'the live marker'] as const) for (const [boot, atMs, restarts] of [
    ['none', null, 3],
    ['before the restart', -SEC, 3],
    ['between the two', SEC, 1],
    ['right at the refusal', 42 * SEC, 1],
    ['after the refusal', 43 * SEC, 3],
    ['three minutes later', 3 * MIN, 3],
    ['in the future', 12 * HOUR, 3],
  ] as const) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: 'fails', screen: pointerOn('3. Upgrade') })
    const { restart } = w.ctx
    let cut: string | null = null
    w.ctx.restart = async (...asked: any[]) => {
      cut ??= w.fs.readFile(w.watchPath)
      return restart(...asked)
    }
    await looks(w, 5 * MIN)
    w.signIn('B')
    await looksUntil(w, () => w.restarts.length === 1, 'the first try')
    const madeAt = Date.parse(JSON.parse(cut!).agents['912'].limitRestart.at)
    // What is on the disk when it is cut off right after the act.
    w.fs.writeFile(w.watchPath, cut!)
    w.fs.rm(w.noticePath)
    const refusedAt = madeAt + 42 * SEC
    w.append(`${requestLine(refusedAt - SEC, null)}\n${limitLine(refusedAt)}`)
    writtenJustNow(w)
    const row = rowOf(w)
    if (atMs !== null && by === 'the lock') w.fs.writeFile(`${row.credentialsPath}.lock`, JSON.stringify({ pid: 78, heartbeatAt: madeAt + atMs + SEC, bootedAt: madeAt + atMs }))
    if (atMs !== null && by === 'the live marker') w.fs.writeFile(row.liveMarkerPath, JSON.stringify({ firstLiveAt: iso(madeAt + atMs), lastLiveAt: iso(madeAt + atMs + SEC), bootedAt: iso(madeAt + atMs) }))
    await w.look(madeAt + 5 * MIN)
    await looks(w, 105 * MIN)
    assert.deepEqual([w.restarts.length, halfAnHourApart(w.restarts)], [restarts, true], `${by}: ${boot}`)
  }
})

test('round 17: three restarts failed, the owner starts the agent by hand on another login, and that one meets its own limit at the same reset: it is another stop, so a free login gets three tries. The same person refused again gets none', async () => {
  for (const answered of [true, false]) for (const apart of [0, 30, 60, 3600]) {
    const name = `${answered ? 'answered first' : 'refused at once'}, reset ${apart} s later`
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
    await looks(w, 5 * MIN)
    w.signIn('B')
    await looksUntil(w, () => w.restarts.length === 3, `${name}: three for the first stop`)
    await looks(w, 6 * MIN)
    const session = startedByHand(w)
    if (answered) {
      session.answered('B')
      await looks(w, 12 * MIN)
    }
    session.refused('B', (ms) => limitLine(ms, RESETS_AT + apart * SEC))
    await looks(w, 40 * MIN)
    assert.equal(w.restarts.length, 3, `${name}: none on the login that is refused itself`)
    w.signIn('C')
    await looks(w, 100 * MIN)
    assert.deepEqual([w.restarts.length, halfAnHourApart(w.restarts.slice(3))], [6, true], `${name}: three of its own`)
    // Refused once more, by hand, on either of the two: both stops have had their three.
    for (const again of ['B', 'A'] as const) {
      w.signIn(again)
      await looks(w, 4 * MIN)
      session.refused(again, (ms) => limitLine(ms, RESETS_AT + (again === 'B' ? apart * SEC : 0)))
      await looks(w, 5 * MIN)
      w.signIn('C')
      await looks(w, 100 * MIN)
      assert.equal(w.restarts.length, 6, `${name}: ${again} refused again at the same reset is no new stop`)
    }
  }
})

test('round 17: a third login is refused at that same reset, after the first one was refused again and again: it has three tries of its own too, and is not charged for those of the first', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
  const refusedThenFree = async (name: Name, free: number) => {
    if (w.now() > LIMIT_AT + 5 * MIN) {
      w.signIn(name)
      await looks(w, 4 * MIN)
      refusedNext(w, name)
    }
    await looks(w, 5 * MIN)
    w.signIn('C')
    const before = w.restarts.length
    await looks(w, free)
    return w.restarts.length - before
  }
  // The first try is made for one refusal of A, the next two for a later one.
  assert.deepEqual([await refusedThenFree('A', 10 * MIN), await refusedThenFree('A', 100 * MIN)], [1, 2])
  const made: number[] = []
  for (const name of ['B', 'A', 'B', 'A', 'D', 'A', 'B', 'D'] as const) made.push(await refusedThenFree(name, 100 * MIN))
  assert.deepEqual(made, [3, 0, 0, 0, 3, 0, 0, 0])
})

test('round 17: three restarts failed, and its owner signs in to a login that was refused before that stop: Fix says that this one is at its limit, and does not ask for a Restart that cannot help', async () => {
  const COULD_NOT = /The Helper tried three times to restart the agent on another Claude login/
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: IDLE, restart: 'fails' })
  await looks(w, 5 * MIN)
  w.signIn('B')
  refusedNext(w, 'B')
  await looks(w, 5 * MIN)
  writtenJustNow(w)
  w.signIn('C')
  await looksUntil(w, () => w.restarts.length === 3, 'three for the stop of B')
  let out: any = await w.look(w.now() + 75 * SEC)
  assert.match(freeLimitResult(out).detail, COULD_NOT)
  w.signIn('A')
  await looks(w, 5 * MIN)
  out = await w.look(w.now() + 75 * SEC)
  assert.deepEqual([w.restarts.length, w.entered(), out.outcome], [3, 0, 'limited'])
  assert.match(freeLimitResult(out).detail, /signed in right now, so it was not restarted\. Sign in to another Claude login/)
})

test('round 17: a restart failed, the agent is started by hand on the other organization of that person and refused there for longer: once the first one has its usage back, a sign in to it frees the agent', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
  await looks(w, 5 * MIN)
  w.signIn('A2')
  await looksUntil(w, () => w.restarts.length === 1, 'the one that failed')
  const session = startedByHand(w)
  session.refused('A2', (ms) => limitLine(ms, RESETS_AT + 6 * HOUR))
  await looks(w, 5 * MIN)
  w.signIn('A')
  await looks(w, 5 * MIN)
  const before = w.restarts.length
  await w.look(RESETS_AT - 10 * MIN)
  assert.equal(w.restarts.length, before, 'both are at their limit')
  await w.look(RESETS_AT + 10 * MIN)
  await looks(w, 5 * MIN)
  assert.equal(w.restarts.length, before + 1, 'the first one is free again')
})

test('round 17: the same where only the agent\'s daemon knows the login: three restarts for the first stop within five hours hold back none of the second one, and the three of each stop stay three', async () => {
  for (const apart of [0, HOUR]) {
    const name = `reset ${apart / SEC} s later`
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
    await looks(w, 5 * MIN)
    w.daemonSays('A')
    readsFail(w)
    w.signIn('B')
    await looksUntil(w, () => w.restarts.length === 3, `${name}: three for the first stop`)
    const session = startedByHand(w)
    const refusedAgain = async (who: 'A' | 'B') => {
      session.refused(who, (ms) => limitLine(ms, RESETS_AT + (who === 'B' ? apart : 0)))
      await looks(w, 5 * MIN)
      w.daemonSays(who)
      await looks(w, 5 * MIN)
      w.signIn('C')
      return looks(w, 100 * MIN)
    }
    const out = await refusedAgain('B')
    assert.deepEqual([w.restarts.length, halfAnHourApart(w.restarts.slice(3))], [6, true], `${name}: ${freeLimitResult(out).detail}`)
    for (const who of ['B', 'A'] as const) {
      w.signIn(who)
      await looks(w, 4 * MIN)
      await refusedAgain(who)
      assert.equal(w.restarts.length, 6, `${name}: ${who} refused again`)
    }
  }
})

test('round 17: the same in one session, where a longer refusal of a login takes the place of its first one: the tries made for that first one still count', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
  await looks(w, 5 * MIN)
  w.signIn('B')
  await looksUntil(w, () => w.restarts.length === 3, 'three for the first stop')
  await looks(w, 5 * MIN)
  refusedNext(w, 'B')
  await looks(w, 5 * MIN)
  w.signIn('C')
  await looks(w, 100 * MIN)
  assert.equal(w.restarts.length, 6, 'three for the stop of B')
  for (const [again, hours] of [['A', 2], ['B', 3], ['A', 4]] as const) {
    w.signIn(again)
    await looks(w, 4 * MIN)
    refusedWith(w, again, (ms) => limitLine(ms, RESETS_AT + hours * HOUR))
    await looks(w, 5 * MIN)
    w.signIn('C')
    await looks(w, 100 * MIN)
    assert.equal(w.restarts.length, 6, `${again} refused once more, until ${hours} h later`)
  }
})

test('round 17: the Helper is cut off in a try for the second stop, nothing was restarted, and the old session is refused once more: that is no answer to the try, and the two that are left are made', async () => {
  for (const byHand of [true, false]) for (const apart of [0, HOUR]) {
    const name = `${byHand ? 'started by hand' : 'one session'}, reset ${apart / SEC} s later`
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
    await looks(w, 5 * MIN)
    w.signIn('B')
    const first = byHand ? 3 : 1
    await looksUntil(w, () => w.restarts.length === first, `${name}: the first stop`)
    await looks(w, 6 * MIN)
    const session = byHand ? startedByHand(w) : null
    const refuse = () => (session ? session.refused('B', (ms) => limitLine(ms, RESETS_AT + apart)) : refusedWith(w, 'B', (ms) => limitLine(ms, RESETS_AT + apart)))
    refuse()
    await looks(w, 6 * MIN)
    w.signIn('C')
    const { restart } = w.ctx
    let cut: string | null = null
    w.ctx.restart = async (...asked: any[]) => {
      cut ??= w.fs.readFile(w.watchPath)
      return restart(...asked)
    }
    await looksUntil(w, () => w.restarts.length === first + 1, `${name}: the first try for the second stop`)
    w.fs.writeFile(w.watchPath, cut!)
    await looks(w, 2 * MIN)
    refuse()
    const out = await looks(w, 100 * MIN)
    assert.deepEqual([w.restarts.length - first, halfAnHourApart(w.restarts.slice(first))], [3, true], `${name}: ${freeLimitResult(out).detail}`)
  }
})

test('round 17: two logins are refused in turn, each for its week and then for some hours: three tries for each, however often they take turns', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
  await looks(w, 4 * MIN)
  const made: string[] = []
  for (let turn = 0; turn < 3; turn++) for (const who of ['A', 'B'] as const) {
    if (turn > 0 || who === 'B') w.signIn(who)
    await looks(w, 4 * MIN)
    refusedNext(w, who)
    await looks(w, 4 * MIN)
    // The hours are over before the next turn, the week is not.
    const reset = Math.ceil((w.now() + 85 * MIN) / SEC) * SEC
    refusedWith(w, who, (ms) => sessionLine(ms, reset))
    await looks(w, 4 * MIN)
    w.signIn('C')
    const before = w.restarts.length
    await looks(w, 160 * MIN)
    made.push(`${who}${w.restarts.length - before}`)
  }
  assert.deepEqual(made, ['A3', 'B3', 'A0', 'B0', 'A0', 'B0'])
})

test('round 17: three restarts failed for the first stop and three for the second one: the owner is told each time, once', async () => {
  for (const answered of [true, false]) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
    const told: string[] = []
    const hear = async (ms: number) => {
      const end = w.now() + ms
      while (w.now() < end) {
        await looks(w, 5 * MIN)
        const raw = w.fs.readFile(w.noticePath)
        if (raw === null) continue
        told.push(limitNoticeText(parseLimitNotice(raw)!))
        w.fs.rm(w.noticePath)
      }
    }
    await hear(5 * MIN)
    w.signIn('B')
    await hear(100 * MIN)
    assert.deepEqual([w.restarts.length, told.length], [3, 1], 'the first stop')
    const session = startedByHand(w)
    if (answered) {
      session.answered('B')
      await hear(12 * MIN)
    }
    session.refused('B', (ms) => limitLine(ms))
    await hear(12 * MIN)
    w.signIn('C')
    await hear(100 * MIN)
    assert.deepEqual([w.restarts.length, told.length], [6, 2], `${answered ? 'answered first' : 'refused at once'}: the second stop`)
    assert.match(told[1]!, /Restart now/)
    session.refused('B', (ms) => limitLine(ms))
    await hear(60 * MIN)
    assert.deepEqual([w.restarts.length, told.length], [6, 2], 'refused once more')
  }
})

test('round 17: two looks far apart that catch the login file half written are not ten minutes in which it could not be read', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade') })
  await looks(w, 4 * MIN)
  w.signIn('B')
  refusedWith(w, 'B', (ms) => limitLine(ms, w.now() - (w.now() % SEC) + 30 * HOUR))
  await looks(w, 4 * MIN)
  w.signIn('C')
  const reset = Math.ceil((w.now() + 60 * MIN) / SEC) * SEC
  refusedWith(w, 'C', (ms) => sessionLine(ms, reset))
  await looks(w, 4 * MIN)
  w.signIn('B')
  w.show(PICKER)
  await looks(w, 3 * MIN)
  const { readFile } = w.fs
  w.fs.readFile = (path: string) => (path === w.accountPath ? '{"numStartups"' : readFile(path))
  await w.look(reset + 61 * SEC)
  // The computer slept in between, and B is known to be refused for longer.
  const out = await w.look(reset + 50 * MIN)
  assert.deepEqual([w.entered(), out.outcome, out.noLogin], [0, 'limited', 'account_file_unreadable'])
})

test('round 17: only the agent\'s daemon knows the login, and two logins are refused in turn right after each restart: a restart that went out counts for every stop, so there are three in five hours', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade') })
  readsFail(w)
  await looks(w, 3 * MIN)
  w.daemonSays('A')
  w.ctx.restart = async () => {
    const ms = w.now()
    const who = w.restarts.push(ms) % 2 ? 'C' : 'A'
    // The new session answers once and is refused then, in the same session, and the daemon goes on naming the first login.
    w.append([requestLine(ms + SEC, who), turnLine(ms + 2 * SEC), requestLine(ms + 5 * SEC, who), limitLine(ms + 6 * SEC, RESETS_AT)].join('\n'))
    w.fs.touch(w.transcriptPath, ms + 6 * SEC)
    w.daemonSays('A')
    w.fs.touch(w.wakePath, ms + 10 * SEC)
    return { how: 'marker', message: 'ok', restartedAtMs: ms, ok: true, back: true }
  }
  w.signIn('B')
  await looks(w, 12 * HOUR)
  assert.ok(w.restarts.length > 1, 'it was restarted more than once')
  assert.equal(Math.max(...w.restarts.map((ms) => w.restarts.filter((at) => at >= ms && at < ms + 5 * HOUR).length)), 3)
})

test('round 17: at the reset the login file cannot be read for good, and the looks are far apart, or the computer sleeps now and then: the third look after ten minutes frees the agent', async () => {
  for (const [name, gap] of [['every 6 minutes', () => 6 * MIN], ['every 10 minutes', () => 10 * MIN], ['a gap of 6 minutes in 8 looks', (i: number) => (i % 8 === 7 ? 6 * MIN : 75 * SEC)]] as const) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR) })
    await looks(w, 4 * MIN)
    const { readFile } = w.fs
    w.fs.readFile = (path: string) => {
      if (path === w.accountPath) throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
      return readFile(path)
    }
    let at = RESETS_AT + 61 * SEC
    for (let i = 0; i < 20 && w.entered() === 0; i++) {
      await w.look(at)
      at = w.now() + gap(i)
    }
    assert.equal(w.entered(), 1, name)
    assert.ok(w.now() - RESETS_AT >= 10 * MIN && w.now() - RESETS_AT <= 22 * MIN, `${name}: after ${Math.round((w.now() - RESETS_AT) / MIN)} minutes`)
  }
})

test('round 17: the owner was told, starts the agent by hand on the other organization of that person, and it is refused at once: a message once more, for that session, and no fourth restart', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
  const told: string[] = []
  const { rename } = w.fs
  w.fs.rename = (from: string, to: string) => {
    const out = rename(from, to)
    if (to === w.noticePath) told.push(limitNoticeText(parseLimitNotice(w.fs.readFile(to)!)!))
    return out
  }
  await looks(w, 5 * MIN)
  w.signIn('A2')
  await looksUntil(w, () => w.restarts.length === 3, 'three')
  await looks(w, 6 * MIN)
  assert.equal(told.length, 1)
  const session = startedByHand(w)
  for (const name of ['refused at once', 'refused once more']) {
    session.refused('A2', (ms) => limitLine(ms))
    await looks(w, 10 * MIN)
    w.signIn('C')
    await looks(w, HOUR)
    assert.deepEqual([w.restarts.length, told.length], [3, 2], name)
    w.signIn('A2')
    await looks(w, 5 * MIN)
  }
  assert.match(told[1]!, /Restart now/)
})

test('round 17: a login is refused until Monday, once more with no reset, and then for half an hour: no key goes out on it at the end of that half hour', async () => {
  for (const between of ['none', 'no reset']) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR) })
    await looks(w, 5 * MIN)
    if (between === 'no reset') {
      refusedWith(w, 'A', (ms) => undatedLine(ms, "You've hit your weekly limit"))
      await looks(w, 5 * MIN)
    }
    const reset = Math.ceil((w.now() + 30 * MIN) / SEC) * SEC
    refusedWith(w, 'A', (ms) => sessionLine(ms, reset))
    const out = await looks(w, HOUR)
    assert.deepEqual([w.entered(), out.outcome, out.noLogin], [0, 'limited', 'its_own_limit'], between)
    // Another login is still a change, and the week still ends on Monday.
    w.signIn('C')
    await looks(w, 5 * MIN)
    assert.equal(w.entered(), 1, between)
  }
})

test('round 17: three tries were made, and each new session its owner starts is refused: a message for each, and one more when the agent worked, also where its answer has left the end of the transcript', async () => {
  for (const line of [(ms: number) => limitLine(ms), (ms: number) => undatedLine(ms, "You've hit your weekly limit")]) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
    let told = 0
    const { rename } = w.fs
    w.fs.rename = (from: string, to: string) => {
      const out = rename(from, to)
      if (to === w.noticePath) told++
      return out
    }
    await looks(w, 5 * MIN)
    w.signIn('C')
    await looksUntil(w, () => w.restarts.length === 3, 'three')
    await looks(w, 5 * MIN)
    const each = [told]
    for (const id of ['01', '02', '03']) {
      const session = startedByHand(w, `8c1f0000-0000-4000-8000-0000000020${id}`)
      const before = told
      for (let i = 0; i < 3; i++) {
        w.signIn('A')
        session.refused('A', line)
        await looks(w, 5 * MIN)
        w.signIn('C')
        await looks(w, 40 * MIN)
      }
      each.push(told - before)
    }
    assert.deepEqual([w.restarts.length, each], [3, [1, 1, 1, 1]])
  }
  // The Helper was off while the agent worked, and much was written after that.
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
  await looks(w, 5 * MIN)
  w.signIn('C')
  await looksUntil(w, () => w.restarts.length === 3, 'three')
  await looks(w, 5 * MIN)
  const first = w.fs.readFile(w.noticePath)
  w.append([requestLine(w.now() + SEC, 'A'), turnLine(w.now() + 2 * SEC), ...Array.from({ length: 1100 }, () => JSON.stringify({ type: 'attachment', sessionId: SID, text: 'x'.repeat(1024) }))].join('\n'))
  w.signIn('A')
  await w.ctx.sleep(2 * HOUR)
  refusedWith(w, 'A', (ms) => limitLine(ms))
  await looks(w, 5 * MIN)
  w.signIn('C')
  await looks(w, HOUR)
  assert.equal(w.restarts.length, 3)
  assert.notEqual(w.fs.readFile(w.noticePath), first, 'told once more')
})

test('round 17: a stop is told once, also when the login of its three tries is refused again and again, and once more when the agent worked in between', async () => {
  const listen = (w: any) => {
    const told: string[] = []
    const { rename } = w.fs
    w.fs.rename = (from: string, to: string) => {
      const out = rename(from, to)
      if (to === w.noticePath) told.push(limitNoticeText(parseLimitNotice(w.fs.readFile(to))!))
      return out
    }
    return told
  }
  // It worked for an hour on B, B was refused, and its owner went back to A, which is refused too: three tries were made for A.
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
  const told = listen(w)
  await looks(w, 5 * MIN)
  w.signIn('B')
  await looksUntil(w, () => w.restarts.length === 3, 'three for A')
  await looks(w, 6 * MIN)
  assert.equal(told.length, 1)
  const session = startedByHand(w)
  w.show(IDLE)
  session.answered('B')
  await looks(w, HOUR)
  session.refused('B', (ms) => limitLine(ms))
  w.show(pointerOn('3. Upgrade'))
  await looks(w, 10 * MIN)
  const back = async () => {
    w.signIn('A')
    await looks(w, 5 * MIN)
    session.refused('A', (ms) => limitLine(ms))
    await looks(w, 10 * MIN)
    w.signIn('C')
    await looks(w, HOUR)
  }
  await back()
  assert.deepEqual([w.restarts.length, told.length], [3, 2], 'a new stop: it is told')
  assert.match(told[1]!, /Restart now/)
  await back()
  assert.deepEqual([w.restarts.length, told.length], [3, 2], 'the same stop, refused once more')
  // The same session is refused on A again and again, with no reset or with another one.
  for (const line of [(ms: number) => undatedLine(ms, "You've hit your weekly limit"), (ms: number) => limitLine(ms, RESETS_AT + 7 * HOUR + Math.round((ms - LIMIT_AT) / HOUR) * HOUR)]) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
    const told = listen(w)
    await looks(w, 5 * MIN)
    w.signIn('C')
    await looksUntil(w, () => w.restarts.length === 3, 'three for A')
    await looks(w, 6 * MIN)
    for (let i = 0; i < 5; i++) {
      w.signIn('A')
      await looks(w, 5 * MIN)
      refusedWith(w, 'A', line)
      await looks(w, 5 * MIN)
      w.signIn('A2')
      await looks(w, 12 * MIN)
    }
    assert.deepEqual([w.restarts.length, told.length], [3, 1], 'refused five times more')
  }
})

test('round 17: one login, nobody switches: Claude refuses it with no reset first, and then with the reset of the real limit: that one counts, so the Enter goes out at that reset', async () => {
  for (const platform of ['linux', 'win32'] as const) for (const words of ['API Error: Request rejected (429)', "You've hit your session limit", "You've hit your weekly limit"]) for (const named of ['A', null] as const) for (const other of [false, true]) {
    const name = `${platform}, "${words}", ${named ? 'with' : 'without'} the account's mark, ${other ? 'in a new session' : 'in one session'}`
    const w = night({ platform, logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: true })
    w.ctx.pidAlive = (pid: number) => pid === 4242
    const session = other ? null : w
    await looks(w, 3 * MIN)
    // The night's own limit gives way to one refusal with no reset, as the first thing Claude says.
    const lines = w.fs.readFile(w.transcriptPath)!.split('\n').filter((line) => line && !line.includes('rate_limit') && !line.includes('api-request'))
    w.fs.writeFile(w.transcriptPath, `${[...lines, requestLine(LIMIT_AT - SEC, named), undatedLine(LIMIT_AT, words)].join('\n')}\n`)
    w.fs.rm(w.watchPath)
    w.show(IDLE)
    writtenJustNow(w)
    await looks(w, 10 * MIN)
    const reset = Math.ceil((w.now() + 70 * MIN) / MIN) * MIN
    if (session) refusedWith(w, named, (ms) => sessionLine(ms, reset))
    else {
      const path = w.transcriptPath.replace(SID, SID2)
      w.fs.writeFile([...w.fs.files.keys()].find((file) => file.endsWith('session-id'))!, `${SID2}\n`)
      w.fs.writeFile(path, `${requestLine(w.now() + SEC, named, { sessionId: SID2, ...(named ? { account: stampOf(named, SID2) } : {}) })}\n${sessionLine(w.now() + 2 * SEC, reset)}\n`)
      w.fs.touch(path, w.now())
    }
    w.show(PICKER)
    await looks(w, 5 * MIN)
    assert.equal((await w.look(reset + 30 * SEC)).outcome, 'limited', `${name}: not before that reset`)
    const out = await w.look(reset + 61 * SEC)
    assert.equal(w.entered(), 1, `${name}: ${out.outcome}, ${freeLimitResult(out).detail}`)
  }
})

test('round 17: held at its reset by the limit of another login: an agent that still runs an older version is told as well, in an outcome that version knows', async () => {
  for (const dated of [true, false]) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade') })
    await looks(w, 4 * MIN)
    w.signIn('B')
    const until = Math.ceil((w.now() + 9 * HOUR) / SEC) * SEC
    refusedWith(w, 'B', (ms) => (dated ? limitLine(ms, until) : undatedLine(ms, "You've hit your weekly limit")))
    await looks(w, 4 * MIN)
    w.signIn('C')
    const reset = Math.ceil((w.now() + 20 * MIN) / SEC) * SEC
    refusedWith(w, 'C', (ms) => sessionLine(ms, reset))
    await looks(w, 4 * MIN)
    w.signIn('B')
    w.fs.rm(w.noticePath)
    await w.look(reset + 61 * SEC)
    assert.equal(w.entered(), 0)
    const raw = JSON.parse(w.fs.readFile(w.noticePath)!)
    // Every version that reads such a note at all knows these (since 0.74.3), and it leaves out a field it does not know.
    assert.deepEqual([raw.outcome, raw.how, raw.why, raw.otherLimit], ['still_limited', 'reset_passed', null, true])
    assert.match(limitNoticeText(parseLimitNotice(JSON.stringify(raw))!), dated ? /That limit has reset, but the Claude login signed in right now is at a usage limit of its own until/ : /may be at a usage limit of its own, so the Helper waits/)
    const { otherLimit: _unknownToIt, ...older } = raw
    const words = limitNoticeText(parseLimitNotice(JSON.stringify(older))!)
    assert.match(words, /Claude still refuses on this login\. The watcher now waits for the limit to reset/)
    if (dated) assert.ok(words.includes(iso(until).slice(0, 16).replace('T', ' ')), 'and until when')
  }
})

test('round 17: at the reset the login file, or the history, cannot be read, and that does not pass: nothing goes out for ten minutes, then the Helper goes by what it knows, and Fix never blames the one for the other', async () => {
  for (const [what, signedIn, enters, since] of [
    ['the login file', 'C', 1, 'before'],
    ['the history', 'C', 1, 'before'],
    // Known from before to be refused for longer: that is on the record, and needs no history. Also where it was signed in only then.
    ['the history', 'B', 0, 'before'],
    ['the history', 'B', 0, 'after'],
  ] as const) {
    const name = `${what}, on ${signedIn}, signed in ${since} that`
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade') })
    await looks(w, 4 * MIN)
    w.signIn('B')
    refusedWith(w, 'B', (ms) => limitLine(ms, w.now() - (w.now() % SEC) + 30 * HOUR))
    await looks(w, 4 * MIN)
    w.signIn('C')
    const reset = Math.ceil((w.now() + 60 * MIN) / SEC) * SEC
    refusedWith(w, 'C', (ms) => sessionLine(ms, reset))
    await looks(w, 4 * MIN)
    if (since === 'before') w.signIn(signedIn)
    w.show(PICKER)
    await looks(w, 3 * MIN)
    const { readFile, readTail, size } = w.fs as any
    let broken = true
    if (what === 'the login file') {
      w.fs.readFile = (path: string) => {
        if (broken && path === w.accountPath) throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
        return readFile(path)
      }
    } else {
      // One more refusal, with so much after the last known one that the usual end of the file does not hold it: the rest is not to be read.
      muchElse(w, 1100)
      refusedWith(w, 'C', (ms) => sessionLine(ms, reset))
      w.fs.readTail = (path: string, bytes: number) => (broken && path === w.transcriptPath && bytes > 1024 * 1024 ? null : readTail(path, bytes))
      if (size) (w.fs as any).size = size
    }
    if (since === 'after') {
      await looks(w, 3 * MIN)
      w.signIn(signedIn)
      await looks(w, 3 * MIN)
    }
    for (const seconds of [61, 5 * 60, 10 * 60]) {
      const out = await w.look(reset + seconds * SEC)
      assert.equal(w.entered(), 0, `${name}: ${seconds} s after the reset`)
      assert.match(freeLimitResult(out).detail, what === 'the login file' ? /could not read which Claude login is signed in/ : /could not read this agent's history/, `${name}: ${out.outcome}`)
      const free: any = limitFreeObservation(rowOf(w), w.ctx)
      assert.match(checkupWords(w.now(), free).actions[0].text ?? JSON.stringify(checkupWords(w.now(), free)), what === 'the login file' ? /could not read which Claude login is signed in/ : /could not read this agent's history/)
    }
    await looks(w, 5 * MIN)
    assert.equal(w.entered(), enters, `${name}: a quarter of an hour after the reset`)
  }
})

test('round 17: the login file cannot be read at one look hours after the reset, the first one of a Helper that was off: it asks again, and does not count from the reset', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR) })
  await looks(w, 4 * MIN)
  const { readFile } = w.fs
  w.fs.readFile = (path: string) => (path === w.accountPath ? '{"numStartups"' : readFile(path))
  await w.look(RESETS_AT + 30 * MIN)
  assert.equal(w.entered(), 0)
  w.fs.readFile = readFile
  await w.look(RESETS_AT + 31 * MIN)
  assert.equal(w.entered(), 1)
})

// -- round 18 (checkers A and B on 3a60ea1cd5) ---------------------------------------------------------------------

/** The last row of a screen that fits, by its number. */
const lastRow = (rows: string[], what: RegExp) => rows.map((row) => what.test(row)).lastIndexOf(true)
const CREDITS = '3. Add funds to continue with usage credits'
/** The limit screen with the choice that costs money, and the same with the pointer on that one. */
const PAID_PICKER = PICKER.replace('3. Upgrade your plan', CREDITS)
const ON_CREDITS = PAID_PICKER.replace('❯ 1. Stop', '  1. Stop').replace(`  ${CREDITS}`, `❯ ${CREDITS}`)
/** The rows of the dialog on such a screen, from the limit line to the footer. */
const dialogRows = (screen: string) => {
  const rows = screen.split('\n')
  return rows.slice(lastRow(rows, /You've hit your/), lastRow(rows, /[Ee]nter to confirm/) + 1)
}

test('round 18: the pointer moves to the choice that costs money right at the key, while the approved row is still to be read somewhere else on the screen: no key goes out', async () => {
  const row = PAID_PICKER.split('\n').find((line) => line.includes('❯ 1. Stop'))!
  assert.ok(ON_CREDITS.includes(`❯ ${CREDITS}`) && !ON_CREDITS.includes('❯ 1. Stop'))
  const rows = PAID_PICKER.split('\n')
  const footer = lastRow(rows, /[Ee]nter to confirm/)
  const upTo = rows.slice(0, footer + 1)
  for (const [name, screen, keys] of [
    ['nothing moved', PAID_PICKER, 1],
    ['the old row is quoted above it', `${row}\n${ON_CREDITS}`, 0],
    ['the old row is quoted inside a line above it', `Quoted: ${row}\n${ON_CREDITS}`, 0],
    ['the old row is quoted under it', `${ON_CREDITS}\n${row}`, 0],
    ['the old row stands where it stood, in a chat, with the dialog further down', [...rows.slice(0, rows.indexOf(row)).map(() => ''), row, '', ...dialogRows(ON_CREDITS)].join('\n'), 0],
    ['the whole old dialog stands where it stood, and the real one under it', [...upTo, '', ...dialogRows(ON_CREDITS)].join('\n'), 0],
    ['the old dialog stands where it stood, and under it the next one asks to pay', [...upTo, '', 'Add funds?', '  ❯ 1. Yes, add funds', '    2. No, go back', 'Enter to confirm'].join('\n'), 0],
    ['the same dialog, one row further down', `\n${PAID_PICKER}`, 0],
    ...['❯ 1. Switch to usage credits', '❯ Yes, add funds', '> 1. Yes, add funds', '1. Add funds'].map((choice) => [`the old dialog stands where it stood, and under it one with "${choice}"`, [...upTo, '', 'Add funds?', `  ${choice}`, 'Enter to confirm'].join('\n'), 0] as const),
  ] as const) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: PAID_PICKER })
    await looks(w, 4 * MIN)
    const { exec } = w.ctx
    let captures = 0
    let asked = 0
    w.ctx.exec = async (program: string, args: string[]) => {
      if (args[2] === 'capture-pane') captures++
      if (args[2] === 'if-shell' && asked++ === 0) w.show(screen)
      return exec(program, args)
    }
    w.signIn('B')
    const out: any = await looksUntil(w, () => captures > 1, 'the approved screen, twice')
    assert.equal(asked, 1, `${name}: tmux was asked for the key`)
    assert.equal(w.entered(), keys, name)
    if (keys === 0) assert.deepEqual([out.outcome, out.reason], ['not_pressed', 'screen_changed'], name)
  }
})

test('round 18: a chat that shows choices of its own, one with a pointer like that of the dialog, does not keep the key back', async () => {
  const rows = PAID_PICKER.split('\n')
  const limit = lastRow(rows, /You've hit your/)
  for (const chat of [['❯ 2. buy milk', ''], [`  ${CREDITS}`, ''], [`❯ ${CREDITS}`, ''], ['> 1. Yes, that one: #{pane_id}, [a-z]*; "50%" \\', '']]) {
    const screen = [...rows.slice(0, limit), ...chat, ...rows.slice(limit)].join('\n')
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen })
    await looks(w, 4 * MIN)
    w.signIn('B')
    await looksUntil(w, () => w.entered() > 0, `the key, with ${chat[0]} in the chat`)
    assert.deepEqual([w.entered(), w.enteredOn[0] === screen], [1, true], chat[0])
  }
})

test('round 18: two spaces after the number of the approved row: the key goes out, and not where the next dialog asks to pay', async () => {
  const wide = PAID_PICKER.replace('❯ 1. Stop', '❯ 1.  Stop')
  assert.notEqual(wide, PAID_PICKER)
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: wide })
  await looks(w, 4 * MIN)
  w.signIn('B')
  await looksUntil(w, () => w.entered() > 0, 'the key')
  assert.equal(w.entered(), 1)
  const marks = approvedMarks(wide)!
  const under = `${wide}\n  ❯ 1.  Yes, add funds`
  assert.notDeepEqual(marks.map(({ pattern }) => rowOn(under, pattern)), marks.map(({ row }) => row))
})

test('round 18: seven logins are refused in turn at the same weekly reset, and a free one cannot be started: three tries for each of the seven, and none more for one that is refused again before that reset', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
  const made: string[] = []
  const turn = async (who: Name) => {
    if (made.length > 0) {
      w.signIn(who)
      await looks(w, 4 * MIN)
      refusedNext(w, who)
    }
    await looks(w, 5 * MIN)
    w.signIn('C')
    const before = w.restarts.length
    await looks(w, 89 * MIN)
    made.push(`${who}${w.restarts.length - before}`)
  }
  for (const who of ['A', 'B', 'D', 'E', 'F', 'G', 'H', 'A', 'B', 'D', 'H'] as const) await turn(who)
  assert.deepEqual(made, ['A3', 'B3', 'D3', 'E3', 'F3', 'G3', 'H3', 'A0', 'B0', 'D0', 'H0'])
  assert.ok(w.fs.readFile(w.watchPath)!.length < 16 * 1024, 'and the record stays small')
  // Each of those counts goes at its own end: after the reset a new limit has three of its own, and nothing of the old ones is kept.
  await w.look(RESETS_AT + 2 * MIN)
  await looks(w, 2 * HOUR)
  const next = Math.ceil((w.now() + 40 * HOUR) / SEC) * SEC
  w.signIn('A')
  await looks(w, 4 * MIN)
  refusedWith(w, 'A', (ms) => limitLine(ms, next))
  await looks(w, 5 * MIN)
  w.signIn('C')
  const before = w.restarts.length
  await looks(w, 3 * HOUR)
  assert.equal(w.restarts.length - before, 3, 'three for the limit after that reset')
  assert.doesNotMatch(JSON.stringify(w.record().limitRestart), new RegExp(iso(RESETS_AT)), 'nothing of the stops before it')
})

test('round 18: seven logins had one try each, all at the same weekly reset: refused again each has the two that are left, and no third one', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
  const made: string[] = []
  for (const [round, minutes] of [[0, 5], [1, 100]] as const) for (const who of ['A', 'B', 'D', 'E', 'F', 'G', 'H'] as const) {
    if (round > 0 || who !== 'A') {
      w.signIn(who)
      await looks(w, 4 * MIN)
      refusedNext(w, who)
    }
    await looks(w, 5 * MIN)
    w.signIn('C')
    const before = w.restarts.length
    await looksUntil(w, () => w.restarts.length > before, `a try for ${who}`)
    await looks(w, minutes * MIN)
    made.push(`${who}${w.restarts.length - before}`)
  }
  assert.deepEqual(made, ['A1', 'B1', 'D1', 'E1', 'F1', 'G1', 'H1', 'A2', 'B2', 'D2', 'E2', 'F2', 'G2', 'H2'])
})

/** More than the end of the transcript that a look reads. */
const longerThanOneRead = () => Array.from({ length: 400 }, () => JSON.stringify({ type: 'system', text: 'x'.repeat(1000) })).join('\n')

/** The night's own limit with no reset in it, as the first thing Claude says of it, on a screen that cannot be pressed. */
async function stoppedOnAGuess(words: string, o: Parameters<typeof night>[0]) {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), ...o })
  await w.look(FIRST_READ_AT + SEC)
  w.fs.writeFile(w.transcriptPath, w.fs.readFile(w.transcriptPath)!.replace(limitLine(LIMIT_AT), undatedLine(LIMIT_AT, words)))
  w.fs.rm(w.watchPath)
  writtenJustNow(w)
  await looks(w, 4 * MIN)
  return w
}
/** The same, and three tries on a free login that did not go out. */
async function triedOnAGuess(words: string, o: Parameters<typeof night>[0] = {}) {
  const w = await stoppedOnAGuess(words, { restart: 'fails', ...o })
  w.signIn('B')
  await looks(w, 80 * MIN)
  assert.equal(w.restarts.length, 3, `${words}: three tries`)
  w.signIn('A')
  await looks(w, 4 * MIN)
  return w
}

test('round 18: three tries were made for a limit with no reset, then Claude gives the reset of it: the tries count until that one, so the next limit after it has three of its own', async () => {
  for (const words of ['API Error: Request rejected (429)', 'Weekly limit reached']) for (const helper of ['looks on', 'is off meanwhile'] as const) for (const later of [2 * MIN, 6 * HOUR]) {
    const name = `${words}, the Helper ${helper}, ${later / MIN} min after that reset`
    const w = await triedOnAGuess(words)
    const reset = Math.ceil((w.now() + 25 * MIN) / SEC) * SEC
    refusedWith(w, 'A', (ms) => sessionLine(ms, reset))
    if (helper === 'looks on') {
      await looks(w, 5 * MIN)
      await w.look(reset + 90 * SEC)
      await w.look(reset + later)
    } else {
      // The next refusal is there before the Helper sees the first one.
      w.append(`${requestLine(reset + later - SEC, 'A')}\n${sessionLine(reset + later, reset + later - (later % SEC) + 180 * MIN)}`)
      await w.look(reset + later + 10 * SEC)
    }
    if (helper === 'looks on') refusedWith(w, 'A', (ms) => sessionLine(ms, Math.ceil((ms + 180 * MIN) / SEC) * SEC))
    writtenJustNow(w)
    await looks(w, 4 * MIN)
    w.signIn('D')
    await looks(w, 100 * MIN)
    assert.deepEqual([w.restarts.length, halfAnHourApart(w.restarts)], [6, true], name)
  }
})

test('round 18: the same where the reset Claude gives is later than the guess was: until that reset there are no tries more', async () => {
  const w = await triedOnAGuess('API Error: Request rejected (429)')
  // The guess for these words was five hours.
  const reset = Math.ceil((LIMIT_AT + 40 * HOUR) / SEC) * SEC
  refusedWith(w, 'A', (ms) => limitLine(ms, reset))
  await looks(w, 5 * MIN)
  await w.look(LIMIT_AT + 7 * HOUR)
  refusedWith(w, 'A', (ms) => limitLine(ms, reset))
  await looks(w, 5 * MIN)
  w.signIn('D')
  await looks(w, 3 * HOUR)
  assert.equal(w.restarts.length, 3)
})

test('round 18: the same where the guess is over at the try for another login: the tries of the first one count until the reset Claude gave', async () => {
  const w = await triedOnAGuess('API Error: Request rejected (429)')
  const reset = Math.ceil((LIMIT_AT + 40 * HOUR) / SEC) * SEC
  refusedWith(w, 'A', (ms) => limitLine(ms, reset))
  await looks(w, 5 * MIN)
  await w.look(LIMIT_AT + 7 * HOUR)
  w.signIn('C')
  await looks(w, 4 * MIN)
  refusedWith(w, 'C', (ms) => limitLine(ms, Math.ceil((ms + 90 * HOUR) / SEC) * SEC))
  await looks(w, 5 * MIN)
  w.signIn('D')
  await looksUntil(w, () => w.restarts.length === 4, 'one for the other login')
  w.signIn('A')
  await looks(w, 4 * MIN)
  refusedWith(w, 'A', (ms) => limitLine(ms, reset))
  await looks(w, 5 * MIN)
  w.signIn('D')
  await looks(w, 100 * MIN)
  assert.equal(w.restarts.length, 4, 'none more for the first one')
})

test('round 18: the same where there was a restart for the limit of another login in between', async () => {
  const w = await triedOnAGuess('Weekly limit reached')
  w.signIn('C')
  await looks(w, 4 * MIN)
  refusedWith(w, 'C', (ms) => limitLine(ms, Math.ceil((ms + 90 * HOUR) / SEC) * SEC))
  await looks(w, 5 * MIN)
  w.signIn('D')
  await looks(w, 20 * MIN)
  assert.equal(w.restarts.length, 4, 'one for the other login')
  w.signIn('A')
  await looks(w, 4 * MIN)
  const reset = Math.ceil((w.now() + 25 * MIN) / SEC) * SEC
  refusedWith(w, 'A', (ms) => sessionLine(ms, reset))
  await looks(w, 5 * MIN)
  await w.look(reset + 90 * SEC)
  refusedWith(w, 'A', (ms) => sessionLine(ms, Math.ceil((ms + 180 * MIN) / SEC) * SEC))
  writtenJustNow(w)
  await looks(w, 4 * MIN)
  w.signIn('D')
  await looks(w, 100 * MIN)
  assert.equal(w.restarts.length, 7, 'three for the next limit of the first one')
})

test('round 18: two refusals with no reset, the later one with the shorter guess, and then Claude gives the reset: the tries go by it, whichever of the two the guess was for', async () => {
  for (const again of [false, true]) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
    await w.look(FIRST_READ_AT + SEC)
    w.fs.writeFile(w.transcriptPath, w.fs.readFile(w.transcriptPath)!.replace(limitLine(LIMIT_AT), undatedLine(LIMIT_AT, 'Weekly limit reached')))
    w.fs.rm(w.watchPath)
    writtenJustNow(w)
    await looks(w, 4 * MIN)
    refusedWith(w, 'A', (ms) => undatedLine(ms, 'API Error: Request rejected (429)'))
    await looks(w, 4 * MIN)
    w.signIn('B')
    await looks(w, 80 * MIN)
    assert.equal(w.restarts.length, 3)
    if (again) {
      // A restart for another login in between, and then one more refusal of the first kind: on the list it takes the place of the
      // first one, whose guess the tries go by.
      w.signIn('C')
      await looks(w, 4 * MIN)
      refusedWith(w, 'C', (ms) => limitLine(ms, Math.ceil((ms + 90 * HOUR) / SEC) * SEC))
      await looks(w, 5 * MIN)
      w.signIn('D')
      await looksUntil(w, () => w.restarts.length === 4, 'one for the other login')
    }
    w.signIn('A')
    if (again) {
      await looks(w, 4 * MIN)
      w.append(longerThanOneRead())
      refusedWith(w, 'A', (ms) => undatedLine(ms, 'Weekly limit reached'))
      await looks(w, 4 * MIN)
    }
    await w.look(LIMIT_AT + 6 * HOUR)
    const reset = Math.ceil((w.now() + 25 * MIN) / SEC) * SEC
    refusedWith(w, 'A', (ms) => sessionLine(ms, reset))
    await looks(w, 5 * MIN)
    const { otherStops = [], ...last } = w.record().limitRestart
    assert.equal([last, ...otherStops].find((made: any) => made.tries === 3).refusedUntil, iso(reset))
    await w.look(reset + 2 * MIN)
    refusedWith(w, 'A', (ms) => sessionLine(ms, reset + 4 * HOUR))
    writtenJustNow(w)
    await looks(w, 4 * MIN)
    w.signIn('D')
    await looks(w, 100 * MIN)
    assert.equal(w.restarts.length, again ? 7 : 6, 'three for the next limit')
  }
})

test('round 18: Claude gives a reset later than the guess while the Helper is off, and refuses the agent again after the guess was over, with that reset or with none: no tries more until that reset', async () => {
  for (const dated of [true, false]) {
    const w = await triedOnAGuess('API Error: Request rejected (429)')
    const reset = Math.ceil((LIMIT_AT + 40 * HOUR) / SEC) * SEC
    refusedWith(w, 'A', (ms) => limitLine(ms, reset))
    const againAt = LIMIT_AT + 7 * HOUR
    w.append(longerThanOneRead())
    w.append(`${requestLine(againAt - SEC, 'A')}\n${dated ? limitLine(againAt, reset) : undatedLine(againAt, 'API Error: Request rejected (429)')}`)
    await w.look(againAt + 10 * SEC)
    writtenJustNow(w)
    await looks(w, 5 * MIN)
    w.signIn('D')
    await looks(w, 3 * HOUR)
    assert.equal(w.restarts.length, 3, dated ? 'with that reset' : 'with none')
  }
})

test('round 18: the agent worked after tries for two stops: at another reset the first login has three of its own again, at the same one none', async () => {
  for (const [name, reset, tries] of [['another reset', RESETS_AT - 9 * HOUR, 3], ['the same reset', RESETS_AT, 0]] as const) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
    await looks(w, 4 * MIN)
    w.signIn('C')
    await looksUntil(w, () => w.restarts.length === 3, 'three for A')
    w.signIn('B')
    await looks(w, 4 * MIN)
    refusedWith(w, 'B', (ms) => limitLine(ms, RESETS_AT + 9 * HOUR))
    await looks(w, 5 * MIN)
    w.signIn('C')
    await looksUntil(w, () => w.restarts.length === 4, 'one for B')
    w.append(`${requestLine(w.now() + SEC, 'C')}\n${turnLine(w.now() + 2 * SEC)}`)
    writtenJustNow(w)
    await looks(w, 10 * MIN)
    w.signIn('A')
    await looks(w, 4 * MIN)
    refusedWith(w, 'A', (ms) => limitLine(ms, reset))
    await looks(w, 5 * MIN)
    w.signIn('D')
    await looks(w, 100 * MIN)
    assert.equal(w.restarts.length - 4, tries, name)
  }
})

test('round 18: three tries for a guess, Claude gives the reset, and the agent works: refused at that same reset again the login has no tries more, at a later one three', async () => {
  for (const [later, tries] of [[0, 0], [5 * HOUR, 3]] as const) {
    const w = await triedOnAGuess('Weekly limit reached')
    const reset = Math.ceil((w.now() + 60 * HOUR) / SEC) * SEC
    refusedWith(w, 'A', (ms) => limitLine(ms, reset))
    await looks(w, 5 * MIN)
    w.signIn('D')
    w.append(`${requestLine(w.now() + SEC, 'D')}\n${turnLine(w.now() + 2 * SEC)}`)
    writtenJustNow(w)
    await looks(w, 10 * MIN)
    const before = w.restarts.length
    w.signIn('A')
    await looks(w, 4 * MIN)
    refusedWith(w, 'A', (ms) => limitLine(ms, reset + later))
    await looks(w, 5 * MIN)
    w.signIn('D')
    await looks(w, 100 * MIN)
    assert.equal(w.restarts.length - before, tries, `${later / HOUR} h later`)
  }
})

test('round 18: a login change was no answer to a limit with no reset, then Claude gives the reset of it: from that one on a login change counts again', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), onEnter: (ms) => `${requestLine(ms + SEC, 'B')}\n${undatedLine(ms + 2 * SEC, 'Weekly limit reached')}` })
  await looks(w, 4 * MIN)
  w.signIn('B')
  await looksUntil(w, () => w.entered() === 1, 'the Enter on B')
  await looks(w, 5 * MIN)
  const off = w.record().loginProofOff
  assert.ok(Date.parse(off.until) - LIMIT_AT > 6 * 24 * HOUR, 'the login change is written off for a week, which is a guess')
  const reset = Math.ceil((w.now() + 90 * MIN) / SEC) * SEC
  refusedWith(w, 'B', (ms) => sessionLine(ms, reset))
  await looks(w, 5 * MIN)
  assert.equal(w.record().loginProofOff.until, iso(reset), 'until the reset that Claude gave')
  await w.look(reset + 30 * SEC)
  refusedWith(w, 'B', (ms) => sessionLine(ms, reset + 3 * HOUR))
  w.show(PICKER)
  await w.look(reset + 90 * SEC)
  await looks(w, 5 * MIN)
  const before = w.entered()
  w.signIn('D')
  await looks(w, 5 * MIN)
  assert.equal(w.entered(), before + 1, 'the next login change frees it')
})

/** B is refused for more than a day, C for less than an hour, and B is signed in again before that reset. The screen can be pressed. */
async function backOnB(o: Parameters<typeof night>[0] = {}) {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), ...o })
  await looks(w, 4 * MIN)
  w.signIn('B')
  await looks(w, 4 * MIN)
  const until = Math.ceil((w.now() + 30 * HOUR) / SEC) * SEC
  refusedWith(w, 'B', (ms) => limitLine(ms, until))
  await looks(w, 4 * MIN)
  w.signIn('C')
  await looks(w, 4 * MIN)
  const reset = Math.ceil((w.now() + 40 * MIN) / SEC) * SEC
  refusedWith(w, 'C', (ms) => sessionLine(ms, reset))
  await looks(w, 4 * MIN)
  w.signIn('B')
  await looks(w, 4 * MIN)
  w.show(PICKER)
  return { w, reset, until }
}

test('round 18: the login signed in is known to be refused for longer, and then the login file cannot be read, or names nobody: that is still known, so no key goes out until that limit is over', async () => {
  const busy = () => {
    throw Object.assign(new Error('busy'), { code: 'EACCES' })
  }
  for (const [how, read] of [['it throws', busy], ['half of it', () => '{"oauthAccount":'], ['nothing', () => null], ['empty', () => ''], ['signed out', () => '{}']] as const) for (const seen of ['a minute after the reset', 'before the reset'] as const) {
    const name = `${how}, last read ${seen}`
    const { w, reset, until } = await backOnB()
    if (seen === 'a minute after the reset') assert.equal((await w.look(reset + 61 * SEC)).noLogin, 'its_own_limit', name)
    const { readFile } = w.fs
    let broken = true
    w.fs.readFile = (path: string) => (broken && path === w.accountPath ? read() : readFile(path))
    for (const minutes of [2, 4, 5, 8, 12, 14, 17, 20, 70, 5 * 60]) await w.look(reset + minutes * MIN + SEC)
    assert.equal(w.entered(), 0, `${name}: B is refused for a day more`)
    await w.look(until + 30 * SEC)
    assert.equal(w.entered(), 0, `${name}: nor right at its end`)
    await w.look(until + 62 * SEC)
    await w.look(until + 12 * MIN)
    await w.look(until + 14 * MIN)
    assert.equal(w.entered(), 1, `${name}: that limit is over`)
    broken = false
  }
})

test('round 18: the same, and then the file says that a login nobody refused is signed in: the key goes out at that look', async () => {
  for (const seen of [true, false]) {
    const { w, reset } = await backOnB()
    if (seen) await w.look(reset + 61 * SEC)
    const { readFile } = w.fs
    w.fs.readFile = (path: string) => (path === w.accountPath ? '{"oauthAccount":' : readFile(path))
    for (const minutes of [2, 5, 12, 14]) await w.look(reset + minutes * MIN)
    assert.equal(w.entered(), 0)
    w.fs.readFile = readFile
    w.signIn('D')
    await w.look(reset + 16 * MIN)
    assert.equal(w.entered(), 1)
  }
})

test('round 18: a free login is signed in before the reset, the last thing the Helper could read: the login that was refused before it holds nothing', async () => {
  const { w, reset } = await backOnB()
  w.show(pointerOn('3. Upgrade'))
  await looks(w, 3 * MIN)
  assert.ok(w.record().signedInRefusedUntil, 'B is known to be refused')
  w.signIn('D')
  await looks(w, 3 * MIN)
  const { readFile } = w.fs
  w.fs.readFile = (path: string) => (path === w.accountPath ? '{"oauthAccount":' : readFile(path))
  w.show(PICKER)
  for (const minutes of [2, 5]) await w.look(reset + minutes * MIN)
  assert.equal(w.entered(), 0)
  for (const minutes of [13, 14]) await w.look(reset + minutes * MIN)
  assert.equal(w.entered(), 1)
})

test('round 18: Claude refuses the agent once more while the login file cannot be read, or names nobody: what is known of the login signed in still stands', async () => {
  for (const text of ['{"oauthAccount":', '{}']) for (const when of ['before the reset', 'after it']) {
    const name = `${text}, refused again ${when}`
    const { w, reset, until } = await backOnB()
    await looks(w, 3 * MIN)
    if (when === 'after it') await w.look(reset + 61 * SEC)
    const { readFile } = w.fs
    w.fs.readFile = (path: string) => (path === w.accountPath ? text : readFile(path))
    if (when === 'after it') await w.look(reset + 2 * MIN)
    refusedWith(w, 'C', (ms) => sessionLine(ms, reset))
    w.show(PICKER)
    for (const minutes of [3, 5, 8, 12.5, 14, 20, 75, 5 * 60]) await w.look(reset + minutes * MIN)
    assert.equal(w.entered(), 0, `${name}: B is refused for a day more`)
    for (const minutes of [1.1, 12, 14]) await w.look(until + minutes * MIN)
    assert.equal(w.entered(), 1, `${name}: that limit is over`)
  }
})

test('round 18: the login known to be refused was signed in while the agent worked on another one, and then the login file cannot be read: that is known too', async () => {
  for (const [who, keys] of [['B', 1], ['E', 2]] as const) {
    const { w } = await backOnB()
    w.signIn('D')
    await looksUntil(w, () => w.entered() === 1, 'the Enter on D')
    w.append(`${requestLine(w.now() + SEC, 'D')}\n${turnLine(w.now() + 2 * SEC)}`)
    await looks(w, 5 * MIN)
    w.signIn(who)
    await looks(w, 5 * MIN)
    const { readFile } = w.fs
    w.fs.readFile = (path: string) => (path === w.accountPath ? '{"oauthAccount":' : readFile(path))
    const reset = Math.ceil((w.now() + 90 * MIN) / SEC) * SEC
    refusedWith(w, 'D', (ms) => sessionLine(ms, reset))
    w.show(PICKER)
    await looks(w, 5 * MIN)
    for (const minutes of [1.1, 3, 5, 12, 14, 20]) await w.look(reset + minutes * MIN)
    assert.equal(w.entered(), keys, `${who} is signed in`)
  }
})

test('round 18: a login known to be refused is signed out while the agent is idle: at the reset of the next stop nothing goes out until somebody signs in', async () => {
  const { w } = await backOnB()
  w.signIn('D')
  await looksUntil(w, () => w.entered() === 1, 'the Enter on D')
  w.append(`${requestLine(w.now() + SEC, 'D')}\n${turnLine(w.now() + 2 * SEC)}`)
  w.show(IDLE)
  await looks(w, 5 * MIN)
  w.signIn('B')
  await looks(w, 30 * MIN)
  w.fs.writeFile(w.accountPath, '{}')
  await looks(w, 30 * MIN)
  const reset = Math.ceil((w.now() + 25 * MIN) / SEC) * SEC
  refusedWith(w, 'D', (ms) => sessionLine(ms, reset))
  w.show(PICKER)
  await looks(w, 5 * MIN)
  for (const minutes of [1.1, 3, 12, 30, 90]) await w.look(reset + minutes * MIN)
  assert.equal(w.entered(), 1, 'nobody is signed in')
  w.signIn('E')
  await looksUntil(w, () => w.entered() === 2, 'the Enter on E')
})

test('round 18: a login is known to be refused, nobody can say any more who is signed in, and the agent works again: its next stop is not held by that', async () => {
  for (const [text, minutes] of [['{"numStartups":7}', 1.1], ['{"oauthAccount":', 14]] as const) {
    const { w } = await backOnB()
    await looks(w, 3 * MIN)
    const { readFile } = w.fs
    w.fs.readFile = (path: string) => (path === w.accountPath ? text : readFile(path))
    w.show(IDLE)
    w.append(`${requestLine(w.now() + SEC, 'D')}\n${turnLine(w.now() + 2 * SEC)}`)
    await looks(w, 10 * MIN)
    const reset = Math.ceil((w.now() + 60 * MIN) / SEC) * SEC
    refusedWith(w, 'D', (ms) => sessionLine(ms, reset))
    w.show(PICKER)
    await looks(w, 5 * MIN)
    for (const at of [1.1, 3, 6, 9, 12.5, 14]) if (at <= minutes) await w.look(reset + at * MIN)
    assert.equal(w.entered(), 1, text)
  }
})

test('round 18: its owner signs in to a free login and out again before the key: nothing goes out while nobody is signed in, and the next free login frees the agent', async () => {
  for (const first of [5, 40, 70]) for (const restart of [true, false]) {
    const name = `the first look ${first} s after the sign in, ${restart ? 'with' : 'without'} a restart`
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), ...(restart ? { restart: true } : {}) })
    await looks(w, 4 * MIN)
    const at = w.now()
    w.signIn('D')
    await w.look(at + first * SEC)
    assert.equal(w.entered(), 0, name)
    w.fs.writeFile(w.accountPath, '{}')
    for (const look of [1, 2, 3]) await w.look(at + (first + look * 75) * SEC)
    assert.deepEqual([w.entered(), w.restarts.length], [0, 0], name)
    w.signIn('E')
    await looksUntil(w, () => w.entered() === 1, `${name}: the key on E`)
  }
})

test('round 18: its owner signs out of a login known to be refused, before the reset: signed out is no other login, so no key goes out until somebody signs in', async () => {
  for (const wait of [20, 75, 200]) for (const text of ['{}', '{"numStartups":7}']) {
    const { w, reset } = await backOnB()
    await looks(w, 3 * MIN)
    const { readFile } = w.fs
    w.fs.readFile = (path: string) => (path === w.accountPath ? text : readFile(path))
    await w.look(w.now() + wait * SEC)
    await looks(w, 5 * MIN)
    assert.ok(w.now() < reset)
    assert.equal(w.entered(), 0, `${wait} s after it, ${text}`)
    w.fs.readFile = readFile
    w.signIn('D')
    await looksUntil(w, () => w.entered() === 1, 'the key on D')
  }
})

test('round 18: the login file cannot be read for ten minutes, on a login known to be refused for longer: its owner is told so once, and Fix says that it may be so', async () => {
  const { w, reset } = await backOnB()
  w.fs.rm(w.noticePath)
  const { readFile } = w.fs
  w.fs.readFile = (path: string) => (path === w.accountPath ? '{"oauthAccount":' : readFile(path))
  let out: any
  const told: string[] = []
  for (const minutes of [2, 5, 13, 14, 30]) {
    out = await w.look(reset + minutes * MIN)
    const raw = readFile(w.noticePath)
    if (raw) told.push(limitNoticeText(parseLimitNotice(raw)!))
    w.fs.rm(w.noticePath)
  }
  assert.equal(told.length, 1, told.join('\n'))
  assert.match(told[0]!, /may be at a usage limit of its own, so the Helper waits/)
  assert.match(freeLimitResult(out).detail, /may be at a usage limit of its own/)
})

test('round 18: the Helper is cut off in a restart onto the other organization of the refused person, and that one is refused too: it is the new session\'s refusal where the agent\'s connector started in between, so no more restarts land on it', async () => {
  for (const by of ['the lock', 'the live marker'] as const) for (const fetched of [false, true]) for (const [boot, atMs, restarts] of [
    ['none', null, 3],
    ['before the restart', -SEC, 3],
    ['between the two', 600, 1],
    ['after the refusal', 5 * SEC, 3],
  ] as const) {
    const name = `${by}: ${boot}${fetched ? ', and the profile is fetched again after the refusal' : ''}`
    const w = night({ platform: 'linux', logins: [], calmFile: accountFile('A2', LIMIT_AT - 3 * HOUR), file: accountFile('A2', LIMIT_AT - 3 * HOUR), restart: 'fails', screen: pointerOn('3. Upgrade') })
    w.signInAt('A2', LIMIT_AT - 3 * HOUR)
    const { restart } = w.ctx
    let cut: string | null = null
    w.ctx.restart = async (...asked: any[]) => {
      cut ??= w.fs.readFile(w.watchPath)
      return restart(...asked)
    }
    await looks(w, 5 * MIN)
    w.signIn('A')
    await looksUntil(w, () => w.restarts.length === 1, `${name}: the first try`)
    const madeAt = Date.parse(JSON.parse(cut!).agents['912'].limitRestart.at)
    w.fs.writeFile(w.watchPath, cut!)
    w.fs.rm(w.noticePath)
    w.append(`${requestLine(madeAt + SEC, 'A')}\n${limitLine(madeAt + 1800)}`)
    writtenJustNow(w)
    const row = rowOf(w)
    if (atMs !== null && by === 'the lock') w.fs.writeFile(`${row.credentialsPath}.lock`, JSON.stringify({ pid: 78, heartbeatAt: madeAt + atMs + SEC, bootedAt: madeAt + atMs }))
    if (atMs !== null && by === 'the live marker') w.fs.writeFile(row.liveMarkerPath, JSON.stringify({ firstLiveAt: iso(madeAt + atMs), lastLiveAt: iso(madeAt + atMs + SEC), bootedAt: iso(madeAt + atMs) }))
    if (fetched) w.fs.writeFile(w.accountPath, accountFile('A', madeAt + 30 * SEC))
    await w.look(madeAt + 3 * MIN)
    await looks(w, 105 * MIN)
    assert.deepEqual([w.restarts.length, halfAnHourApart(w.restarts)], [restarts, true], name)
  }
})

test('round 18: the same cut, and the refusal after it names the person of the stop and not the one that restart was made on: it is the old session\'s, whatever started in between, so the free login keeps its tries', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), restart: 'fails', screen: pointerOn('3. Upgrade') })
  const { restart } = w.ctx
  let cut: string | null = null
  w.ctx.restart = async (...asked: any[]) => {
    cut ??= w.fs.readFile(w.watchPath)
    return restart(...asked)
  }
  await looks(w, 5 * MIN)
  w.signIn('B')
  await looksUntil(w, () => w.restarts.length === 1, 'the first try')
  const madeAt = Date.parse(JSON.parse(cut!).agents['912'].limitRestart.at)
  w.fs.writeFile(w.watchPath, cut!)
  w.append(`${requestLine(madeAt + SEC, 'A')}\n${limitLine(madeAt + 1800)}`)
  writtenJustNow(w)
  w.fs.writeFile(`${rowOf(w).credentialsPath}.lock`, JSON.stringify({ pid: 78, heartbeatAt: madeAt + 2 * SEC, bootedAt: madeAt + 600 }))
  await w.look(madeAt + 3 * MIN)
  await looks(w, 105 * MIN)
  assert.deepEqual([w.restarts.length, halfAnHourApart(w.restarts)], [3, true])
})

test('round 18: a restart went out, so the tries made before it are over: the first login has three new ones when it is refused again, also with a failed try for another stop in between', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
  const fails = w.ctx.restart
  await looks(w, 4 * MIN)
  w.signIn('C')
  await looksUntil(w, () => w.restarts.length === 2, 'two tries for the first stop')
  w.ctx.restart = async () => {
    w.append(`${requestLine(w.now() + SEC, 'C')}\n${turnLine(w.now() + 2 * SEC)}`)
    w.restarts.push(w.now())
    return { how: 'marker', message: 'ok', restartedAtMs: w.now(), ok: true, back: true }
  }
  await looksUntil(w, () => w.restarts.length === 3, 'the third one goes out')
  w.ctx.restart = fails
  await looks(w, 10 * MIN)
  const turn = async (who: Name, forMs: number) => {
    w.signIn(who)
    await looks(w, 4 * MIN)
    refusedNext(w, who)
    await looks(w, 5 * MIN)
    w.signIn('C')
    const before = w.restarts.length
    await looks(w, forMs)
    return w.restarts.length - before
  }
  assert.equal(await turn('B', 20 * MIN), 1, 'one for the second login')
  assert.equal(await turn('A', 100 * MIN), 3, 'three for the first one, refused again')
  assert.equal(await turn('B', 100 * MIN), 2, 'and the two that were left for the second')
})

test('round 18: a try on the other organization of the refused person failed, its owner starts the agent by hand on that login, and it is refused as well: no more restarts land on it', async () => {
  for (const [started, restarts] of [[true, 1], [false, 3]] as const) {
    const w = night({ platform: 'linux', logins: [], calmFile: accountFile('A2', LIMIT_AT - 3 * HOUR), file: accountFile('A2', LIMIT_AT - 3 * HOUR), restart: 'fails', screen: pointerOn('3. Upgrade') })
    w.signInAt('A2', LIMIT_AT - 3 * HOUR)
    await looks(w, 5 * MIN)
    w.signIn('A')
    await looksUntil(w, () => w.restarts.length === 1, 'the first try')
    await looks(w, 5 * MIN)
    const ms = w.now()
    if (started) w.fs.writeFile(`${rowOf(w).credentialsPath}.lock`, JSON.stringify({ pid: 78, heartbeatAt: ms + SEC, bootedAt: ms }))
    refusedNext(w, 'A', 5 * SEC)
    await looks(w, 105 * MIN)
    assert.deepEqual([w.restarts.length, halfAnHourApart(w.restarts)], [restarts, true], started ? 'started by hand' : 'the old session, refused again')
  }
})

test('round 18: its owner was told that the login signed in is at a limit of its own, and then the login file cannot be read: that is not told a second time', async () => {
  const { w, reset } = await backOnB()
  w.fs.rm(w.noticePath)
  const { readFile } = w.fs
  const told: string[] = []
  for (const minutes of [1.1, 2, 5, 13, 14, 30, 90]) {
    await w.look(reset + minutes * MIN)
    w.fs.readFile = (path: string) => (path === w.accountPath ? '{"oauthAccount":' : readFile(path))
    const raw = readFile(w.noticePath)
    if (raw) told.push(limitNoticeText(parseLimitNotice(raw)!))
    w.fs.rm(w.noticePath)
  }
  assert.deepEqual([told.length, w.entered()], [1, 0], told.join('\n'))
  assert.match(told[0]!, /is at a usage limit of its own until/)
})

// -- round 19 (checker A on 61a0a41ddf) ---------------------------------------------------------------------------

/** The agent works on this login for so long. */
async function worksOn(w: ReturnType<typeof night>, who: Name, forMs: number) {
  w.append(`${requestLine(w.now() + SEC, who)}\n${turnLine(w.now() + 2 * SEC)}`)
  writtenJustNow(w)
  w.show(IDLE)
  await looks(w, forMs)
}

test('round 19: a limit with no reset, the restart for it works, and its login is signed in again and meets a limit with a reset while the guess for the first one still runs: the free login frees the agent again', async () => {
  for (const platform of ['linux', 'win32'] as const) for (const words of ['API Error: Request rejected (429)', 'Weekly limit reached']) for (const answers of [true, false]) {
    const name = `${platform}, ${words}, ${answers ? 'its login answered in between' : 'only the free one answered'}`
    let reset = 0
    const w = await stoppedOnAGuess(words, { platform, restart: true, onEnter: (ms) => `${requestLine(ms + SEC, 'A')}\n${limitLine(ms + 2 * SEC, reset)}` })
    w.signIn('D')
    await looksUntil(w, () => w.restarts.length === 1, `${name}: the first restart`)
    await worksOn(w, 'D', 70 * MIN)
    w.signIn('A')
    await looks(w, 4 * MIN)
    if (answers) await worksOn(w, 'A', 30 * MIN)
    reset = Math.ceil((w.now() + 40 * HOUR) / SEC) * SEC
    refusedWith(w, 'A', (ms) => limitLine(ms, reset))
    w.show(PICKER)
    await looks(w, 5 * MIN)
    w.signIn('D')
    for (let i = 0; i < 40 && w.restarts.length === 1; i++) {
      w.show(PICKER)
      await w.look(w.now() + 75 * SEC)
    }
    assert.deepEqual([w.entered(), w.restarts.length], [1, 2], `${name}: one Enter, which the old session refuses, and the restart after it`)
  }
})

test('round 19: the same where three restarts went out and the Helper saw none of them come back, but the agent works on the free login: that is over, so the same login, refused later with a reset, holds nobody on it', async () => {
  let reset = 0
  const w = await stoppedOnAGuess('Weekly limit reached', { restart: true, onEnter: (ms) => `${requestLine(ms + SEC, 'A')}\n${limitLine(ms + 2 * SEC, reset)}` })
  w.ctx.restart = async () => {
    w.restarts.push(w.now())
    return { how: 'marker', message: 'not back yet', restartedAtMs: w.now(), ok: true, back: false }
  }
  w.signIn('D')
  await looksUntil(w, () => w.restarts.length === 3, 'three that went out')
  await worksOn(w, 'D', 70 * MIN)
  w.signIn('A')
  await looks(w, 4 * MIN)
  reset = Math.ceil((w.now() + 40 * HOUR) / SEC) * SEC
  refusedWith(w, 'A', (ms) => limitLine(ms, reset))
  w.show(PICKER)
  await looks(w, 5 * MIN)
  w.signIn('D')
  await looksUntil(w, () => w.entered() === 1, 'the Enter that is refused')
  await looks(w, 10 * MIN)
  assert.equal(w.restarts.length, 4)
})

test('round 19: tries that did not go out for a limit with no reset, then its login answers, and meets a limit with a reset: that is a new one, with three tries of its own. Where it never answered it is the same one still', async () => {
  for (const tried of [1, 3]) for (const [who, more] of [['A', 3], ['D', 3 - tried]] as const) {
    const w = await stoppedOnAGuess('Weekly limit reached', { restart: 'fails' })
    w.signIn('D')
    await looksUntil(w, () => w.restarts.length === tried, `${tried} for the first one`)
    if (who === 'A') w.signIn('A')
    await looks(w, 4 * MIN)
    await worksOn(w, who, 30 * MIN)
    w.signIn('A')
    await looks(w, 4 * MIN)
    refusedWith(w, 'A', (ms) => limitLine(ms, Math.ceil((ms + 40 * HOUR) / SEC) * SEC))
    w.show(pointerOn('3. Upgrade'))
    await looks(w, 5 * MIN)
    w.signIn('D')
    await looks(w, 100 * MIN)
    assert.deepEqual([w.restarts.length - tried, halfAnHourApart(w.restarts)], [more, true], `${tried} tries before, then ${who} answers`)
  }
})

test('round 19: tries that did not go out for a limit with no reset, then the other organization of that person works, and meets a limit with a reset: that one has three tries of its own', async () => {
  for (const screen of [pointerOn('3. Upgrade'), PICKER]) {
    let reset = 0
    // After an Enter the old session goes on, on that organization, whoever is signed in by then.
    const w = await triedOnAGuess('Weekly limit reached', { onEnter: (ms) => `${requestLine(ms + SEC, 'A2')}\n${limitLine(ms + 2 * SEC, reset)}` })
    w.signIn('A2')
    await looks(w, 4 * MIN)
    await worksOn(w, 'A2', 30 * MIN)
    reset = Math.ceil((w.now() + 40 * HOUR) / SEC) * SEC
    refusedWith(w, 'A2', (ms) => limitLine(ms, reset))
    w.show(screen)
    await looks(w, 5 * MIN)
    w.signIn('D')
    for (const end = w.now() + 100 * MIN; w.now() < end; ) {
      const entered = w.entered()
      w.show(screen)
      await w.look(w.now() + 75 * SEC)
      if (w.entered() > entered) writtenJustNow(w)
    }
    const name = screen === PICKER ? 'after an Enter that is refused' : 'on a screen that cannot be pressed'
    assert.deepEqual([w.entered(), w.restarts.length, halfAnHourApart(w.restarts)], [screen === PICKER ? 1 : 0, 6, true], name)
  }
})

/** The agent's daemon says at every look which Claude process it belongs to, or it said so for the last time that long ago. */
function belongsTo(w: ReturnType<typeof night>, claudePid: number, agoMs = 0) {
  const { readFile } = w.fs
  w.fs.readFile = (path: string) => !path.endsWith('agent-state.json') ? readFile(path) : JSON.stringify({
    schemaVersion: 1, assistantId: '912', pid: 4242, claudePid, runningVersion: '0.92.89', pendingRestartVersion: null, turnInFlight: false, turnSignal: 'none',
    pendingMessages: 0, pendingPermissions: 0, activeOperations: 0, threadWork: 0, lastActivityAt: null, ownerWaitingSince: null, sessionId: null, updatedAt: iso(w.now() - agoMs),
  })
}

test('round 19: a try on the other organization of the refused person failed, and then only the connector of the old session starts again: that is no new session, so its next refusal says nothing of that login, which has its other two tries', async () => {
  for (const [name, before, after, restarts, ago = [0, 0]] of [
    ['the same Claude', 77, 77, 3], ['a new Claude', 77, 78, 1], ['nobody knows which Claude it was', null, 78, 1], ['nobody knows which one it is', 77, null, 1],
    ['which one it was is old news', 77, 77, 1, [HOUR, 0]], ['which one it is is old news', 77, 77, 1, [0, HOUR]],
  ] as Array<[string, number | null, number | null, number, [number, number]?]>) {
    const w = night({ platform: 'linux', logins: [], calmFile: accountFile('A2', LIMIT_AT - 3 * HOUR), file: accountFile('A2', LIMIT_AT - 3 * HOUR), restart: 'fails', screen: pointerOn('3. Upgrade') })
    const { readFile } = w.fs
    if (before !== null) belongsTo(w, before, ago[0])
    w.signInAt('A2', LIMIT_AT - 3 * HOUR)
    await looks(w, 5 * MIN)
    w.signIn('A')
    await looksUntil(w, () => w.restarts.length === 1, 'the first try')
    await looks(w, 5 * MIN)
    w.fs.readFile = readFile
    if (after !== null) belongsTo(w, after, ago[1])
    w.fs.writeFile(`${rowOf(w).credentialsPath}.lock`, JSON.stringify({ pid: 4242, heartbeatAt: w.now() + SEC, bootedAt: w.now() }))
    refusedNext(w, 'A', 5 * SEC)
    await looks(w, 105 * MIN)
    assert.deepEqual([w.restarts.length, halfAnHourApart(w.restarts)], [restarts, true], name)
  }
})

test('round 19: the Helper is cut off in a restart onto the other organization of the refused person, and then only the connector of the old session starts again: its next refusal is the old session\'s still, so the two tries that are left are made', async () => {
  for (const [name, after, restarts] of [['the same Claude', 77, 3], ['a new Claude', 78, 1]] as const) {
    const w = night({ platform: 'linux', logins: [], calmFile: accountFile('A2', LIMIT_AT - 3 * HOUR), file: accountFile('A2', LIMIT_AT - 3 * HOUR), restart: 'fails', screen: pointerOn('3. Upgrade') })
    const { readFile } = w.fs
    belongsTo(w, 77)
    w.signInAt('A2', LIMIT_AT - 3 * HOUR)
    const { restart } = w.ctx
    let cut: string | null = null
    w.ctx.restart = async (...asked: any[]) => {
      cut ??= readFile(w.watchPath)
      return (restart as any)(...asked)
    }
    await looks(w, 5 * MIN)
    w.signIn('A')
    await looksUntil(w, () => w.restarts.length === 1, 'the first try')
    const madeAt = Date.parse(JSON.parse(cut!).agents['912'].limitRestart.at)
    // What is on the disk when it is cut off right after the act.
    w.fs.writeFile(w.watchPath, cut!)
    w.append(`${requestLine(madeAt + SEC, 'A')}\n${limitLine(madeAt + 1800)}`)
    writtenJustNow(w)
    w.fs.readFile = readFile
    belongsTo(w, after)
    w.fs.writeFile(`${rowOf(w).credentialsPath}.lock`, JSON.stringify({ pid: 4242, heartbeatAt: madeAt + 2 * SEC, bootedAt: madeAt + 600 }))
    await w.look(madeAt + 3 * MIN)
    await looks(w, 105 * MIN)
    assert.deepEqual([w.restarts.length, halfAnHourApart(w.restarts)], [restarts, true], name)
  }
})

test('round 19: three tries for a limit with no reset did not go out, the agent works on the free login, and Claude names the reset of it only with the refusal of an Enter: no fourth try at that look or later', async () => {
  let reset = 0
  const w = await triedOnAGuess('Weekly limit reached', { onEnter: (ms) => `${requestLine(ms + SEC, 'A')}\n${limitLine(ms + 2 * SEC, reset)}` })
  w.signIn('D')
  await worksOn(w, 'D', 30 * MIN)
  w.signIn('A')
  await looks(w, 4 * MIN)
  refusedWith(w, 'A', (ms) => undatedLine(ms, 'Weekly limit reached'))
  w.show(PICKER)
  await looks(w, 5 * MIN)
  reset = Math.ceil((w.now() + 40 * HOUR) / SEC) * SEC
  w.signIn('D')
  while (w.entered() === 0) await w.look(w.now() + 75 * SEC)
  assert.deepEqual([w.restarts.length, w.record().limitRestart.resetsAt], [3, iso(reset)], 'at the look of that Enter')
  writtenJustNow(w)
  await looks(w, 100 * MIN)
  assert.equal(w.restarts.length, 3)
})

test('round 19: a login change was no answer to a limit with no reset, Claude refuses that login again with none, and gives the reset only after that: it is written off until that reset', async () => {
  const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), onEnter: (ms) => `${requestLine(ms + SEC, 'B')}\n${undatedLine(ms + 2 * SEC, 'Weekly limit reached')}` })
  await looks(w, 4 * MIN)
  w.signIn('B')
  await looksUntil(w, () => w.entered() === 1, 'the Enter on B')
  await looks(w, 5 * MIN)
  // From here on the first of the two is out of what a look reads.
  w.append(longerThanOneRead())
  refusedWith(w, 'B', (ms) => undatedLine(ms, 'Weekly limit reached'))
  await looks(w, 10 * MIN)
  const reset = Math.ceil((w.now() + 90 * MIN) / SEC) * SEC
  refusedWith(w, 'B', (ms) => sessionLine(ms, reset))
  await looks(w, 5 * MIN)
  assert.equal(w.record().loginProofOff.until, iso(reset))
})

test('round 19: a limit with no reset, the other organization of that person is signed in for a while, and Claude gives the reset to the old session: signed in again after it, the first login gets its key right away, and not once the guess is over', async () => {
  for (const platform of ['linux', 'win32'] as const) for (const by of ['the refusal of an Enter', 'the refusal of a message'] as const) {
    const reset = Math.ceil((LIMIT_AT + 3 * HOUR) / SEC) * SEC
    const w = await stoppedOnAGuess('Weekly limit reached', { platform, screen: PICKER, onEnter: (ms) => (ms > reset ? turnLine(ms + 2 * SEC) : `${requestLine(ms + SEC, 'A')}\n${limitLine(ms + 2 * SEC, reset)}`) })
    if (by === 'the refusal of a message') w.show(pointerOn('3. Upgrade'))
    w.signIn('A2')
    await looks(w, 5 * MIN)
    if (by === 'the refusal of a message') {
      w.signIn('D')
      await looks(w, 5 * MIN)
      refusedWith(w, 'A', (ms) => limitLine(ms, reset))
      await looks(w, 5 * MIN)
    }
    const entered = w.entered()
    assert.equal(entered, by === 'the refusal of an Enter' ? 1 : 0)
    writtenJustNow(w)
    w.signIn('A')
    while (w.now() < reset + 10 * MIN) {
      w.show(PICKER)
      await w.look(w.now() + 2 * MIN)
    }
    assert.equal(w.entered(), entered + 1, `${platform}, ${by}`)
  }
})

test('round 19: tries that did not go out for a limit with no reset, and nobody could tell which organization of that person was answered since: the reset of the next limit is not that of the first, which has three tries of its own', async () => {
  for (const second of ['A', 'A2'] as const) for (const why of ['the Helper was off', 'the Helper was off, and that person was answered and refused once more', 'the login file was cut off at that look'] as const) {
    const w = await triedOnAGuess('Weekly limit reached')
    w.signIn('D')
    await worksOn(w, 'D', 30 * MIN)
    const at = w.now()
    const reset = Math.ceil((at + 40 * HOUR) / SEC) * SEC
    w.show(pointerOn('3. Upgrade'))
    const before = w.restarts.length
    if (why !== 'the login file was cut off at that look') {
      w.signInAt(second, at + MIN)
      w.append(`${requestLine(at + 5 * MIN, second)}\n${turnLine(at + 5 * MIN + SEC)}\n${requestLine(at + 30 * MIN, second)}\n${limitLine(at + 30 * MIN + SEC, reset)}`)
      if (why !== 'the Helper was off') w.append(`${requestLine(at + 31 * MIN, second)}\n${turnLine(at + 31 * MIN + SEC)}\n${requestLine(at + 31 * MIN + 20 * SEC, second)}\n${limitLine(at + 31 * MIN + 21 * SEC, reset)}`)
      w.fs.writeFile(w.wakePath, JSON.stringify({ login: loginTokenOf(accountFile(second, 1)), woke: null }))
      w.fs.touch(w.wakePath, at + 31 * MIN + 30 * SEC)
      w.signInAt('D', at + 32 * MIN)
      await w.look(at + 34 * MIN)
    } else {
      w.signIn(second)
      await looks(w, 4 * MIN)
      const ms = w.now()
      w.append(`${requestLine(ms + SEC, second)}\n${turnLine(ms + 2 * SEC)}\n${requestLine(ms + 20 * SEC, second)}\n${limitLine(ms + 21 * SEC, reset)}`)
      const whole = w.fs.readFile(w.accountPath)!
      w.fs.writeFile(w.accountPath, whole.slice(0, 40))
      await w.look(ms + 75 * SEC)
      w.fs.writeFile(w.accountPath, whole)
      writtenJustNow(w)
      await looks(w, 5 * MIN)
      w.signIn('D')
    }
    // Never more than three within five hours, so those before are to be older than that where nothing proves another stop.
    for (const end = w.now() + 5 * HOUR; w.restarts.length === before && w.now() < end; ) await w.look(w.now() + 75 * SEC)
    await looks(w, 100 * MIN)
    assert.deepEqual([w.restarts.length - before, halfAnHourApart(w.restarts)], [3, true], `${second}, ${why}`)
  }
})

test('round 19: a login change was no answer to a limit with no reset, and the reset that Claude gives later is after the end of that guess: the free login counts again once the guess is over, and does not wait for that reset', async () => {
  const words = 'API Error: Request rejected (429)'
  // The Enter went to D, and D is at a limit of its own.
  const w = await stoppedOnAGuess(words, { screen: PICKER, restart: true, onEnter: (ms) => `${requestLine(ms + SEC, 'D')}\n${undatedLine(ms + 2 * SEC, words)}` })
  w.signIn('D')
  await looksUntil(w, () => w.entered() === 1, 'the Enter that is refused')
  writtenJustNow(w)
  await looks(w, 5 * MIN)
  const guessMs = Date.parse(w.record().loginProofOff.until)
  refusedWith(w, 'D', (ms) => limitLine(ms, Math.ceil((LIMIT_AT + 40 * HOUR) / SEC) * SEC))
  w.show(pointerOn('3. Upgrade'))
  await looks(w, 10 * MIN)
  w.signIn('C')
  while (w.now() < guessMs - 2 * MIN) await w.look(w.now() + 75 * SEC)
  assert.equal(w.restarts.length, 0, 'written off until then')
  await looks(w, 10 * MIN)
  assert.equal(w.restarts.length, 1)
})

// -- round 20 (after #552): a limit with no date on a screen that can be pressed --------------------------------------

/** The night's limit, with a reset or with none, on the screen that can be pressed. Its one Enter is answered by this refusal. */
async function stoppedOnThePicker(dated: boolean, answer: (ms: number) => string, o: Parameters<typeof night>[0] = {}) {
  const w = dated ? night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), onEnter: answer, ...o }) : await stoppedOnAGuess('Weekly limit reached', { screen: PICKER, onEnter: answer, ...o })
  if (dated) await looks(w, 4 * MIN)
  return w
}
/** A request on this login, refused with this reset (null: none), and before it one that was answered (`turn`). */
const refusedNow = (named: Name | null, resetsAtMs: number | null, { turn = false, words = 'Weekly limit reached' } = {}) => (ms: number) =>
  [...(turn ? [requestLine(ms + SEC, named), turnLine(ms + 2 * SEC)] : []), requestLine(ms + 3 * SEC, named), resetsAtMs === null ? undatedLine(ms + 4 * SEC, words) : limitLine(ms + 4 * SEC, resetsAtMs)].join('\n')

test('round 20: a limit with no reset on a screen that can be pressed, and a free login is signed in: the old session refuses the one Enter, and the agent is restarted at once, as on a screen that cannot be pressed', async () => {
  const other = RESETS_AT + 26 * HOUR
  for (const platform of ['linux', 'win32', 'darwin'] as const) for (const [first, then, who, named, restarts] of [
    // No reset at the stop, none with the refusal of the Enter, or on one side only.
    ['none', null, 'D', 'A', 1], ['none', null, 'D', null, 1], ['none', null, 'A2', 'A', 1],
    ['none', other, 'D', 'A', 1], ['none', other, 'D', null, 1], ['none', other, 'A2', 'A', 1],
    ['dated', null, 'D', 'A', 1], ['dated', null, 'D', null, 1], ['dated', null, 'A2', 'A', 1],
    // Another reset: the request says who was refused, and that is not the login signed in. Where it cannot say so it is another limit.
    ['dated', other, 'D', 'A', 1], ['dated', other, 'D', null, 0], ['dated', other, 'A2', 'A', 0],
    // The login signed in was refused: a limit of its own.
    ['none', null, 'D', 'D', 0], ['none', other, 'D', 'D', 0], ['dated', null, 'D', 'D', 0], ['dated', other, 'D', 'D', 0],
  ] as const) {
    const name = `${platform}: ${first}, then ${then === null ? 'none' : 'another'}, ${who} signed in, the refused request names ${named ?? 'nobody'}`
    const w = await stoppedOnThePicker(first === 'dated', refusedNow(named, then), { platform, restart: true })
    w.signIn(who)
    await looksUntil(w, () => w.entered() === 1, `${name}: the Enter`)
    assert.equal(w.restarts.length, restarts, `${name}: at the look of that Enter`)
    await looks(w, 5 * HOUR + 10 * MIN)
    assert.deepEqual([w.entered(), w.restarts.length], [1, restarts], `${name}: and nothing more`)
  }
})

test('round 20: tries that did not go out for a limit with no reset, then the old session is answered on its login while the free one is signed in, and that login is refused with a reset at its very next request: a new limit, with three tries of its own', async () => {
  for (const platform of ['linux', 'win32'] as const) for (const tried of [1, 3]) for (const answered of [true, false]) {
    const w = await stoppedOnAGuess('Weekly limit reached', { platform, restart: 'fails' })
    w.signIn('D')
    await looksUntil(w, () => w.restarts.length === tried, `${tried} for the first one`)
    if (answered) await worksOn(w, 'A', 30 * MIN)
    w.signIn('A')
    await looks(w, 4 * MIN)
    refusedWith(w, 'A', (ms) => limitLine(ms, Math.ceil((ms + 40 * HOUR) / SEC) * SEC))
    w.show(pointerOn('3. Upgrade'))
    await looks(w, 5 * MIN)
    w.signIn('D')
    await looks(w, 100 * MIN)
    assert.deepEqual([w.restarts.length - tried, halfAnHourApart(w.restarts)], [answered ? 3 : 3 - tried, true], `${platform}, ${tried} tries before, ${answered ? 'answered in between' : 'never answered: the same limit still'}`)
  }
})

/** Each kind of a stop with no reset on one side at least, and who is signed in and named: nobody can say more, or the request does. */
const NO_RESET_STOPS = [
  ['none', null, 'D', 'A'], ['none', null, 'D', null], ['none', null, 'A2', 'A'], ['none', RESETS_AT + 26 * HOUR, 'D', 'A'], ['dated', null, 'A2', 'A'],
] as const
const stopName = ([first, then, who, named]: (typeof NO_RESET_STOPS)[number]) => `${first}, then ${then === null ? 'none' : 'another'}, ${who} signed in, ${named ?? 'nobody'} named`

test('round 20: after that Enter the restart has to wait, for Claude Code, for a login file cut off, or for its owner, who goes back to the limited login: nothing is written off, and it is made once it can be, with no other Enter', async () => {
  for (const [i, stop] of NO_RESET_STOPS.entries()) for (const why of ['Claude Code leaves HOAI out', 'the login file is cut off', 'back on the limited login'] as const) {
    if (why === 'Claude Code leaves HOAI out' && i > 0) continue // The next kind waits for that too.
    const [first, then, who, named] = stop
    const name = `${stopName(stop)}: ${why}`
    const w = await stoppedOnThePicker(first === 'dated', refusedNow(named, then), { restart: true })
    w.signIn(who)
    if (why !== 'the login file is cut off') leftOut(w, w.now())
    const { readFile } = w.fs
    let cutOff = why === 'the login file is cut off'
    w.fs.readFile = (path: string) => (cutOff && w.entered() === 1 && path === w.accountPath ? '{"oauthAccount":' : readFile(path))
    const at: any = await looksUntil(w, () => w.entered() === 1, `${name}: the Enter`)
    assert.deepEqual([at.outcome, w.restarts.length, w.record().loginProofOff], ['restart_due', 0, undefined], `${name}: at that look`)
    if (why === 'back on the limited login') {
      w.signIn('A')
      await looks(w, 40 * MIN)
      assert.equal(w.restarts.length, 0, `${name}: not on that one`)
      w.signIn(who)
    }
    cutOff = false
    await looksUntil(w, () => w.restarts.length === 1, `${name}: the restart`)
    await looks(w, 10 * MIN)
    assert.deepEqual([w.entered(), w.restarts.length], [1, 1], name)
  }
})

test('round 20: the restarts after that Enter do not go out: three tries in all, half an hour apart, also with a message refused in between, one Enter, and its owner is told once', async () => {
  for (const stop of NO_RESET_STOPS) for (const messages of [false, true]) {
    const [first, then, who, named] = stop
    const name = `${stopName(stop)}${messages ? ', a message every quarter of an hour' : ''}`
    const w = await stoppedOnThePicker(first === 'dated', refusedNow(named, then), { restart: 'fails' })
    w.signIn(who)
    const { rename } = w.fs
    const told: any[] = []
    w.fs.rename = (from: string, to: string) => {
      rename(from, to)
      if (to === w.noticePath) told.push(parseLimitNotice(w.fs.readFile(to)!))
    }
    await looksUntil(w, () => w.entered() === 1, `${name}: the Enter`)
    for (let i = 0; i < 20; i++) {
      if (messages) refusedWith(w, named, (ms) => (then === null ? undatedLine(ms, 'Weekly limit reached') : limitLine(ms, then)))
      w.show(PICKER)
      await looks(w, 15 * MIN)
    }
    assert.deepEqual([w.entered(), w.restarts.length, halfAnHourApart(w.restarts)], [1, 3, true], name)
    assert.deepEqual(told.map((one) => [one.outcome, one.notRestarted, one.pressedAt !== null]), [['not_taken', true, true]], `${name}: an older agent is not to say that no Enter could be pressed`)
  }
})

test('round 20: the login that was signed in is used up too: one restart after that Enter, its new session is refused, and nothing more goes out', async () => {
  for (const stop of NO_RESET_STOPS) {
    const [first, then, who, named] = stop
    const w = await stoppedOnThePicker(first === 'dated', refusedNow(named, then), { restart: true })
    w.ctx.restart = async () => {
      w.restarts.push(w.now())
      refusedWith(w, who, (ms) => undatedLine(ms, 'Weekly limit reached'))
      w.show(PICKER)
      return { how: 'marker', message: 'ok', restartedAtMs: w.now(), ok: true, back: false, refused: { resetsAtMs: null } }
    }
    w.signIn(who)
    await looksUntil(w, () => w.restarts.length === 1, stopName(stop))
    for (let i = 0; i < 8; i++) {
      await looks(w, HOUR)
      refusedWith(w, who, (ms) => undatedLine(ms, 'Weekly limit reached'))
      w.show(PICKER)
    }
    assert.deepEqual([w.entered(), w.restarts.length], [1, 1], stopName(stop))
  }
})

test('round 20: a restart went out and did not come back, then the screen can be pressed and the old session refuses the Enter: that one restart counts for this stop, so no other one follows it within minutes', async () => {
  for (const stop of [...NO_RESET_STOPS, ['dated', RESETS_AT, 'D', 'A'] as const]) {
    const [first, then, who, named] = stop
    const name = stopName(stop as (typeof NO_RESET_STOPS)[number])
    const w = await stoppedOnThePicker(first === 'dated', refusedNow(named, then), { restart: true, screen: pointerOn('3. Upgrade') })
    w.ctx.restart = async () => {
      w.restarts.push(w.now())
      return { how: 'marker', message: 'not back yet', restartedAtMs: w.now(), ok: true, back: false }
    }
    w.signIn(who)
    await looksUntil(w, () => w.restarts.length === 1, `${name}: the first`)
    await looks(w, 6 * MIN)
    w.show(PICKER)
    await looksUntil(w, () => w.entered() === 1, `${name}: the Enter`)
    await looks(w, 3 * HOUR)
    assert.deepEqual([w.entered(), halfAnHourApart(w.restarts)], [1, true], `${name}: ${w.restarts.map((ms) => iso(ms)).join(', ')}`)
    if (first === 'dated' || who === 'A2') continue // That restart was on A2, so the refusal after it counts as A2's.
    const before = w.restarts.length
    w.signIn('A')
    await worksOn(w, 'A', 30 * MIN)
    refusedWith(w, 'A', (ms) => undatedLine(ms, 'Weekly limit reached'))
    w.show(pointerOn('3. Upgrade'))
    await looks(w, 5 * MIN)
    w.signIn(who)
    await looks(w, 20 * MIN)
    assert.equal(w.restarts.length, before + 1, `${name}: the next limit is a new one`)
  }
})

test('round 20: that Enter was answered, and only then a refusal with no reset came: where nobody can say whose it is it is a limit of the login in use. Where the request names the limited one it is the old session\'s', async () => {
  for (const [who, named, restarts] of [['D', 'A', 1], ['D', null, 0], ['A2', 'A', 0]] as const) {
    const w = await stoppedOnThePicker(false, refusedNow(named, null, { turn: true }), { restart: true })
    w.signIn(who)
    await looksUntil(w, () => w.entered() === 1, 'the Enter')
    await looks(w, HOUR)
    assert.deepEqual([w.entered(), w.restarts.length], [1, restarts], `${who} signed in, ${named ?? 'nobody'} named`)
  }
})

test('round 20: that Enter closed the screen with nothing waiting, and the next message is refused with no reset: the old session\'s still, so the agent is restarted. Hours later only where the request says so', async () => {
  for (const [who, named, after, restarts] of [['D', 'A', 90 * MIN, 1], ['D', null, 90 * MIN, 1], ['A2', 'A', 90 * MIN, 1], ['D', 'A', 6 * HOUR, 1], ['D', null, 6 * HOUR, 0]] as const) {
    const w = await stoppedOnThePicker(false, () => '', { restart: true })
    w.signIn(who)
    await looksUntil(w, () => w.entered() === 1, 'the Enter')
    await looks(w, after)
    assert.equal(w.restarts.length, 0, 'at its prompt')
    refusedWith(w, named, (ms) => undatedLine(ms, 'Weekly limit reached'))
    w.show(PICKER)
    await looks(w, HOUR)
    assert.deepEqual([w.entered(), w.restarts.length], [1, restarts], `${who} signed in, ${named ?? 'nobody'} named, ${after / HOUR} hours later`)
  }
})

test('round 20: that Enter was answered, and then refused with the name of the limited login: a restart that has to wait is made for whoever is signed in by then, also where the next refusal can no longer say whose it is', async () => {
  for (const second of ['D', 'A2'] as const) {
    const w = await stoppedOnThePicker(false, refusedNow('A', null, { turn: true }), { restart: true })
    w.signIn('D')
    leftOut(w, w.now())
    await looksUntil(w, () => w.entered() === 1, 'the Enter')
    await looks(w, 3 * MIN)
    w.signIn(second)
    refusedWith(w, 'A', (ms) => undatedLine(ms, 'Weekly limit reached'))
    w.show(PICKER)
    await looksUntil(w, () => w.restarts.length === 1, `${second}: the restart`)
    await looks(w, 2 * HOUR)
    assert.deepEqual([w.entered(), w.restarts.length], [1, 1], `${second} signed in by then`)
  }
})

test('round 20: another reset after that Enter, and the request names a person who has two organizations: a limit of the one signed in, which is left out until then, also at a later stop of another login', async () => {
  const later = RESETS_AT + 26 * HOUR
  const w = await stoppedOnThePicker(true, refusedNow('A', later), { restart: true })
  w.signIn('A2')
  await looksUntil(w, () => w.entered() === 1, 'the Enter')
  await looks(w, 30 * MIN)
  assert.equal(w.restarts.length, 0, 'no restart on it')
  assert.equal(typeof w.record().refusals.at(-1).login, 'string', 'it is on the list as that login\'s own')
  w.signIn('D')
  await looks(w, 5 * MIN)
  assert.equal(w.restarts.length, 0, 'option A: that one is used up, and then a third is signed in')
  await worksOn(w, 'D', 2 * HOUR)
  refusedWith(w, 'D', (ms) => limitLine(ms, w.now() + 40 * HOUR))
  w.show(pointerOn('3. Upgrade'))
  await looks(w, 5 * MIN)
  w.signIn('A2')
  await looks(w, 2 * HOUR)
  assert.deepEqual([w.entered(), w.restarts.length], [1, 0], 'still out')
  w.signIn('E')
  await looks(w, HOUR)
  assert.deepEqual([w.entered(), w.restarts.length], [1, 1], 'one that nobody refused')
})

test('round 20: that Enter closed the screen, and the next message is refused with another reset than the stop\'s, by a request that names nobody: a limit of the login signed in, so no restart', async () => {
  const w = await stoppedOnThePicker(true, () => '', { restart: true })
  w.signIn('D')
  await looksUntil(w, () => w.entered() === 1, 'the Enter')
  await looks(w, 20 * MIN)
  refusedWith(w, null, (ms) => limitLine(ms, RESETS_AT + 26 * HOUR))
  w.show(PICKER)
  await looks(w, HOUR)
  assert.deepEqual([w.entered(), w.restarts.length], [1, 0])
})

test('round 20: tries that did not go out before and after that Enter are of that one limit: once the agent worked, the next limit with no reset has three of its own', async () => {
  const w = await stoppedOnThePicker(false, refusedNow('A', null), { restart: 'fails', screen: pointerOn('3. Upgrade') })
  w.signIn('D')
  await looksUntil(w, () => w.restarts.length === 1, 'the first try')
  w.show(PICKER)
  await looksUntil(w, () => w.entered() === 1, 'the Enter')
  await looks(w, 100 * MIN)
  assert.deepEqual([w.entered(), w.restarts.length], [1, 3], 'three in all')
  w.signIn('A')
  await worksOn(w, 'A', 30 * MIN)
  refusedWith(w, 'A', (ms) => undatedLine(ms, 'Weekly limit reached'))
  w.show(pointerOn('3. Upgrade'))
  await looks(w, 5 * MIN)
  w.signIn('D')
  await looks(w, 100 * MIN)
  assert.deepEqual([w.entered(), w.restarts.length, halfAnHourApart(w.restarts)], [1, 6, true])
})

test('round 20: that Enter was answered and then refused, the restart has to wait, and its owner starts the agent by hand on the new login, which is refused too: a new stop, so another free login frees it', async () => {
  const w = await stoppedOnThePicker(false, refusedNow('A', null, { turn: true }), { restart: true })
  w.signIn('D')
  leftOut(w, w.now())
  await looksUntil(w, () => w.entered() === 1, 'the Enter')
  await looks(w, 2 * MIN)
  assert.equal(w.restarts.length, 0, 'held')
  refusedWith(w, 'D', (ms) => undatedLine(ms, 'Weekly limit reached'))
  w.show(pointerOn('3. Upgrade'))
  await looks(w, 20 * MIN)
  assert.equal(w.restarts.length, 0, 'not on the login that was refused')
  w.signIn('E')
  await looks(w, HOUR)
  assert.deepEqual([w.entered(), w.restarts.length], [1, 1])
})

/** The connector of the agent starts (again): its owner tapped Restart, or it came back inside the old session. */
const connectorStarts = (w: ReturnType<typeof night>) => w.fs.writeFile(`${rowOf(w).credentialsPath}.lock`, JSON.stringify({ pid: 4242, heartbeatAt: w.now(), bootedAt: w.now() }))

test('round 20: that Enter closed the screen, and then somebody started a session, by hand or with Restart: its refusal is of the login signed in, also with no reset, so nothing goes out on that one', async () => {
  for (const how of ['by hand', 'with Restart'] as const) for (const [who, named] of [['D', null], ['A2', 'A2'], ['A2', null]] as const) for (const reset of ['none', 'its own'] as const) {
    const name = `${how}, ${who} signed in, ${named ?? 'nobody'} named, ${reset === 'none' ? 'no reset' : 'with a reset'}`
    const w = await stoppedOnThePicker(false, () => '', { restart: 'fails' })
    w.signIn(who)
    await looksUntil(w, () => w.entered() === 1, `${name}: the Enter`)
    await looks(w, 30 * MIN)
    const line = (ms: number) => (reset === 'none' ? undatedLine(ms, 'Weekly limit reached') : limitLine(ms, RESETS_AT + 30 * HOUR))
    if (how === 'by hand') {
      startedByHand(w)
      const path = w.transcriptPath.replace(SID, SID2)
      w.fs.writeFile(path, `${requestLine(w.now() + SEC, named, { sessionId: SID2, ...(named ? { account: stampOf(named, SID2) } : {}) })}\n${line(w.now() + 2 * SEC)}\n`)
      w.fs.touch(path, w.now())
    } else {
      connectorStarts(w)
      await looks(w, 10 * MIN)
      refusedWith(w, named, line)
    }
    w.show(pointerOn('3. Upgrade'))
    await looks(w, 3 * HOUR)
    assert.deepEqual([w.entered(), w.restarts.length], [1, 0], name)
  }
})

test('round 20: the connector only came back inside the old session after that Enter, by the Claude process the agent names: no new session, so its next refusal with no reset gets the restart', async () => {
  for (const [who, named] of [['D', null], ['A2', 'A'], ['D', 'A']] as const) {
    const w = await stoppedOnThePicker(false, () => '', { restart: true })
    belongsTo(w, 77)
    w.signIn(who)
    await looksUntil(w, () => w.entered() === 1, 'the Enter')
    await looks(w, 30 * MIN)
    connectorStarts(w)
    await looks(w, 10 * MIN)
    refusedWith(w, named, (ms) => undatedLine(ms, 'Weekly limit reached'))
    w.show(PICKER)
    await looks(w, HOUR)
    assert.deepEqual([w.entered(), w.restarts.length], [1, 1], `${who} signed in, ${named ?? 'nobody'} named`)
  }
})

test('round 20: three tries did not go out, and that person was answered on their other organization while the Helper did not see it signed in: nobody knows that the first one is over its limit, so it gets no three tries more', async () => {
  for (const unseen of ['the Helper was off', 'between two looks', 'the login file could not be read'] as const) {
    const reset = Math.ceil((LIMIT_AT + 5 * 24 * HOUR) / SEC) * SEC
    const w = await stoppedOnAGuess('Weekly limit reached', { restart: 'fails' })
    w.signIn('D')
    await looksUntil(w, () => w.restarts.length === 3, 'three tries')
    const { readFile } = w.fs
    const from = w.now()
    const cutOff = unseen === 'the login file could not be read'
    const gap = unseen === 'between two looks' ? 20 * SEC : 5 * MIN
    if (cutOff) w.fs.readFile = (path: string) => (path === w.accountPath ? '{"oauthAccount":' : readFile(path))
    w.signInAt('A2', from + gap / 4)
    w.append(`${requestLine(from + gap / 2, 'A2')}\n${turnLine(from + gap / 2 + SEC)}`)
    w.show(IDLE)
    w.fs.touch(w.transcriptPath, from + gap / 2 + SEC)
    if (cutOff) await w.look(from + gap - SEC)
    w.signInAt('D', from + gap)
    w.fs.readFile = readFile
    await w.look(from + gap + 30 * SEC)
    await looks(w, 30 * MIN)
    w.signIn('A')
    await looks(w, 4 * MIN)
    refusedWith(w, 'A', (ms) => limitLine(ms, reset))
    w.show(pointerOn('3. Upgrade'))
    await looks(w, 5 * MIN)
    w.signIn('D')
    await looks(w, 100 * MIN)
    assert.equal(w.restarts.length, 3, unseen)
  }
})

test('round 20: the last of three restarts after that Enter failed, and its owner could not be told at that look: the next one tells them, and an older agent does not say that nothing was pressed', async () => {
  for (const [first, then, named] of [['none', null, 'A'], ['none', null, null], ['dated', null, 'A'], ['dated', RESETS_AT + 26 * HOUR, 'A'], ['dated', RESETS_AT, 'A']] as const) {
    const w = await stoppedOnThePicker(first === 'dated', refusedNow(named, then), { restart: 'fails' })
    const { rename } = w.fs
    const told: any[] = []
    let held = false
    w.fs.rename = (from: string, to: string) => {
      if (to === w.noticePath && held) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
      rename(from, to)
      if (to === w.noticePath) told.push(parseLimitNotice(w.fs.readFile(to)!))
    }
    w.signIn('D')
    await looksUntil(w, () => w.restarts.length === 2, 'two tries')
    held = true
    await looksUntil(w, () => w.restarts.length === 3, 'the last one')
    held = false
    await looks(w, 30 * MIN)
    assert.deepEqual(told.map((one) => [one.outcome, one.notRestarted, one.pressedAt !== null]), [['not_taken', true, true]], `${first}, then ${then}, ${named} named`)
  }
})

test('round 20: one message is refused between the tries after that Enter, and later another free login is signed in: its owner is told once, with the time the agent stopped', async () => {
  for (const [first, then] of [['none', null], ['dated', RESETS_AT], ['dated', null]] as const) for (const [who, free] of [['A2', 'D'], ['A2', 'A2'], ['D', 'D']] as const) for (const later of [null, RESETS_AT]) {
    const name = `${first}, then ${then}, ${who} signed in, ${free} later, ${later}`
    const line = (resetsAtMs: number | null) => (ms: number) => (resetsAtMs === null ? undatedLine(ms, 'Weekly limit reached') : limitLine(ms, resetsAtMs))
    const w = await stoppedOnThePicker(first === 'dated', refusedNow('A', then), { restart: 'fails' })
    const { rename } = w.fs
    const told: any[] = []
    w.fs.rename = (from: string, to: string) => {
      rename(from, to)
      if (to === w.noticePath) told.push(parseLimitNotice(w.fs.readFile(to)!))
    }
    w.signIn(who)
    await looksUntil(w, () => w.restarts.length === 1, `${name}: the first try`)
    await looks(w, 10 * MIN)
    refusedWith(w, 'A', line(then))
    w.show(PICKER)
    await looks(w, 90 * MIN)
    w.signIn('A')
    await looks(w, 6 * MIN)
    refusedWith(w, 'A', line(later))
    w.show(PICKER)
    await looks(w, 10 * MIN)
    w.signIn(free)
    await looks(w, 2 * HOUR)
    assert.deepEqual(told.map((one) => [one.notRestarted, iso(Date.parse(one.limitAt))]), [[true, iso(LIMIT_AT)]], name)
  }
})

test('round 20: the login change was written off at the look of that Enter, by an older Helper or one that could not restart: the restart is made once it can be. Not where the login signed in was refused, or after an answer that nobody can place', async () => {
  for (const [first, who, named, then, turn, restarts] of [
    ['none', 'D', 'A', null, false, 1], ['none', 'D', null, null, false, 1], ['none', 'D', 'A', RESETS_AT, false, 1], ['dated', 'D', 'A', RESETS_AT + 26 * HOUR, false, 1],
    ['none', 'D', 'D', null, false, 0], ['dated', 'D', null, RESETS_AT + 26 * HOUR, false, 0], ['none', 'D', null, null, true, 0],
  ] as const) {
    const w = await stoppedOnThePicker(first === 'dated', refusedNow(named, then, { turn }), { restart: true })
    const { restart } = w.ctx
    delete (w.ctx as any).restart
    w.signIn(who)
    await looksUntil(w, () => w.entered() === 1, 'the Enter')
    await looks(w, 20 * MIN)
    assert.equal(typeof w.record().loginProofOff?.until, 'string', 'written off')
    w.ctx.restart = restart
    await looks(w, HOUR)
    assert.deepEqual([w.entered(), w.restarts.length], [1, restarts], `${first}, then ${then}, ${who} signed in, ${named ?? 'nobody'} named${turn ? ', answered in between' : ''}`)
  }
})

/** Every notice the Helper writes for the agent. */
function noticesOf(w: ReturnType<typeof night>) {
  const { rename } = w.fs
  const told: any[] = []
  w.fs.rename = (from: string, to: string) => {
    rename(from, to)
    if (to === w.noticePath) told.push(parseLimitNotice(w.fs.readFile(to)!))
  }
  return told
}

test('round 20: the login change was written off at the look of that Enter and stays so, where no restart can be made or that refusal is a limit of the login signed in: its owner is told once, whatever is refused after that', async () => {
  for (const [name, first, who, named, then, restart, before] of [
    ['this Helper cannot restart', 'none', 'D', 'A', null, null, 0],
    ['three tries went before that Enter', 'none', 'D', 'A', null, 'fails', 3],
    ['another reset, and nobody named', 'dated', 'D', null, RESETS_AT + 26 * HOUR, true, 0],
  ] as const) {
    const w = await stoppedOnThePicker(first === 'dated', refusedNow(named, then), { restart: restart ?? true, screen: before > 0 ? pointerOn('3. Upgrade') : PICKER })
    if (restart === null) delete (w.ctx as any).restart
    w.signIn(who)
    if (before > 0) await looksUntil(w, () => w.restarts.length === before, `${name}: the tries`)
    await looks(w, 35 * MIN)
    w.show(PICKER)
    const told = noticesOf(w)
    if (w.entered() === 0) await looksUntil(w, () => w.entered() === 1, `${name}: the Enter`)
    const lines = w.logs.length
    for (let i = 0; i < 4; i++) {
      await looks(w, 10 * MIN)
      refusedWith(w, named, (ms) => (then === null ? undatedLine(ms, 'Weekly limit reached') : limitLine(ms, then)))
      w.show(PICKER)
    }
    await looks(w, 10 * MIN)
    assert.deepEqual([w.entered(), w.restarts.length], [1, before], name)
    assert.ok(told.length <= 1, `${name}: ${JSON.stringify(told.map((one) => [one.outcome, one.limitAt]))}`)
    assert.ok(w.logs.slice(lines).filter((line: string) => line.includes('only the reset time counts now')).length <= 1, `${name}: written off once`)
  }
})

test('round 20: after that Enter somebody starts the agent by hand on the login signed in, and that one is refused too: that is a limit of its own, so nothing goes out when a third is signed in (option A), and it is left out at a later stop of another login', async () => {
  for (const reset of [null, RESETS_AT + 50 * HOUR]) {
    const w = await stoppedOnThePicker(false, () => '', { restart: true })
    w.signIn('A2')
    await looksUntil(w, () => w.entered() === 1, 'the Enter')
    await looks(w, 30 * MIN)
    startedByHand(w)
    const path = w.transcriptPath.replace(SID, SID2)
    const says = (name: Name, line: (ms: number) => string) => {
      w.fs.writeFile(path, `${w.fs.readFile(path) ?? ''}${requestLine(w.now() + SEC, name, { sessionId: SID2, account: stampOf(name, SID2) })}\n${line(w.now() + 2 * SEC)}\n`)
      w.fs.touch(path, w.now())
    }
    says('A2', (ms) => (reset === null ? undatedLine(ms, 'Weekly limit reached') : limitLine(ms, reset)))
    w.show(pointerOn('3. Upgrade'))
    await looks(w, 30 * MIN)
    w.signIn('D')
    await looks(w, 2 * MIN)
    says('D', turnLine)
    w.show(IDLE)
    await looks(w, HOUR)
    says('D', (ms) => limitLine(ms, w.now() + 40 * HOUR))
    w.show(pointerOn('3. Upgrade'))
    await looks(w, 5 * MIN)
    w.signIn('A2')
    await looks(w, 2 * HOUR)
    assert.equal(w.restarts.length, 0, `${reset === null ? 'no reset' : 'with a reset'}: known to be used up`)
  }
})

test('round 20: the refusal of that Enter has no request before it and no session in it: that does not make it another session\'s, so the restart follows', async () => {
  const bare = (ms: number) => {
    const { sessionId: _session, ...line } = JSON.parse(undatedLine(ms + 4 * SEC, 'Weekly limit reached'))
    return JSON.stringify(line)
  }
  const w = await stoppedOnThePicker(false, bare, { restart: true })
  w.signIn('D')
  await looks(w, 30 * MIN)
  assert.deepEqual([w.entered(), w.restarts.length], [1, 1])
})

test('round 20: the login change was written off at the look of that Enter, that limit is over, and the old session met a new one while the Helper was off: that Enter is of the one before, so nothing goes out on it', async () => {
  const w = await stoppedOnThePicker(true, (ms) => refusedNow('A', ms < RESETS_AT ? RESETS_AT : null)(ms), { restart: true })
  const { restart } = w.ctx
  delete (w.ctx as any).restart
  w.signIn('D')
  await looksUntil(w, () => w.entered() === 1, 'the Enter')
  await looks(w, 5 * MIN)
  assert.equal(typeof w.record().loginProofOff?.until, 'string', 'written off')
  w.ctx.restart = restart
  w.append(`${requestLine(RESETS_AT + 5 * MIN, 'A')}\n${undatedLine(RESETS_AT + 5 * MIN + SEC, 'Weekly limit reached')}`)
  w.fs.touch(w.transcriptPath, RESETS_AT + 5 * MIN + SEC)
  w.show(PICKER)
  await w.look(RESETS_AT + 10 * MIN)
  await looks(w, 30 * MIN)
  assert.deepEqual([w.entered(), w.restarts.length, w.record().loginProofOff], [1, 0, undefined])
})

test('round 20: that Enter freed the agent, and later it meets another limit, whose three tries do not go out: tries before that Enter do not count for it, and its owner is told once, with the time of that one and no Enter', async () => {
  const [last, next] = [Math.ceil((LIMIT_AT + 6 * HOUR) / SEC) * SEC, Math.ceil((LIMIT_AT + 20 * 24 * HOUR) / SEC) * SEC]
  for (const [first, then, before, later] of [['none', next, 0, 8 * HOUR], ['none', next, 3, 8 * HOUR], ['none', next, 3, 2 * HOUR], ['none', null, 0, 9 * 24 * HOUR], ['dated', null, 0, 2 * HOUR], ['dated', last, 0, 2 * HOUR]] as const) {
    const name = `${first}, then ${then === null ? 'none' : iso(then)}, ${before} tries before, ${later / HOUR} hours later`
    const w = await stoppedOnThePicker(first === 'dated', (ms) => `${requestLine(ms + SEC, 'A')}\n${turnLine(ms + 2 * SEC)}`, { restart: 'fails', screen: before > 0 ? pointerOn('3. Upgrade') : PICKER })
    w.signIn('D')
    if (before > 0) await looksUntil(w, () => w.restarts.length === before, `${name}: the tries before`)
    w.show(PICKER)
    await looksUntil(w, () => w.entered() === 1, `${name}: the Enter`)
    w.show(IDLE)
    await looks(w, 5 * MIN)
    w.signIn('A')
    await w.look(w.now() + later)
    await looks(w, 5 * MIN)
    const told = noticesOf(w)
    refusedWith(w, 'A', (ms) => (then === null ? undatedLine(ms, 'Weekly limit reached') : limitLine(ms, then)))
    const stoppedAt = w.now() + 2 * SEC
    w.show(pointerOn('3. Upgrade'))
    await looks(w, 5 * MIN)
    w.signIn('D')
    await looks(w, 2 * HOUR)
    assert.deepEqual([w.entered(), w.restarts.length], [1, before + 3], name)
    assert.deepEqual(told.map((one) => `${iso(Date.parse(one.limitAt))} ${one.pressedAt}`), [`${iso(stoppedAt)} null`], name)
  }
})

test('round 20: the restart after that Enter went out and is not known to be back: that login change is spent, so its owner gets no second notice and no second restart, whoever is signed in after that', async () => {
  for (const stop of NO_RESET_STOPS) {
    const [first, then, who, named] = stop
    const w = await stoppedOnThePicker(first === 'dated', refusedNow(named, then), { restart: true })
    let out = 0
    ;(w.ctx as any).restart = async () => { out++; return { ok: true, back: false } }
    const told = noticesOf(w)
    w.signIn(who)
    await looksUntil(w, () => out === 1, 'the restart')
    w.show(PICKER)
    await looks(w, 10 * MIN)
    w.signIn('A')
    await looks(w, 15 * MIN)
    w.signIn(who)
    await looks(w, 2 * HOUR)
    assert.deepEqual([w.entered(), out, told.map((one) => one.outcome)], [1, 1, ['restart_failed']], stopName(stop))
  }
})

test('round 20: a restart failed on a screen that cannot be pressed, and that person, who has two organizations, is refused with no reset: with no Enter in between it counts as a limit of the login signed in, as before', async () => {
  const w = await stoppedOnAGuess('Weekly limit reached', { restart: 'fails' })
  w.signIn('A2')
  await looksUntil(w, () => w.restarts.length === 1, 'the first try')
  await looks(w, 5 * MIN)
  refusedWith(w, 'A', (ms) => undatedLine(ms, 'Weekly limit reached'))
  w.show(pointerOn('3. Upgrade'))
  await looks(w, 2 * HOUR)
  assert.deepEqual([w.restarts.length, typeof w.record().refusals.at(-1).login], [1, 'string'])
})

test('round 20: two tries after that Enter did not go out, the agent worked again after the reset, and the next limit gets three that do not go out either: its owner is told the time of that one, once', async () => {
  const [first, second] = [Math.ceil((LIMIT_AT + 80 * MIN) / SEC) * SEC, Math.ceil((LIMIT_AT + 30 * HOUR) / SEC) * SEC]
  // A guess of five hours: that stop is off the list by then, and says no more that it was answered.
  const w = await stoppedOnAGuess('API Error: Request rejected (429)', { screen: PICKER, onEnter: refusedNow('A', first), restart: 'fails' })
  w.signIn('D')
  await looksUntil(w, () => w.restarts.length === 2, 'two tries')
  w.signIn('A')
  await w.look(first + 5 * MIN)
  await worksOn(w, 'A', 10 * MIN)
  await w.look(w.now() + 6 * HOUR)
  await looks(w, 5 * MIN)
  const told = noticesOf(w)
  refusedWith(w, 'A', (ms) => limitLine(ms, second))
  const stoppedAt = w.now() + 2 * SEC
  w.show(pointerOn('3. Upgrade'))
  await looks(w, 5 * MIN)
  w.signIn('D')
  await looksUntil(w, () => w.restarts.length === 4, 'two more')
  await looks(w, 10 * MIN)
  refusedWith(w, 'A', (ms) => limitLine(ms, second))
  w.show(pointerOn('3. Upgrade'))
  await looksUntil(w, () => w.restarts.length === 5, 'the last one')
  w.show(IDLE)
  assert.equal((await w.look(w.now() + 75 * SEC)).outcome, 'cannot_restart')
  assert.equal(w.entered(), 1)
  assert.deepEqual([...new Set(told.map((one) => `${iso(Date.parse(one.limitAt))} ${one.pressedAt}`))], [`${iso(stoppedAt)} null`])
  assert.equal(told.length, 1)
})

test('round 20: two tries did not go out and its owner was told, then a message is refused, and only then the screen can be pressed: the last try after that Enter fails too, and its owner is not asked for the same tap again', async () => {
  for (const [named, after, dated] of [['A', 'A', false], [null, 'A', false], [null, null, false], ['A', 'A', true], [null, 'A', true]] as const) {
    const line = (ms: number) => (dated ? limitLine(ms, RESETS_AT) : undatedLine(ms, 'Weekly limit reached'))
    const w = await stoppedOnThePicker(dated, refusedNow(after, dated ? RESETS_AT : null), { restart: 'fails', screen: pointerOn('3. Upgrade') })
    const told = noticesOf(w)
    w.signIn('D')
    await looksUntil(w, () => w.restarts.length === 2, 'two tries')
    await looks(w, 5 * MIN)
    refusedWith(w, named, line)
    w.daemonSays('A')
    w.fs.touch(w.wakePath, w.now() + 3 * SEC)
    w.show(PICKER)
    await looksUntil(w, () => w.entered() === 1, 'the Enter')
    await looks(w, 40 * MIN)
    await looks(w, HOUR)
    assert.deepEqual([w.entered(), w.restarts.length, told.map((one) => [one.outcome, iso(Date.parse(one.limitAt))])], [1, 3, [['cannot_press', iso(LIMIT_AT)]]], `${named ?? 'nobody'}, then ${after ?? 'nobody'} named, ${dated ? 'with a reset' : 'no reset'}`)
  }
})

test('round 20: the login change was written off at the look of that Enter, by an older Helper or one that could not restart, and the restart it gets later does not go out: three tries, half an hour apart, and then its owner is told', async () => {
  for (const stop of NO_RESET_STOPS) {
    const [first, then, who, named] = stop
    const w = await stoppedOnThePicker(first === 'dated', refusedNow(named, then), { restart: 'fails' })
    const { restart } = w.ctx
    delete (w.ctx as any).restart
    const told = noticesOf(w)
    w.signIn(who)
    await looksUntil(w, () => w.entered() === 1, 'the Enter')
    await looks(w, 20 * MIN)
    w.ctx.restart = restart
    await looks(w, 4 * HOUR)
    assert.deepEqual([w.entered(), w.restarts.length, halfAnHourApart(w.restarts)], [1, 3, true], stopName(stop))
    assert.deepEqual(told.map((one) => [one.outcome, one.notRestarted ?? false, one.pressedAt !== null]), [['still_limited', false, true], ['not_taken', true, true]], stopName(stop))
  }
})

test('round 20: that Enter closed the screen, its owner tapped Restart, the new session is refused on the login signed in, and later the connector starts once more: what was known of that refusal stays so, and nothing goes out on that login', async () => {
  for (const [who, named] of [['D', null], ['D', 'D'], ['A2', null], ['A2', 'A2']] as const) for (const [before, pids] of [[10 * MIN, null], [2 * HOUR, null], [0, [77, 78, 78]], [0, [77, 78, 79]]] as const) {
    const w = await stoppedOnThePicker(false, () => '', { restart: 'fails' })
    const { readFile } = w.fs
    const pid = (i: number) => { w.fs.readFile = readFile; if (pids) belongsTo(w, pids[i]!) }
    pid(0)
    w.signIn(who)
    await looksUntil(w, () => w.entered() === 1, 'the Enter')
    await looks(w, 30 * MIN)
    pid(1)
    connectorStarts(w)
    await looks(w, 10 * MIN)
    refusedWith(w, named, (ms) => undatedLine(ms, 'Weekly limit reached'))
    w.show(PICKER)
    if (before > 0) await looks(w, before)
    else await w.ctx.sleep(MIN)
    pid(2)
    connectorStarts(w)
    w.show(PICKER)
    await looks(w, 3 * HOUR)
    assert.deepEqual([w.entered(), w.restarts.length], [1, 0], `${who} signed in, ${named ?? 'nobody'} named, ${before / MIN} minutes of looks before, ${pids ?? 'no process known'}`)
  }
})

test('round 20: that person was answered on their other organization in a visit that nobody saw, and then in one that was seen: the limit of the first one is not over, also where its login file is put back with its old date', async () => {
  for (const unseen of [true, false]) for (const screen of [PICKER, pointerOn('3. Upgrade')]) {
    const w = await stoppedOnAGuess('Weekly limit reached', { restart: 'fails' })
    const old = w.fs.readFile(w.accountPath)!
    const answered = (ms: number) => {
      w.append(`${requestLine(ms - SEC, 'A2')}\n${turnLine(ms)}`)
      w.show(IDLE)
      w.fs.touch(w.transcriptPath, ms)
    }
    w.signIn('D')
    await looks(w, 2 * MIN)
    if (unseen) {
      const from = w.now()
      w.signInAt('A2', from + 5 * SEC)
      answered(from + 12 * SEC)
      w.signInAt('D', from + 20 * SEC)
      await w.look(from + 50 * SEC)
    }
    await looks(w, 10 * MIN)
    w.signIn('A2')
    await looks(w, 5 * MIN)
    answered(w.now() + 2 * SEC)
    await looks(w, 30 * MIN)
    refusedWith(w, 'A2', (ms) => undatedLine(ms, 'Weekly limit reached'))
    w.show(screen)
    await looks(w, 20 * MIN)
    const before = [w.entered(), w.restarts.length]
    w.fs.writeFile(w.accountPath, old)
    await looks(w, 10 * MIN)
    w.signIn('A')
    await looks(w, 3 * HOUR)
    assert.deepEqual([w.entered(), w.restarts.length], before, `${unseen ? 'one unseen visit first' : 'no such visit'}, ${screen === PICKER ? 'a safe screen' : 'an unsafe one'}`)
  }
})

test('round 20: which Claude process the agent belongs to is known only at that Enter, or only at the next refusal: that says nothing of a new session, so the refusal with no reset gets the restart', async () => {
  for (const [atEnter, later, restarts] of [[null, 77, 1], [77, null, 1], [77, 77, 1], [77, 78, 0]] as const) {
    const w = await stoppedOnThePicker(false, () => '', { restart: true })
    const { readFile } = w.fs
    if (atEnter !== null) belongsTo(w, atEnter)
    w.signIn('D')
    await looksUntil(w, () => w.entered() === 1, 'the Enter')
    await looks(w, 30 * MIN)
    w.fs.readFile = readFile
    if (later !== null) belongsTo(w, later)
    refusedWith(w, null, (ms) => undatedLine(ms, 'Weekly limit reached'))
    w.show(PICKER)
    await looks(w, HOUR)
    assert.deepEqual([w.entered(), w.restarts.length], [1, restarts], `${atEnter ?? 'nobody knows'} at the Enter, ${later ?? 'nobody knows'} later`)
  }
})

test('round 20: another reset right after that Enter is a limit of the login signed in; its next refusal has none, and by itself nobody could say whose it is: what was known stays so, and nothing goes out on that login', async () => {
  const w = await stoppedOnThePicker(true, refusedNow(null, RESETS_AT + 26 * HOUR), { restart: true })
  w.signIn('D')
  await looksUntil(w, () => w.entered() === 1, 'the Enter')
  await looks(w, 20 * MIN)
  refusedWith(w, null, (ms) => undatedLine(ms, 'Weekly limit reached'))
  w.show(PICKER)
  await looks(w, 2 * HOUR)
  assert.deepEqual([w.entered(), w.restarts.length], [1, 0])
})

test('round 20: after that Enter somebody starts the agent by hand on the second organization of that person, which is refused for days: that is not a limit of the first one, which counts again once its own is over', async () => {
  const w = await stoppedOnAGuess('API Error: Request rejected (429)', { screen: PICKER, onEnter: () => '', restart: true })
  w.signIn('A2')
  await looksUntil(w, () => w.entered() === 1, 'the Enter')
  await looks(w, 30 * MIN)
  const hand = startedByHand(w)
  hand.refused('A2', (ms) => undatedLine(ms, 'Weekly limit reached'))
  w.show(pointerOn('3. Upgrade'))
  await looks(w, 30 * MIN)
  assert.equal(w.restarts.length, 0, 'the second one is used up')
  w.signIn('D')
  await looks(w, 5 * MIN)
  hand.answered('D')
  w.show(IDLE)
  await looks(w, 30 * MIN)
  await w.look(LIMIT_AT + 6 * HOUR)
  hand.refused('D', (ms) => limitLine(ms, Math.ceil((ms + 40 * HOUR) / SEC) * SEC))
  w.show(pointerOn('3. Upgrade'))
  await looks(w, 5 * MIN)
  assert.equal(w.restarts.length, 0, 'the third one too')
  w.signIn('A')
  await looks(w, 30 * MIN)
  assert.deepEqual([w.entered(), w.restarts.length], [1, 1])
})

/** The login change as an older Helper writes it off: with no word of what it knew of that refusal (`known`). */
function writtenOffByAnOlderHelper(w: ReturnType<typeof night>) {
  const watch = JSON.parse(w.fs.readFile(w.watchPath)!)
  assert.equal(watch.agents['912'].loginProofOff?.known, true, 'written off, and known')
  delete watch.agents['912'].loginProofOff.known
  w.fs.writeFile(w.watchPath, JSON.stringify(watch))
}

test('round 20: an older Helper wrote the login change off for a refusal that is proven to be of the login signed in then: nothing goes out when a third is signed in (option A)', async () => {
  for (const [first, who, named, then] of [['dated', 'A2', 'A', RESETS_AT + 26 * HOUR], ['none', 'D', 'D', null], ['dated', 'D', 'D', RESETS_AT + 26 * HOUR]] as const) {
    const w = await stoppedOnThePicker(first === 'dated', refusedNow(named, then), { restart: true })
    w.signIn(who)
    await looksUntil(w, () => w.entered() === 1, 'the Enter')
    await looks(w, 20 * MIN)
    writtenOffByAnOlderHelper(w)
    w.signIn('E')
    await looks(w, 2 * HOUR)
    assert.deepEqual([w.entered(), w.restarts.length], [1, 0], `${first}, then ${then}, ${who} signed in, ${named} named`)
  }
})

test('round 20: an older Helper wrote the login change off for a limit of the login signed in, and told its owner: they are not told again, whatever is refused after that', async () => {
  const later = RESETS_AT + 26 * HOUR
  const w = await stoppedOnThePicker(true, refusedNow(null, later), { restart: true })
  const told = noticesOf(w)
  w.signIn('D')
  await looksUntil(w, () => w.entered() === 1, 'the Enter')
  await looks(w, 5 * MIN)
  writtenOffByAnOlderHelper(w)
  const lines = w.logs.length
  for (let i = 0; i < 4; i++) {
    await looks(w, 10 * MIN)
    refusedWith(w, null, (ms) => limitLine(ms, later))
    w.show(PICKER)
  }
  await looks(w, 10 * MIN)
  assert.deepEqual([w.entered(), w.restarts.length, told.length], [1, 0, 1], JSON.stringify(told.map((one) => [one.outcome, one.limitAt])))
  assert.equal(w.logs.slice(lines).filter((line: string) => line.includes('only the reset time counts now')).length, 0, 'not written off again')
})

test('round 20: another reset after that Enter, and the login file is cut off at the look that first sees it: nobody can say yet whose that refusal is, so it is asked again once the file can be read, and the old session gets its restart. Nothing goes out before', async () => {
  const later = RESETS_AT + 26 * HOUR
  for (const atEnter of [true, false]) for (const minutes of [1, 5]) {
    let cut = false
    const w = await stoppedOnThePicker(true, (ms) => {
      if (!atEnter) return ''
      cut = true
      return refusedNow('A', later)(ms)
    }, { restart: true })
    const { readFile } = w.fs
    w.fs.readFile = (path: string) => (cut && path === w.accountPath ? readFile(path)!.slice(0, 40) : readFile(path))
    w.signIn('D')
    await looksUntil(w, () => w.entered() === 1, 'the Enter')
    if (!atEnter) {
      await looks(w, 20 * MIN)
      cut = true
      refusedWith(w, 'A', (ms) => limitLine(ms, later))
      w.show(PICKER)
    }
    await looks(w, minutes * MIN)
    const name = `seen ${atEnter ? 'at the Enter' : 'later'}, cut off for ${minutes} minutes`
    assert.equal(w.restarts.length, 0, `${name}: nothing while it cannot be read`)
    cut = false
    await looks(w, HOUR)
    assert.deepEqual([w.entered(), w.restarts.length], [1, 1], name)
  }
})

test('round 20: the restart after that Enter has to wait, for its owner is back on the first login, and the agent gets a new Claude process meanwhile: that refusal is still the old one\'s, and the restart goes out once a free login is signed in', async () => {
  for (const [who, named] of [['D', null], ['D', 'A'], ['A2', 'A'], ['A2', null]] as const) for (const boots of [true, false]) {
    let back = () => {}
    const w = await stoppedOnThePicker(false, (ms) => {
      back()
      return refusedNow(named, null)(ms)
    }, { restart: true })
    back = () => w.signIn('A')
    const { readFile } = w.fs
    belongsTo(w, 77)
    w.signIn(who)
    await looksUntil(w, () => w.entered() === 1, 'the Enter')
    await looks(w, 20 * MIN)
    assert.equal(w.restarts.length, 0, 'not while the first one is signed in')
    w.fs.readFile = readFile
    belongsTo(w, 78)
    if (boots) connectorStarts(w)
    await looks(w, 10 * MIN)
    w.signIn(who)
    await looks(w, HOUR)
    assert.deepEqual([w.entered(), w.restarts.length], [1, 1], `${who} signed in, ${named ?? 'nobody'} named, its connector ${boots ? 'started' : 'did not start'}`)
  }
})

test('round 20: after that Enter a new Claude process is refused too, and its connector never started again: that is a limit of its own, also right after a refusal of the old one', async () => {
  for (const named of [null, 'D'] as const) {
    let back = () => {}
    const w = await stoppedOnThePicker(false, (ms) => {
      back()
      return refusedNow(null, null)(ms)
    }, { restart: true })
    back = () => w.signIn('A')
    const { readFile } = w.fs
    belongsTo(w, 77)
    w.signIn('D')
    await looksUntil(w, () => w.entered() === 1, 'the Enter')
    await looks(w, 20 * MIN)
    w.fs.readFile = readFile
    belongsTo(w, 78)
    refusedWith(w, named, (ms) => undatedLine(ms, 'Weekly limit reached'))
    w.show(PICKER)
    w.signIn('D')
    await looks(w, 2 * HOUR)
    assert.deepEqual([w.entered(), w.restarts.length], [1, 0], `${named ?? 'nobody'} named`)
  }
})

test('round 20: that Enter closed the screen, the old session is refused later while the first login is signed in again, and then the agent gets a new Claude process: the restart goes out once a free login is signed in', async () => {
  const w = await stoppedOnThePicker(false, () => '', { restart: true })
  const { readFile } = w.fs
  belongsTo(w, 77)
  w.signIn('D')
  await looksUntil(w, () => w.entered() === 1, 'the Enter')
  await looks(w, 20 * MIN)
  assert.equal('refusedClaude' in w.record(), false, 'nothing refused since')
  w.signIn('A')
  refusedWith(w, null, (ms) => undatedLine(ms, 'Weekly limit reached'))
  w.show(PICKER)
  await looks(w, 10 * MIN)
  assert.equal(w.record().refusedClaude?.claudePid, 77)
  w.fs.readFile = readFile
  belongsTo(w, 78)
  await looks(w, 10 * MIN)
  w.signIn('D')
  await looks(w, HOUR)
  assert.deepEqual([w.entered(), w.restarts.length], [1, 1])
  await worksOn(w, 'D', HOUR)
  assert.equal('refusedClaude' in w.record(), false, 'forgotten with the Enter')
})

test('round 20: the first try after that Enter did not go out, its owner starts the agent by hand, and that Claude process is refused while the Helper is away: it is a limit of its own from the first look on, and no other try goes out', async () => {
  const w = await stoppedOnThePicker(false, refusedNow(null, null), { restart: 'fails' })
  const { readFile } = w.fs
  belongsTo(w, 77)
  w.signIn('D')
  await looksUntil(w, () => w.restarts.length === 1, 'the first try')
  await looks(w, 20 * MIN)
  w.fs.readFile = readFile
  belongsTo(w, 78)
  refusedWith(w, null, (ms) => undatedLine(ms, 'Weekly limit reached'))
  w.show(PICKER)
  await w.ctx.sleep(25 * MIN)
  await looks(w, 2 * HOUR)
  assert.deepEqual([w.entered(), w.restarts.length], [1, 1])
})

test('round 20: another reset after that Enter, in a history so long that it has to be read whole, and that read fails for a while: nobody can say yet whose that refusal is, and the old session gets its restart once it can be read', async () => {
  const later = RESETS_AT + 26 * HOUR
  const w = await stoppedOnThePicker(true, () => '', { restart: true })
  let held = false
  const { readTail, readLinesFrom } = w.fs as any
  ;(w.fs as any).readTail = (path: string, bytes: number) => (held && bytes > 1024 * 1024 ? null : readTail(path, bytes))
  if (typeof readLinesFrom === 'function') (w.fs as any).readLinesFrom = (...args: any[]) => (held ? null : readLinesFrom(...args))
  w.signIn('D')
  await looksUntil(w, () => w.entered() === 1, 'the Enter')
  await looks(w, 20 * MIN)
  held = true
  w.append(`${JSON.stringify({ type: 'attachment', text: 'x'.repeat(300 * 1024) })}`)
  refusedWith(w, 'A', (ms) => limitLine(ms, later))
  w.show(PICKER)
  await looks(w, 10 * MIN)
  assert.equal(w.restarts.length, 0, 'nothing while it cannot be read')
  held = false
  await looks(w, HOUR)
  assert.deepEqual([w.entered(), w.restarts.length], [1, 1])
})

/** The record as a Helper from before 0.92.89 leaves it after an Enter that was refused at once: of the logins only the one in use then, and
 *  nothing of the one that was at its limit. The Helper that is started next has read no login yet. */
function leftBy88(w: ReturnType<typeof night>, signedIn: Name) {
  const file = JSON.parse(w.fs.readFile(w.watchPath)!)
  const { limitAccount, lastEnterAt, lastEnterHow, lastEnterResetsAt, limitAt, loginProofOff, notified } = file.agents['912']
  assert.deepEqual(limitAccount, { limitAt: loginProofOff.since, token: tokenOf(signedIn) }, 'the login in use at that refusal')
  file.agents['912'] = { limitAccount, lastEnterAt, lastEnterHow, lastEnterResetsAt, limitAt, loginProofOff: { since: loginProofOff.since, until: lastEnterResetsAt }, ...(notified ? { notified } : {}) }
  w.fs.writeFile(w.watchPath, JSON.stringify(file))
}
/** An agent stopped on A, an older Helper that pressed its one Enter on D and wrote the login change off, and then this one. `on`: who is signed
 *  in at each restart from here on ('-': nobody). */
async function stuckSince88(dated: boolean, first: Name | null, then: Name | null, o: { who?: Name; request?: string; restart?: 'fails'; before?: (w: ReturnType<typeof night>) => void } = {}) {
  const who = o.who ?? 'D'
  const w = await stoppedOnThePicker(dated, refusedNow(then, dated ? RESETS_AT : null), { restart: o.restart ?? true, request: o.request ?? requestLine(REQUEST_AT, first) })
  const { restart } = w.ctx
  delete (w.ctx as any).restart
  w.signIn(who)
  o.before?.(w)
  await looksUntil(w, () => w.entered() === 1, 'the Enter')
  await looks(w, 10 * MIN)
  leftBy88(w, who)
  const on: string[] = []
  let signedIn: string = who
  w.ctx.restart = async () => (on.push(signedIn), restart())
  const signIn = (name: Name) => {
    signedIn = name
    w.signIn(name)
    helperStartsAgain(w, name)
  }
  helperStartsAgain(w, who)
  return { w, on, signIn, signOut: () => ((signedIn = '-'), w.fs.writeFile(w.accountPath, '{"numStartups":7}')) }
}

test('round 21: an older Helper pressed the Enter and did not write down which login was at its limit: the agent is never restarted on that one, or with nobody signed in, whatever Claude names', async () => {
  for (const dated of [true, false]) for (const [first, then] of [['A', 'A'], ['A', null], [null, 'A'], [null, null]] as const) for (const daemon of [true, false]) for (const goes of ['back', 'back, and refused once more', 'out'] as const) {
    const name = `${dated ? 'dated' : 'no reset'}, names ${first ?? 'nobody'} and then ${then ?? 'nobody'}, the daemon ${daemon ? 'names it' : 'says nothing'}, ${goes}`
    const { w, on, signIn, signOut } = await stuckSince88(dated, first, then, daemon ? { before: (w) => w.daemonSays('A') } : {})
    if (goes === 'out') signOut()
    else signIn('A')
    if (goes === 'back, and refused once more') {
      await w.ctx.sleep(5 * MIN)
      refusedWith(w, then, (ms) => (dated ? limitLine(ms, RESETS_AT) : undatedLine(ms, 'Weekly limit reached')))
      await w.ctx.sleep(6 * MIN)
    }
    await looks(w, 40 * MIN)
    assert.deepEqual([w.entered(), on], [1, []], name)
    // A free one after that has the restart, where Claude named whom it refused at that stop: only that says that it is another one.
    signIn('E')
    await looks(w, 15 * MIN)
    assert.deepEqual([w.entered(), on], [1, first === 'A' ? ['E'] : []], `${name}: and then on E`)
  }
})

test('round 21: the same old record, and Claude did not name whom it refused at that stop: neither the record of the daemon nor the login in use after that Enter says that another one is signed in now, for either may be wrong', async () => {
  const [between, later] = [LIMIT_AT + 2 * MIN, RESETS_AT + 26 * HOUR]
  /** Which login that record says was in use right after the Enter. */
  const used = (w: ReturnType<typeof night>, name: Name) => {
    const file = JSON.parse(w.fs.readFile(w.watchPath)!)
    file.agents['912'].limitAccount.token = tokenOf(name)
    w.fs.writeFile(w.watchPath, JSON.stringify(file))
  }
  for (const [name, dated, daemon, prepare] of [
    // The daemon holds no stop that came with no reset: its record is of the refusal after the Enter, or it was started only when D was signed in.
    ['the daemon names D, the login in use at a later refusal', false, 'D', (w: any) => (refusedWith(w, null, (ms) => limitLine(ms, later)), w.signIn('A'))],
    ['the same, at a stop with a reset', true, 'D', (w: any) => w.signIn('A')],
    ['somebody started a session since, and the daemon names the login of that one', true, null, (w: any) => (connectorStarts(w), w.daemonSays('D'), w.signIn('A'))],
    // Its owner was back on A before the Enter, which went out on a read of D that was a minute old.
    ['A was in use right after that Enter, signed in between the stop and it', false, null, (w: any) => (w.signInAt('A', between), used(w, 'A'))],
    ['the daemon names the other organization of a person nobody named', false, 'A2', (w: any) => w.signIn('A')],
  ] as const) {
    const { w, on } = await stuckSince88(dated, null, null, daemon ? { before: (w) => w.daemonSays(daemon) } : {})
    prepare(w)
    await looks(w, 40 * MIN)
    assert.deepEqual([w.entered(), on], [1, []], name)
  }
})

test('round 21: the same old record, and that stop names the person whose other organization is signed in: not restarted, whatever the daemon says', async () => {
  for (const daemon of ['A2', null] as const) {
    const { w, on, signIn } = await stuckSince88(false, 'A', 'A', daemon ? { before: (w) => w.daemonSays(daemon) } : {})
    signIn('A')
    await looks(w, 40 * MIN)
    assert.deepEqual([w.entered(), on], [1, []], `the daemon ${daemon ?? 'says nothing'}`)
  }
})

test('round 21: the same old record, and a third login is signed in that Claude refused earlier, for longer: not restarted on that one, and on a free one it is', async () => {
  const early = LIMIT_AT - 2 * HOUR
  const request = [requestLine(early - SEC, 'E'), limitLine(early, RESETS_AT + 24 * HOUR), requestLine(early + 30 * MIN, 'A'), turnLine(early + 30 * MIN + SEC), requestLine(REQUEST_AT, 'A')].join('\n')
  const { w, on, signIn } = await stuckSince88(true, 'A', 'A', { request })
  signIn('E')
  await looks(w, 40 * MIN)
  assert.deepEqual([w.entered(), on], [1, []])
  signIn('F')
  await looks(w, 15 * MIN)
  assert.deepEqual([w.entered(), on], [1, ['F']])
})

test('round 21: the same old record: its owner reads why nothing is restarted, also when they go back to that login at the last moment, and while the login file is cut off', async () => {
  const why = (w: ReturnType<typeof night>) => w.record().lastEnterNoRestart?.why
  // The last try did not go out, and then they go back: that is what is said, not that the next try comes by itself.
  const failed = await stuckSince88(true, 'A', 'A', { restart: 'fails' })
  await looksUntil(failed.w, () => failed.on.length === 1, 'the first try')
  failed.signIn('A')
  const said = await failed.w.look(failed.w.now() + 5 * MIN)
  assert.deepEqual([said.outcome, said.noLogin, why(failed.w)], ['limited', 'stop_login_not_kept', 'stop_login_not_kept'])
  // At any moment between that look and the start: `at` counts what the Helper reads of the agent's state meanwhile.
  const seen: any[] = []
  for (let at = 1; at <= 12; at++) {
    const during = await stuckSince88(true, 'A', 'A')
    const { readFile } = during.w.fs
    let reads = 0
    during.w.fs.readFile = (path: string) => {
      if (path.endsWith('agent-state.json') && ++reads === at) during.signIn('A')
      return readFile(path)
    }
    const out = await during.w.look(during.w.now() + 75 * SEC)
    seen.push([at, during.on.join(), out.outcome, out.noLogin, why(during.w)])
  }
  const held = seen.filter(([, on]) => on === '')
  assert.ok(seen.every(([, on]) => on === '' || on === 'D'), JSON.stringify(seen))
  assert.ok(held.length > 3 && held.every(([, , outcome, noLogin]) => outcome === 'limited' && noLogin === 'stop_login_not_kept'), JSON.stringify(seen))
  // Asked at the look, once more before the restart is begun (both write down why), and right before it is made.
  assert.ok(held.filter((one) => one[4] === 'stop_login_not_kept').length > 1 && held.some((one) => one[4] === undefined), JSON.stringify(seen))
  // Nobody signed in at all.
  const out = await stuckSince88(true, 'A', 'A')
  out.signOut()
  const nobody = await out.w.look(out.w.now() + 75 * SEC)
  assert.deepEqual([out.on, nobody.outcome, nobody.noLogin, why(out.w)], [[], 'limited', 'no_login_in_account_file', 'no_login_in_account_file'])
  // The login file, caught half written.
  const cut = await stuckSince88(true, 'A', 'A')
  const whole = cut.w.fs.readFile(cut.w.accountPath)!
  cut.w.fs.writeFile(cut.w.accountPath, whole.slice(0, 40))
  const unread = await cut.w.look(cut.w.now() + 75 * SEC)
  assert.deepEqual([cut.on, unread.outcome, unread.noLogin, why(cut.w)], [[], 'limited', 'account_file_unreadable', 'account_file_unreadable'])
  cut.w.fs.writeFile(cut.w.accountPath, whole)
  await looks(cut.w, 15 * MIN)
  assert.deepEqual(cut.on, ['D'])
})

test('round 21: after that Enter one waiting message is still answered on the limited login, the next is refused with no reset, and the restarts do not go out: three tries in all, half an hour apart, however often Claude refuses it after that, and its owner is told once', async () => {
  for (const dated of [false, true]) for (const every of [15, 40, 360]) for (const named of ['A', null] as const) {
    const name = `${dated ? 'dated' : 'no reset'}, a message every ${every} minutes, ${named ?? 'nobody'} named`
    const w = await stoppedOnThePicker(dated, refusedNow('A', null, { turn: true }), { restart: 'fails' })
    const told = noticesOf(w)
    w.signIn('D')
    await looksUntil(w, () => w.entered() === 1, `${name}: the Enter`)
    for (let i = 0; i < (every === 360 ? 4 : 200 / every); i++) {
      await looks(w, every * MIN)
      refusedWith(w, named, (ms) => undatedLine(ms, 'Weekly limit reached'))
      w.show(PICKER)
    }
    await looks(w, 5 * MIN)
    assert.deepEqual([w.entered(), w.restarts.length, halfAnHourApart(w.restarts)], [1, 3, true], name)
    assert.deepEqual(told.map((one) => [one.outcome, one.notRestarted === true]), [['not_taken', true]], `${name}: told`)
  }
})

test('round 21: the same, and the Helper is off for six hours after the first of those tries: the two that are left, and no third one', async () => {
  for (const dated of [false, true]) {
    const w = await stoppedOnThePicker(dated, refusedNow('A', null, { turn: true }), { restart: 'fails' })
    w.signIn('D')
    await looksUntil(w, () => w.restarts.length === 1, 'the first try')
    await w.ctx.sleep(6 * HOUR)
    for (let i = 0; i < 4; i++) {
      refusedWith(w, 'A', (ms) => undatedLine(ms, 'Weekly limit reached'))
      w.show(PICKER)
      await looks(w, 40 * MIN)
    }
    assert.deepEqual([w.entered(), w.restarts.length], [1, 3], dated ? 'dated' : 'no reset')
  }
})

test('round 21: the same, all three tries failed, and its owner goes back to the login at its limit: the Helper still knows that it is that one, so Fix says so, and on a free login again it says that no restart worked', async () => {
  const w = await stoppedOnThePicker(true, refusedNow('A', null, { turn: true }), { restart: 'fails' })
  w.signIn('D')
  await looksUntil(w, () => w.restarts.length === 3, 'the tries')
  refusedWith(w, null, (ms) => limitLine(ms, RESETS_AT))
  w.show(PICKER)
  await looks(w, 10 * MIN)
  const said: unknown[] = []
  for (const who of ['A', 'C'] as const) {
    w.signIn(who)
    await looks(w, 10 * MIN)
    const last: any = await w.look(w.now() + 75 * SEC)
    said.push([last.outcome, last.noLogin ?? null])
  }
  assert.deepEqual([said, w.entered(), w.restarts.length], [[['limited', 'the_same_login'], ['cannot_restart', null]], 1, 3])
})

test('round 21: after that Enter somebody starts the agent by hand on the login signed in, it is refused too, and the connector starts once more before the Helper looks: a session was started since, so nothing goes out on that login', async () => {
  for (const [who, named] of [['D', null], ['A2', 'A2'], ['A2', null]] as const) for (const later of [0, 1, 2]) {
    const name = `${who} signed in, ${named ?? 'nobody'} named, ${later} more starts of the connector after the refusal`
    const w = await stoppedOnThePicker(false, () => '', { restart: true })
    const { restart } = w.ctx
    // The new session is refused again, for that login is used up.
    w.ctx.restart = async () => {
      await restart()
      refusedWith(w, named, (ms) => undatedLine(ms, 'Weekly limit reached'))
      return { how: 'marker', message: 'refused', restartedAtMs: w.now(), ok: true, back: false, refused: { resetsAtMs: null } }
    }
    w.signIn(who)
    await looksUntil(w, () => w.entered() === 1, `${name}: the Enter`)
    await looks(w, 30 * MIN)
    connectorStarts(w)
    await w.ctx.sleep(20 * SEC)
    refusedWith(w, named, (ms) => undatedLine(ms, 'Weekly limit reached'))
    w.show(pointerOn('3. Upgrade'))
    for (let i = 0; i < later; i++) {
      await w.ctx.sleep(15 * SEC)
      connectorStarts(w)
    }
    for (let i = 0; i < 3; i++) {
      await looks(w, 40 * MIN)
      connectorStarts(w)
      refusedWith(w, named, (ms) => undatedLine(ms, 'Weekly limit reached'))
      w.show(pointerOn('3. Upgrade'))
    }
    await looks(w, 40 * MIN)
    assert.deepEqual([w.entered(), w.restarts.length], [1, 0], name)
  }
})

test('round 21: the connector of the old session starts again only after the Helper has seen the refusal of that Enter: that says nothing of a new session, so the restart that had to wait is made', async () => {
  for (const [who, named] of [['D', null], ['A2', 'A']] as const) {
    const w = await stoppedOnThePicker(false, refusedNow(named, null), { restart: true })
    w.signIn(who)
    leftOut(w, w.now())
    await looksUntil(w, () => w.entered() === 1, 'the Enter')
    await looks(w, 2 * MIN)
    assert.equal(w.restarts.length, 0, 'it waits for Claude Code')
    connectorStarts(w)
    await looks(w, HOUR)
    assert.deepEqual([w.entered(), w.restarts.length], [1, 1], `${who} signed in, ${named ?? 'nobody'} named`)
  }
})

test('round 21: the same start by hand on the login signed in, and the first look at its refusal comes late, or cannot read who is signed in: nothing goes out on that login either', async () => {
  for (const [who, named] of [['D', null], ['A2', 'A2']] as const) for (const first of ['late', 'cut off'] as const) {
    const name = `${who} signed in, ${named ?? 'nobody'} named, the first look ${first}`
    const w = await stoppedOnThePicker(false, () => '', { restart: true })
    w.signIn(who)
    await looksUntil(w, () => w.entered() === 1, `${name}: the Enter`)
    await looks(w, 30 * MIN)
    connectorStarts(w)
    await w.ctx.sleep(20 * SEC)
    refusedWith(w, named, (ms) => undatedLine(ms, 'Weekly limit reached'))
    w.show(pointerOn('3. Upgrade'))
    await w.ctx.sleep(15 * SEC)
    connectorStarts(w)
    if (first === 'cut off') {
      const whole = w.fs.readFile(w.accountPath)!
      w.fs.writeFile(w.accountPath, whole.slice(0, 40))
      await looks(w, 15 * MIN)
      w.fs.writeFile(w.accountPath, whole)
    } else await w.ctx.sleep(15 * MIN)
    await looks(w, 2 * HOUR)
    assert.deepEqual([w.entered(), w.restarts.length], [1, 0], name)
  }
})

/** One more message is answered on the login the session runs on. */
async function answersOnce(w: ReturnType<typeof night>, name: Name | null) {
  w.append(`${requestLine(w.now() + SEC, name)}\n${turnLine(w.now() + 2 * SEC)}`)
  await w.ctx.sleep(20 * SEC)
}
test('round 21: the first restart after that Enter does not go out, and then one more message is answered on the limited login and the next refused: the tries go on, three in all for that Enter however often that happens, and its owner is told once', async () => {
  for (const dated of [false, true]) for (const then of ['none', 'the same', 'another'] as const) for (const [after, again] of [[6, false], [50, false], [6, true], [50, true]] as const) {
    const name = `${dated ? 'dated' : 'no reset'}, then ${then}, answered ${after} minutes later${again ? ', and again before each refusal' : ''}`
    const line = (ms: number) => (then === 'none' ? undatedLine(ms, 'Weekly limit reached') : limitLine(ms, then === 'another' ? RESETS_AT + 26 * HOUR : RESETS_AT))
    const w = await stoppedOnThePicker(dated, (ms) => `${requestLine(ms + SEC, 'A')}\n${line(ms + 2 * SEC)}`, { restart: 'fails' })
    const told = noticesOf(w)
    w.signIn('D')
    await looksUntil(w, () => w.entered() === 1, `${name}: the Enter`)
    await looks(w, after * MIN)
    for (let i = 0; i < 6; i++) {
      if (i === 0 || again) await answersOnce(w, 'A')
      refusedWith(w, 'A', line)
      w.show(PICKER)
      await looks(w, 35 * MIN)
    }
    assert.deepEqual([w.entered(), w.restarts.length, halfAnHourApart(w.restarts)], [1, 3, true], name)
    assert.deepEqual(told.map((one) => [one.outcome, one.notRestarted === true]), [['not_taken', true]], `${name}: told`)
  }
})

test('round 21: the same, and nobody can say whose that next refusal is: no more restarts, for it may be of the login signed in, but its owner is told once that Claude still refuses, and a third login frees it', async () => {
  for (const [who, named] of [['D', null], ['A2', 'A']] as const) for (const then of ['none', 'another'] as const) for (const after of [6, 50]) {
    const name = `${who} signed in, ${named ?? 'nobody'} named, then ${then}, answered ${after} minutes later`
    const line = (ms: number) => (then === 'none' ? undatedLine(ms, 'Weekly limit reached') : limitLine(ms, RESETS_AT + 26 * HOUR))
    const w = await stoppedOnThePicker(false, (ms) => `${requestLine(ms + SEC, named)}\n${line(ms + 2 * SEC)}`, { restart: 'fails' })
    const told = noticesOf(w)
    w.signIn(who)
    await looksUntil(w, () => w.entered() === 1, `${name}: the Enter`)
    await looks(w, after * MIN)
    const tries = w.restarts.length
    for (let i = 0; i < 4; i++) {
      if (i === 0) await answersOnce(w, named)
      refusedWith(w, named, line)
      w.show(PICKER)
      await looks(w, 35 * MIN)
    }
    assert.deepEqual([w.entered(), w.restarts.length], [1, tries], name)
    assert.deepEqual(told.map((one) => [one.outcome, one.notRestarted === true]), [['still_limited', false]], `${name}: told`)
    w.signIn('E')
    await looks(w, 90 * MIN)
    assert.ok(w.entered() + w.restarts.length > 1 + tries, `${name}: E frees it`)
  }
})

test('round 21: the first restart after that Enter does not go out, somebody starts the agent by hand on the login signed in, and that one is refused after an answer, at the same reset: a limit of its own, so nothing goes out', async () => {
  for (const named of ['D', null] as const) {
    const w = await stoppedOnThePicker(true, refusedNow('A', RESETS_AT), { restart: 'fails' })
    w.signIn('D')
    await looksUntil(w, () => w.entered() === 1, 'the Enter')
    await looks(w, 6 * MIN)
    const tries = w.restarts.length
    connectorStarts(w)
    await answersOnce(w, named)
    refusedWith(w, named, (ms) => limitLine(ms, RESETS_AT))
    w.show(PICKER)
    await looks(w, 3 * HOUR)
    assert.deepEqual([w.entered(), w.restarts.length], [1, tries], `${named ?? 'nobody'} named`)
  }
})

test('round 21: three restarts did not go out and its owner was told: however often one message is answered and the next refused after that, at the same reset, they are not told again. A session that somebody started since is told of once more', async () => {
  for (const press of [true, false]) for (const dated of [true, false]) for (const calm of [0, 4]) {
    const name = `${press ? 'pressed' : 'no key'}, ${dated ? 'dated' : 'no reset at first'}, ${calm} refusals before the first answer`
    const screen = press ? PICKER : pointerOn('3. Upgrade')
    const line = (ms: number) => limitLine(ms, RESETS_AT)
    const w = await stoppedOnThePicker(dated, (ms) => `${requestLine(ms + SEC, 'A')}\n${line(ms + 2 * SEC)}`, { restart: 'fails', screen })
    const told = noticesOf(w)
    w.signIn('D')
    await looksUntil(w, () => w.entered() + w.restarts.length > 0, `${name}: the first`)
    for (let i = 0; i < 9; i++) {
      await looks(w, 35 * MIN)
      if (i >= calm) await answersOnce(w, 'A')
      refusedWith(w, 'A', line)
      w.show(screen)
    }
    await looks(w, 10 * MIN)
    assert.equal(told.length, 1, `${name}: ${JSON.stringify(told.map((one) => [one.outcome, one.notRestarted === true]))}`)
  }
  for (const press of [true, false]) {
    const w = await stoppedOnThePicker(true, refusedNow('A', RESETS_AT), { restart: 'fails', screen: press ? PICKER : pointerOn('3. Upgrade') })
    const told = noticesOf(w)
    w.signIn('D')
    await looksUntil(w, () => w.restarts.length === 3, 'the tries')
    await looks(w, 20 * MIN)
    assert.equal(told.length, 1, 'told')
    refusedWith(w, 'A', (ms) => limitLine(ms, RESETS_AT))
    await looks(w, 10 * MIN)
    assert.equal(told.length, 1, 'refused once more')
    // Its owner starts it by hand, still on the limited login, and it is refused there too.
    const { refused } = startedByHand(w)
    for (let i = 0; i < 3; i++) {
      refused('A', (ms) => limitLine(ms, RESETS_AT))
      w.show(press ? PICKER : pointerOn('3. Upgrade'))
      await looks(w, 15 * MIN)
      assert.deepEqual([told.length, w.restarts.length], [2, 3], `the new session, ${press ? 'pressed' : 'no key'}, refusal ${i}`)
    }
  }
})

test('round 21: the restarts after that Enter did not go out, the agent works on the limited login again, and a later refusal of it is a limit of its own: after the reset, or a day later, nothing goes out for that Enter any more', async () => {
  const soon = Math.ceil((LIMIT_AT + 100 * MIN) / SEC) * SEC
  for (const [name, works, reset] of [['after the reset', RESETS_AT - LIMIT_AT + 2 * HOUR, RESETS_AT], ['after a reset an hour later', 2 * HOUR, soon], ['a day and more later', 30 * HOUR, RESETS_AT]] as const) {
    const w = await stoppedOnThePicker(reset !== soon, refusedNow('A', reset), { restart: 'fails' })
    w.signIn('D')
    await looksUntil(w, () => w.entered() === 1, `${name}: the Enter`)
    await looks(w, 6 * MIN)
    assert.equal(w.restarts.length, 1)
    await worksOn(w, 'A', works)
    refusedWith(w, 'A', (ms) => limitLine(ms, w.now() > reset ? reset + 5 * 24 * HOUR : reset))
    w.show(pointerOn('3. Upgrade'))
    await looks(w, 3 * HOUR)
    assert.deepEqual([w.entered(), w.restarts.length], [1, 1], name)
  }
})

test('round 21: two logins are refused in turn, each with three restarts that did not go out, and its owner is told once for each: not again when the first one answers once and is refused again at the same reset, also where the agent worked on the second one before that was refused', async () => {
  for (const works of [0, 15]) {
    const w = night({ platform: 'linux', logins: [], file: accountFile('A', LIMIT_AT - 3 * HOUR), screen: pointerOn('3. Upgrade'), restart: 'fails' })
    const told = noticesOf(w)
    const turn = async (who: Name, first: boolean) => {
      if (!first) {
        w.signIn(who)
        await looks(w, 4 * MIN)
        if (works > 0) await answersFor(w, who, works * MIN)
        refusedNext(w, who)
      }
      await looks(w, 5 * MIN)
      w.signIn('C')
      await looks(w, 89 * MIN)
      refusedNext(w, who)
      await looks(w, 10 * MIN)
    }
    await turn('A', true)
    await turn('B', false)
    assert.deepEqual([w.restarts.length, told.length], [6, 2], `${works}: three each, told once each`)
    await answersOnce(w, 'A')
    refusedNext(w, 'A')
    await looks(w, HOUR)
    assert.deepEqual([w.restarts.length, told.length], [6, 2], `${works}: and nothing more for the first one`)
  }
})

test('round 21: a limit after that Enter has a try of its own that did not go out, and then nobody can say whose the next refusal is: its owner hears nothing of the Enter that was for the limit before', async () => {
  const [first, second] = [Math.ceil((LIMIT_AT + 80 * MIN) / SEC) * SEC, Math.ceil((LIMIT_AT + 30 * HOUR) / SEC) * SEC]
  const w = await stoppedOnThePicker(false, refusedNow('A', first), { restart: 'fails' })
  w.signIn('D')
  await looksUntil(w, () => w.restarts.length === 2, 'two tries')
  w.signIn('A')
  await w.look(first + 5 * MIN)
  await worksOn(w, 'A', 20 * MIN)
  const told = noticesOf(w)
  refusedWith(w, 'A', (ms) => limitLine(ms, second))
  w.show(pointerOn('3. Upgrade'))
  await looks(w, 5 * MIN)
  w.signIn('D')
  await looksUntil(w, () => w.restarts.length === 3, 'one for the new limit')
  await looks(w, 5 * MIN)
  await answersOnce(w, null)
  refusedWith(w, null, (ms) => undatedLine(ms, 'Weekly limit reached'))
  await looks(w, HOUR)
  assert.deepEqual([w.entered(), told.map((one) => one.pressedAt)], [1, told.map(() => null)])
})

test('round 21: the Enter did not close the screen and its owner was asked for the tap, then three restarts do not go out: however often one message is answered and the next refused after that, they are not asked again', async () => {
  const w: ReturnType<typeof night> = await stoppedOnThePicker(true, () => (w.show(PICKER), ''), { restart: 'fails' })
  const told = noticesOf(w)
  const { restart } = w.ctx
  delete (w.ctx as any).restart
  w.signIn('D')
  await looksUntil(w, () => w.entered() === 1, 'the Enter')
  await looks(w, 5 * MIN)
  assert.deepEqual(told.map((one) => one.outcome), ['not_taken'])
  w.ctx.restart = restart
  for (let i = 0; i < 9; i++) {
    if (i > 5) await answersOnce(w, 'A')
    refusedWith(w, 'A', (ms) => limitLine(ms, RESETS_AT))
    w.show(PICKER)
    await looks(w, 35 * MIN)
  }
  assert.equal(w.restarts.length, 3)
  assert.deepEqual(told.map((one) => [one.outcome, one.notRestarted === true]), [['not_taken', false]])
})

test('round 21: somebody starts the agent by hand after that Enter, it is refused, and the login file is cut off at the look that first sees it: that a session was started stays known, also where the connector starts once more after that look', async () => {
  for (const [who, named] of [['D', null], ['A2', 'A2'], ['A2', null]] as const) for (const again of [false, true]) for (const from of ['this Helper', 'one that kept no more than the refusal'] as const) {
    const name = `${who} signed in, ${named ?? 'nobody'} named, ${again ? 'one more start' : 'no more starts'}, seen first by ${from}`
    const w = await stoppedOnThePicker(false, () => '', { restart: true })
    w.signIn(who)
    await looksUntil(w, () => w.entered() === 1, `${name}: the Enter`)
    await looks(w, 30 * MIN)
    connectorStarts(w)
    await w.ctx.sleep(20 * SEC)
    refusedWith(w, named, (ms) => undatedLine(ms, 'Weekly limit reached'))
    w.show(pointerOn('3. Upgrade'))
    const whole = w.fs.readFile(w.accountPath)!
    w.fs.writeFile(w.accountPath, whole.slice(0, 40))
    await looks(w, 3 * MIN)
    w.fs.writeFile(w.accountPath, whole)
    if (from !== 'this Helper') {
      const file = JSON.parse(w.fs.readFile(w.watchPath)!)
      const { limitAt, claudePid } = file.agents['912'].refusedClaude
      file.agents['912'].refusedClaude = { limitAt, claudePid }
      w.fs.writeFile(w.watchPath, JSON.stringify(file))
    }
    if (again) connectorStarts(w)
    for (let i = 0; i < 2; i++) {
      await looks(w, 40 * MIN)
      connectorStarts(w)
      refusedWith(w, named, (ms) => undatedLine(ms, 'Weekly limit reached'))
      w.show(pointerOn('3. Upgrade'))
    }
    await looks(w, 40 * MIN)
    assert.deepEqual([w.entered(), w.restarts.length], [1, 0], name)
  }
})

test('round 21: a session was started by hand after one Enter, and hours later it stops at a limit of its own: what was known of that start says nothing of the next Enter, and the restart after that one is made', async () => {
  let enters = 0
  const w = await stoppedOnThePicker(false, (ms) => (++enters === 1 ? '' : refusedNow(null, null)(ms)), { restart: true })
  w.signIn('D')
  await looksUntil(w, () => w.entered() === 1, 'the Enter')
  await looks(w, 30 * MIN)
  connectorStarts(w)
  await worksOn(w, 'D', 8 * HOUR)
  refusedWith(w, null, (ms) => undatedLine(ms, 'Weekly limit reached'))
  w.show(PICKER)
  await looks(w, 5 * MIN)
  assert.equal(w.record().refusedClaude?.started, true, 'that start is known')
  w.signIn('E')
  await looksUntil(w, () => w.entered() === 2, 'the second Enter')
  await looks(w, 40 * MIN)
  assert.deepEqual([w.entered(), w.restarts.length], [2, 1])
})

test('round 21: Claude gives no reset and refuses on and on, with nothing answered in between: three tries in all, also where the guess of five hours runs out, and its owner is told once', async () => {
  for (const press of [true, false]) for (const every of [40, 170]) {
    const name = `${press ? 'pressed' : 'no key'}, refused every ${every} min`
    const words = 'API Error: Request rejected (429)'
    const screen = press ? PICKER : pointerOn('3. Upgrade')
    const w = await stoppedOnAGuess(words, { screen, restart: 'fails', onEnter: refusedNow('A', null, { words }) })
    const told = noticesOf(w)
    w.signIn('D')
    await looksUntil(w, () => w.entered() + w.restarts.length > 0, `${name}: the first`)
    const enters: number[] = []
    for (const end = w.now() + 16 * HOUR; w.now() < end; ) {
      await looks(w, every * MIN)
      enters.push(w.entered())
      refusedWith(w, 'A', (ms) => undatedLine(ms, words))
      w.show(screen)
    }
    assert.deepEqual([w.restarts.length, told.length], [3, 1], name)
    // An Enter may go out when a guess has run out, for the usage may be back: no more than that.
    assert.ok(w.entered() <= (press ? 4 : 0), `${name}: ${w.entered()} Enters`)
  }
})

test('round 21: the same, and one message is answered in between: then the next refusal is a limit of its own, with three tries', async () => {
  const words = 'API Error: Request rejected (429)'
  const w = await stoppedOnAGuess(words, { screen: pointerOn('3. Upgrade'), restart: 'fails' })
  w.signIn('D')
  await looksUntil(w, () => w.restarts.length === 3, 'the tries')
  w.signIn('A')
  await looks(w, 30 * MIN)
  await answersOnce(w, null)
  refusedWith(w, null, (ms) => undatedLine(ms, words))
  await looks(w, 5 * MIN)
  assert.equal(Date.parse(w.record().limitRestart.refusedUntil) < w.now() + 4 * HOUR, true, 'the guess of those tries was not moved on')
})

test('round 21: the first restart after that Enter does not go out, one message is answered, and nobody can say whose the later refusals are: its owner is told once that Claude still refuses, whatever reset it gives each time', async () => {
  for (const [who, named] of [['D', null], ['A2', 'A']] as const) for (const kind of ['an hour later each time', 'none and one in turn'] as const) {
    let n = 0
    const line = (ms: number) => (++n % 2 && kind !== 'an hour later each time' ? undatedLine(ms, 'Weekly limit reached') : limitLine(ms, RESETS_AT + (26 + n) * HOUR))
    const w = await stoppedOnThePicker(false, (ms) => `${requestLine(ms + SEC, named)}\n${line(ms + 2 * SEC)}`, { restart: 'fails' })
    const told = noticesOf(w)
    w.signIn(who)
    await looksUntil(w, () => w.entered() === 1, 'the Enter')
    await looks(w, 6 * MIN)
    for (let i = 0; i < 8; i++) {
      await answersOnce(w, named)
      refusedWith(w, named, line)
      w.show(PICKER)
      await looks(w, 20 * MIN)
    }
    // It speaks of the stop that Enter was pressed for.
    assert.deepEqual([w.entered(), told.map((one) => [one.outcome, one.limitAt])], [1, [['still_limited', iso(LIMIT_AT)]]], `${who} signed in, ${named ?? 'nobody'} named, ${kind}`)
  }
})

test('round 21: the first restart after that Enter does not go out, one message is answered, and the next one is refused six or twelve hours later, before the reset: its owner is told once', async () => {
  for (const dated of [true, false]) for (const named of ['A', null] as const) for (const idle of [6, 12]) {
    const line = (ms: number) => (dated ? limitLine(ms, RESETS_AT) : undatedLine(ms, 'Weekly limit reached'))
    const w = await stoppedOnThePicker(dated, (ms) => `${requestLine(ms + SEC, named)}\n${line(ms + 2 * SEC)}`, { restart: 'fails' })
    const told = noticesOf(w)
    w.signIn('D')
    await looksUntil(w, () => w.entered() === 1, 'the Enter')
    await looks(w, 6 * MIN)
    await answersOnce(w, named)
    w.show(IDLE)
    await looks(w, idle * HOUR)
    refusedWith(w, named, line)
    w.show(PICKER)
    await looks(w, 3 * HOUR)
    assert.deepEqual([w.entered(), told.length], [1, 1], `${dated ? 'dated' : 'no reset'}, ${named ?? 'nobody'} named, ${idle} hours`)
  }
})

/** The agent goes on answering on this login for so long, in the session it is in. */
async function answersFor(w: ReturnType<typeof night>, name: Name | null, forMs: number) {
  w.append(`${requestLine(w.now() + SEC, name)}\n${turnLine(w.now() + 2 * SEC)}`)
  w.show(IDLE)
  for (const end = w.now() + forMs; w.now() < end; ) {
    await looks(w, Math.min(4 * MIN, end - w.now()))
    w.append(turnLine(w.now()))
    writtenJustNow(w)
  }
}
test('round 21: three restarts did not go out and its owner was told, and a message that waited is refused right after. The agent then goes on answering in that very session for a quarter of an hour or more, and stops again at the same reset: that is news, so its owner is told once more, and not again after that', async () => {
  for (const press of [true, false]) for (const minutes of [15, 60, 30 * 60]) {
    const name = `${press ? 'pressed' : 'no key'}, ${minutes} min`
    const screen = press ? PICKER : pointerOn('3. Upgrade')
    const line = (ms: number) => limitLine(ms, RESETS_AT)
    const w = await stoppedOnThePicker(true, (ms) => `${requestLine(ms + SEC, 'A')}\n${line(ms + 2 * SEC)}`, { restart: 'fails', screen })
    const told = noticesOf(w)
    w.signIn('D')
    await looksUntil(w, () => w.restarts.length === 3, `${name}: the tries`)
    await looks(w, 5 * MIN)
    refusedWith(w, 'A', line)
    w.show(screen)
    await looks(w, 5 * MIN)
    const before = told.length
    await answersFor(w, 'A', minutes * MIN)
    refusedWith(w, 'A', line)
    w.show(screen)
    for (let i = 0; i < 4; i++) {
      await looks(w, 40 * MIN)
      await answersOnce(w, 'A')
      refusedWith(w, 'A', line)
      w.show(screen)
    }
    await looks(w, 10 * MIN)
    assert.deepEqual([before, told.length, w.restarts.length], [1, 2, 3], name)
  }
})

test('round 21: three restarts did not go out and its owner was told. After that each message has one short answer and the next one is refused, a few minutes or hours apart, or with a long picture in between: the agent never worked again, so they are not told again. Where no key can be pressed they were asked for the tap before the tries were over, and read once after the first answer that no restart worked', async () => {
  for (const press of [true, false]) for (const [every, works, long] of [[61, 0, false], [120, 0, false], [61, 6, false], [30, 0, true]] as const) {
    const name = `${press ? 'pressed' : 'no key'}, a message every ${every} min, ${works} min of answers${long ? ', long ones' : ''}`
    const screen = press ? PICKER : pointerOn('3. Upgrade')
    const line = (ms: number) => limitLine(ms, RESETS_AT)
    const w = await stoppedOnThePicker(true, (ms) => `${requestLine(ms + SEC, 'A')}\n${line(ms + 2 * SEC)}`, { restart: 'fails', screen })
    const told = noticesOf(w)
    w.signIn('D')
    await looksUntil(w, () => w.restarts.length === 3, `${name}: the tries`)
    await looks(w, 5 * MIN)
    for (let i = 0; i < 6; i++) {
      if (long) w.append(JSON.stringify({ type: 'user', timestamp: iso(w.now()), sessionId: SID, message: { role: 'user', content: 'x'.repeat(300 * 1024) } }))
      if (works > 0) await answersFor(w, 'A', works * MIN)
      else await answersOnce(w, 'A')
      refusedWith(w, 'A', line)
      w.show(screen)
      await looks(w, (every - works) * MIN)
    }
    assert.deepEqual([told.length, w.restarts.length], [press ? 1 : 2, 3], name)
  }
})

test('round 21: the same, and the transcript cannot be read as a whole at the look that sees the next refusal: nobody can say whether the agent worked again, so its owner is told once more', async () => {
  const w = await stoppedOnThePicker(true, refusedNow('A', RESETS_AT), { restart: 'fails' })
  const told = noticesOf(w)
  w.signIn('D')
  await looksUntil(w, () => w.restarts.length === 3, 'the tries')
  await looks(w, 5 * MIN)
  for (const [readable, times] of [[true, 1], [false, 2], [true, 2]] as const) {
    await answersOnce(w, 'A')
    refusedWith(w, 'A', (ms) => limitLine(ms, RESETS_AT))
    w.show(PICKER)
    if (!readable) (w.fs as any).readLinesFrom = () => null
    await looks(w, 20 * MIN)
    delete (w.fs as any).readLinesFrom
    assert.equal(told.length, times, readable ? 'read' : 'not read')
  }
})

test('round 21: three restarts did not go out and its owner was told, and Claude Code writes no line for a request. Somebody starts a session after that, which is refused at the same reset: its owner is told once more', async () => {
  const w = await stoppedOnThePicker(true, (ms) => limitLine(ms, RESETS_AT), { restart: 'fails', request: null })
  const told = noticesOf(w)
  w.signIn('D')
  await looksUntil(w, () => w.restarts.length === 3, 'the tries')
  await looks(w, 5 * MIN)
  assert.equal(told.length, 1, 'told')
  const path = w.transcriptPath.replace(SID, SID2)
  w.fs.writeFile([...w.fs.files.keys()].find((file) => file.endsWith('session-id'))!, `${SID2}\n`)
  for (let i = 0; i < 3; i++) {
    w.fs.writeFile(path, `${w.fs.readFile(path) ?? ''}${limitLine(w.now() + 2 * SEC, RESETS_AT).replace(SID, SID2)}\n`)
    w.fs.touch(path, w.now())
    await looks(w, 20 * MIN)
    assert.deepEqual([told.length, w.restarts.length], [2, 3], `refusal ${i}`)
  }
})

test('round 21: a guess is moved on only by a refusal that may be of the same limit: which later refusals have three tries of their own, and which have none', async () => {
  const [short, week] = ['API Error: Request rejected (429)', 'Weekly limit reached']
  const guess = (words: string) => (ms: number) => undatedLine(ms, words)
  const until = (resetsAtMs: number) => (ms: number) => limitLine(ms, resetsAtMs)
  const at = (hours: number) => Math.ceil((LIMIT_AT + hours * HOUR) / SEC) * SEC
  type Step = [atHours: number, who: Name, line: (ms: number) => string]
  for (const [name, first, steps, own] of [
    ['refused once more before the guess ran out, and once more before that one did', short, [[4, 'A', guess(short)], [8, 'A', guess(short)]], 0],
    ['nothing refused until the guess ran out', short, [[6, 'A', guess(short)]], 3],
    ['another login refused in between, and the first one again after its guess ran out', short, [[3, 'B', guess(short)], [6, 'A', guess(short)]], 6],
    ['two logins refused in turn, each once more before its guess ran out, and the first one once more before that one did', short, [[3, 'B', guess(short)], [4, 'A', guess(short)], [7, 'B', guess(short)], [8, 'A', guess(short)], [11, 'B', guess(short)]], 3],
    ['a guess of a week, a short one, and a refusal after that one ran out', week, [[2, 'A', guess(short)], [9, 'A', guess(short)]], 0],
    ['a short guess, one of a week, a short one again, and a refusal after both short ones ran out', short, [[2, 'A', guess(week)], [4, 'A', guess(short)], [10, 'A', guess(short)]], 0],
    ['Claude gave a reset at last, for longer than the guess', short, [[4, 'A', guess(short)], [6, 'A', until(at(30))], [12, 'A', until(at(30))], [20, 'A', guess(short)]], 0],
    ['the same, then a guess for longer, and a refusal after the reset that Claude gave', short, [[4, 'A', guess(short)], [6, 'A', until(at(30))], [12, 'A', guess(week)], [32, 'A', guess(short)]], 3],
    ['a limit with a reset, a guess for longer, and a refusal after that reset', at(3), [[2, 'A', guess(week)], [4, 'A', guess(short)]], 3],
  ] as [string, string | number, Step[], number][]) {
    const o = { screen: pointerOn('3. Upgrade'), restart: 'fails' } as const
    const w = await stoppedOnAGuess(typeof first === 'string' ? first : short, o)
    if (typeof first === 'number') {
      w.fs.writeFile(w.transcriptPath, w.fs.readFile(w.transcriptPath)!.replace(undatedLine(LIMIT_AT, short), limitLine(LIMIT_AT, first)))
      w.fs.rm(w.watchPath)
      await looks(w, 4 * MIN)
    }
    w.signIn('D')
    await looksUntil(w, () => w.restarts.length === 3, `${name}: the tries`)
    assert.equal(w.record().limitRestart.resetsAt ?? null, typeof first === 'number' ? iso(first) : null, name)
    for (const [hours, who, line] of steps) {
      await w.look(at(hours) - 10 * MIN)
      w.signIn(who)
      await looks(w, 5 * MIN)
      refusedWith(w, who, line)
      await looks(w, 5 * MIN)
      w.signIn('D')
      await looks(w, 100 * MIN)
    }
    assert.equal(w.restarts.length - 3, own, name)
  }
})

test('round 21: three tries were made with no Enter, the agent was answered, and the next limit has its Enter: those tries were not made for that one, so it has three of its own, also where Claude names nobody', async () => {
  const w = await stoppedOnThePicker(false, refusedNow(null, null), { restart: 'fails', screen: pointerOn('3. Upgrade') })
  w.signIn('D')
  await looksUntil(w, () => w.restarts.length === 3, 'the tries')
  w.signIn('A')
  await looks(w, 10 * MIN)
  await answersOnce(w, null)
  refusedWith(w, null, (ms) => undatedLine(ms, 'Weekly limit reached'))
  w.show(PICKER)
  await looks(w, 10 * MIN)
  w.signIn('D')
  await looksUntil(w, () => w.entered() === 1, 'the Enter')
  await looks(w, 3 * HOUR)
  assert.deepEqual([w.entered(), w.restarts.length], [1, 6])
})

test('round 21: three restarts did not go out and its owner was told. Refused once more two hours later with nothing answered, and ten minutes after that one message is answered and the next refused: the agent did not work again, so they are not told again', async () => {
  for (const press of [true, false]) {
    const screen = press ? PICKER : pointerOn('3. Upgrade')
    const line = (ms: number) => limitLine(ms, RESETS_AT)
    const w = await stoppedOnThePicker(true, refusedNow('A', RESETS_AT), { restart: 'fails', screen })
    const told = noticesOf(w)
    w.signIn('D')
    await looksUntil(w, () => w.restarts.length === 3, 'the tries')
    await looks(w, 2 * HOUR)
    refusedWith(w, 'A', line)
    w.show(screen)
    await looks(w, 10 * MIN)
    await answersOnce(w, 'A')
    refusedWith(w, 'A', line)
    w.show(screen)
    await looks(w, 30 * MIN)
    assert.equal(told.length, 1, `${press ? 'pressed' : 'no key'}: ${JSON.stringify(told.map((one) => one.limitAt))}`)
  }
})

test('round 21: the same, and the Helper is off while two messages are answered and refused, half an hour apart: one short answer each is no work. A quarter of an hour of answers is, also where a short one and a refusal came after it, and what Claude Code or a helper of the agent wrote meanwhile is none', async () => {
  const other = (over: object) => (ms: number) => JSON.stringify({ ...JSON.parse(turnLine(ms)), ...over })
  for (const [name, minutes, line, times] of [
    ['one answer each', 0, null, 1],
    ['a quarter of an hour of answers, then one more', 15, turnLine, 2],
    ['an error of Claude Code a quarter of an hour later', 15, other({ isApiErrorMessage: true, error: 'server_error' }), 1],
    ['an answer of a helper of the agent then', 15, other({ isSidechain: true }), 1],
    ['a line that Claude Code wrote itself then', 15, other({ message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] } }), 1],
  ] as [string, number, ((ms: number) => string) | null, number][]) {
    const w = await stoppedOnThePicker(true, refusedNow('A', RESETS_AT), { restart: 'fails' })
    const told = noticesOf(w)
    w.signIn('D')
    await looksUntil(w, () => w.restarts.length === 3, `${name}: the tries`)
    await looks(w, 5 * MIN)
    for (const after of [minutes, 0]) {
      await answersOnce(w, 'A')
      if (after > 0) {
        await w.ctx.sleep(after * MIN)
        w.append(line!(w.now()))
      }
      refusedWith(w, 'A', (ms) => limitLine(ms, RESETS_AT))
      if (after > 0 || minutes === 0) await w.ctx.sleep(30 * MIN)
    }
    writtenJustNow(w)
    w.show(PICKER)
    await looks(w, 20 * MIN)
    assert.deepEqual([told.length, w.restarts.length], [times, 3], name)
  }
})

test('round 21: an earlier Helper told its owner that no restart went out and kept no mark of it: this one looks at that very refusal first, so the next one after a short answer is not told again', async () => {
  const w = await stoppedOnThePicker(true, refusedNow('A', RESETS_AT), { restart: 'fails' })
  const told = noticesOf(w)
  w.signIn('D')
  await looksUntil(w, () => w.restarts.length === 3, 'the tries')
  const file = JSON.parse(w.fs.readFile(w.watchPath)!)
  delete file.agents['912'].limitRestart.told
  w.fs.writeFile(w.watchPath, JSON.stringify(file))
  await looks(w, 5 * MIN)
  for (let i = 0; i < 2; i++) {
    await answersOnce(w, 'A')
    refusedWith(w, 'A', (ms) => limitLine(ms, RESETS_AT))
    w.show(PICKER)
    await looks(w, 30 * MIN)
  }
  assert.equal(told.length, 1)
})

test('round 21: two logins of one session are refused in turn with no reset, each before its guess of five hours runs out, and no restart goes out: three tries for each, however long that goes on', async () => {
  const words = 'API Error: Request rejected (429)'
  const w = await stoppedOnAGuess(words, { restart: 'fails' })
  for (let i = 0; i < 12; i++) {
    w.signIn('D')
    await looks(w, 110 * MIN)
    const who = i % 2 === 0 ? 'B' : 'A'
    w.signIn(who)
    await looks(w, 5 * MIN)
    refusedWith(w, who, (ms) => undatedLine(ms, words))
    await looks(w, 5 * MIN)
  }
  assert.equal(w.restarts.length, 6)
})

test('round 21: the first restart did not go out, and somebody starts the agent by hand on the login signed in and writes nothing: that session is not restarted, and its owner is not asked again. One that only starts its connector again, or of which nobody knows the Claude process, is the old one still', async () => {
  for (const press of [true, false]) for (const dated of [true, false]) for (const [name, before, after, boots, back, tries] of [
    ['a new Claude process', 77, 78, true, false, 1],
    ['only its connector starts again', 77, 77, true, false, 3],
    ['a new Claude process whose connector is not there yet', 77, 78, false, false, 3],
    ['nobody knows which one it was', null, 78, true, false, 3],
    ['nobody knows which one it is', 77, null, true, false, 3],
    ['a third login is signed in by then', 77, 78, true, true, 3],
  ] as Array<[string, number | null, number | null, boolean, boolean, number]>) {
    const screen = press ? PICKER : pointerOn('3. Upgrade')
    const w = await stoppedOnThePicker(dated, refusedNow('A', dated ? RESETS_AT : null), { restart: 'fails', screen })
    writtenJustNow(w)
    const { readFile } = w.fs
    const told = noticesOf(w)
    if (before !== null) belongsTo(w, before)
    w.signIn('D')
    await looksUntil(w, () => w.restarts.length === 1, `${name}: the first try`)
    await looks(w, 5 * MIN)
    const asked = told.length
    w.fs.readFile = readFile
    if (after !== null) belongsTo(w, after)
    if (boots) connectorStarts(w)
    w.show(IDLE)
    if (back) w.signIn('C')
    const last = await looks(w, 3 * HOUR)
    assert.equal(w.restarts.length, tries, `${press ? 'pressed' : 'no key'}, ${dated ? 'dated' : 'no reset'}, ${name}`)
    if (tries === 1) assert.deepEqual([told.length, last.outcome, last.reason], [asked, 'none', 'restarted_since'], name)
  }
})

test('round 21: the same, and the session that was started by hand is refused later on a login at its limit: from then on that refusal counts, and a free login frees the agent', async () => {
  const w = await stoppedOnThePicker(true, refusedNow('A', RESETS_AT), { restart: 'fails', screen: pointerOn('3. Upgrade') })
  const { readFile } = w.fs
  belongsTo(w, 77)
  w.signIn('D')
  await looksUntil(w, () => w.restarts.length === 1, 'the first try')
  await looks(w, 5 * MIN)
  w.fs.readFile = readFile
  belongsTo(w, 78)
  connectorStarts(w)
  w.show(IDLE)
  await looks(w, HOUR)
  // The login file is caught half written: nobody can say then, so nothing goes out either.
  const whole = w.fs.readFile(w.accountPath)!
  w.fs.writeFile(w.accountPath, whole.slice(0, 40))
  const cut = await looks(w, 40 * MIN)
  assert.deepEqual([cut.outcome === 'error', w.restarts.length], [false, 1], 'half written')
  w.fs.writeFile(w.accountPath, whole)
  refusedNext(w, 'D')
  const refused = await looks(w, 10 * MIN)
  assert.deepEqual([refused.outcome === 'none', w.restarts.length], [false, 1], 'D is at its limit')
  w.signIn('C')
  await looks(w, 20 * MIN)
  assert.equal(w.restarts.length, 2, 'C is free')
})

/** The watch record's own name of a login that the daemon wrote down. */
const daemonsNameOf = (name: Name) => `stop:${createHash('sha256').update(`limit-watch:${loginTokenOf(accountFile(name, 1))}`).digest('hex').slice(0, 32)}`
/** A is refused, `second` signs in `afterMs` later, and the daemon writes `daemon` down for that stop. `dated`: the stop has a reset. */
async function signedInRightAfter(o: { second?: Name; afterMs?: number; datedMs?: number; daemon?: Name; dated?: boolean; leftOver?: Name | null } & Parameters<typeof night>[0]) {
  const { second = 'A2', afterMs = SEC, datedMs = afterMs, daemon = 'A2', dated = false, leftOver = null, ...rest } = o
  const soon = afterMs <= MIN
  const w = night({ platform: 'linux', logins: soon ? [[LIMIT_AT + afterMs, second]] : [], file: soon ? accountFile(second, LIMIT_AT + datedMs) : accountFile('A', LIMIT_AT - 3 * HOUR), restart: true, onEnter: refusedNow('A', RESETS_AT), ...rest })
  const told = noticesOf(w)
  await w.look(FIRST_READ_AT + SEC)
  w.daemonSays(daemon)
  if (!dated) w.fs.writeFile(w.transcriptPath, w.fs.readFile(w.transcriptPath)!.replace(limitLine(LIMIT_AT), undatedLine(LIMIT_AT, 'Weekly limit reached')))
  const file = JSON.parse(w.fs.readFile(w.watchPath)!)
  // What an earlier Enter and an earlier limit left there says nothing of this one.
  file.agents['912'] = leftOver !== null ? { lastEnterUnsure: daemonsNameOf(leftOver), signedInCloseTo: { at: iso(LIMIT_AT - 24 * HOUR), login: daemonsNameOf(daemon) } } : {}
  w.fs.writeFile(w.watchPath, JSON.stringify(file))
  writtenJustNow(w)
  if (datedMs > MIN) await w.look(LIMIT_AT + datedMs + MIN)
  await looks(w, 10 * MIN)
  return { w, told }
}
const stillLimitedOf = (told: any[]) => told.filter((one) => one.outcome === 'still_limited').length

test('round 21: the other organization of the refused person signs in seconds after the limit, and the daemon writes that one down for it. Back on the first one the Enter is refused, and the request names that person: no restart on the used up login, its owner is told once, and the next free login frees the agent', async () => {
  for (const dated of [false, true]) for (const afterMs of [1 * SEC, 30 * SEC]) for (const answer of [RESETS_AT, null]) for (const later of [false, true]) for (const next of ['D', 'A2'] as const) {
    const name = `${dated ? 'dated' : 'no reset'}, ${afterMs / SEC} s, the Enter refused ${answer === null ? 'with no reset' : 'with one'}${later ? ' at a later look' : ''}, then ${next}`
    const { w, told } = await signedInRightAfter({ afterMs, dated, onEnter: later ? () => '' : refusedNow('A', answer) })
    w.signIn('A')
    await looksUntil(w, () => w.entered() === 1, `${name}: the Enter`)
    if (later) {
      w.append(refusedNow('A', answer)(w.now()))
      writtenJustNow(w)
    }
    await looks(w, HOUR)
    assert.deepEqual([w.entered(), w.restarts.length, stillLimitedOf(told)], [1, 0, 1], name)
    w.signIn(next)
    await looks(w, 20 * MIN)
    assert.deepEqual([w.entered(), w.restarts.length, stillLimitedOf(told)], [1, 1, 1], `${name}: signed in`)
  }
})

test('round 21: the daemon wrote down the login that was refused, or somebody else is signed in at the Enter, or the request does not name that person: the restart goes out as before', async () => {
  for (const [name, o, now, named = 'A'] of [
    ['the second one stays signed in, and the daemon wrote down the first one', { daemon: 'A' }, null],
    ['the same, twenty seconds after the limit', { daemon: 'A', afterMs: 20 * SEC }, null],
    ['a third login by the time of the Enter', {}, 'D'],
    ['a third login, and the request names nobody', {}, 'D', null],
    ['back on the first one, and the request names nobody', {}, 'A', null],
    ['its profile was written down five minutes later', { datedMs: 5 * MIN }, 'A'],
    ['it signs in ten minutes later', { afterMs: 10 * MIN, daemon: 'A' }, 'A2'],
    ['the same, and an earlier Enter and an earlier limit were in doubt', { afterMs: 10 * MIN, daemon: 'A', leftOver: 'A2' }, 'A2'],
    ['five minutes, and an earlier limit was in doubt', { datedMs: 5 * MIN, leftOver: 'A' }, 'A'],
  ] as Array<[string, Parameters<typeof signedInRightAfter>[0], Name | null, (Name | null)?]>) for (const restart of [true, 'fails'] as const) {
    const { w } = await signedInRightAfter({ ...o, restart, onEnter: refusedNow(named, RESETS_AT) })
    if (now !== null) w.signIn(now)
    if (w.entered() === 0) await looksUntil(w, () => w.entered() === 1, name)
    else writtenJustNow(w)
    await looks(w, 2 * HOUR)
    assert.deepEqual([w.entered(), w.restarts.length], [1, restart === true ? 1 : 3], name)
  }
})

test('round 21: that doubt ends with its limit, at the reset and where the Enter frees the agent', async () => {
  for (const how of ['the reset', 'freed'] as const) {
    const { w } = await signedInRightAfter(how === 'freed' ? { onEnter: undefined } : { restart: 'fails' })
    w.signIn('A')
    await looksUntil(w, () => w.entered() === 1, 'the Enter')
    assert.equal(w.record().lastEnterUnsure, how === 'freed' ? undefined : false, how)
    if (how === 'freed') continue
    // Three tries on a free login fail, so that login change is written off until the reset.
    w.signIn('D')
    await looks(w, 3 * HOUR)
    assert.deepEqual([w.restarts.length, typeof w.record().loginProofOff], [3, 'object'])
    await looks(w, RESETS_AT + 10 * MIN - w.now())
    assert.equal(w.record().lastEnterUnsure, undefined, how)
  }
})

test('round 21: the login changed around the limit, and the account file is caught half written at any one read of a look, before the Enter or at it: the look goes on', async () => {
  for (let nth = 1; nth <= 18; nth++) {
    const w = night({ platform: 'linux', logins: [[LIMIT_AT + SEC, 'A2']], file: accountFile('A2', LIMIT_AT + SEC) })
    const { readFile } = w.fs
    let reads = 0
    w.fs.readFile = ((path: string) => (path === w.accountPath && ++reads === nth ? readFile(path)!.slice(0, 40) : readFile(path))) as typeof readFile
    for (let i = 0; i < 4; i++) assert.equal((await w.look(FIRST_READ_AT + (1 + i * 75) * SEC)).outcome, 'limited', `read ${nth}`)
    assert.equal(w.entered(), 0)
  }
  for (let nth = 1; nth <= 40; nth++) {
    const { w } = await signedInRightAfter({})
    w.signIn('A')
    const { readFile } = w.fs
    let reads = 0
    w.fs.readFile = ((path: string) => (path === w.accountPath && ++reads === nth ? readFile(path)!.slice(0, 40) : readFile(path))) as typeof readFile
    for (let i = 0; i < 12; i++) assert.doesNotMatch((await w.look(w.now() + 75 * SEC)).outcome, /error|failed/, `read ${nth}`)
    assert.equal(w.entered(), 1, `read ${nth}`)
  }
})

test('round 21: the first try did not go out, and the agent was started by hand since: one look that cannot read what its daemon says changes nothing, while that Claude process lives. Once it has ended the old session gets its other tries, and so it does where that try did go out and nothing came of it', async () => {
  for (const [name, tries] of [['minutes old', 1], ['half written', 1], ['it has ended', 3], ['it has ended, and its number is another program\'s by now', 3], ['another one by hand after it', 1]] as const) {
    const w = await stoppedOnThePicker(false, refusedNow('A', null), { restart: 'fails' })
    const { readFile } = w.fs
    belongsTo(w, 77)
    w.signIn('D')
    await looksUntil(w, () => w.restarts.length === 1, 'the first try')
    await looks(w, 5 * MIN)
    const starts = (pid: number) => {
      w.fs.readFile = readFile
      belongsTo(w, pid)
      connectorStarts(w)
      w.show(IDLE)
    }
    starts(78)
    await looks(w, HOUR)
    if (name === 'another one by hand after it') {
      starts(79)
      await looks(w, 10 * MIN)
    }
    w.fs.readFile = readFile
    if (name === 'half written') w.fs.readFile = ((path: string) => (path.endsWith('agent-state.json') ? '{"schemaVersion":1,"ass' : readFile(path))) as typeof readFile
    else belongsTo(w, name === 'another one by hand after it' ? 79 : 78, 10 * MIN)
    // Only the last one lives by then.
    w.ctx.pidAlive = (pid: number) => (name.includes('its number is') ? pid !== 4242 : pid !== 78 || name === 'minutes old' || name === 'half written')
    await looks(w, 2 * HOUR)
    assert.equal(w.restarts.length, tries, name)
  }
})

test('round 21: a restart that did go out, and its new session never answers: it is tried again as before, for nobody started it by hand', async () => {
  const w = await stoppedOnThePicker(false, refusedNow('A', null), { restart: 'fails', screen: pointerOn('3. Upgrade') })
  let pid = 77
  belongsTo(w, pid)
  w.ctx.restart = async () => {
    w.restarts.push(w.now())
    belongsTo(w, ++pid)
    connectorStarts(w)
    return { ok: true, back: false, how: 'test', message: 'not back', restartedAtMs: w.now() }
  }
  w.signIn('D')
  await looks(w, 4 * HOUR)
  assert.equal(w.restarts.length, 3)
})

test('round 21: that doubt is settled by the refusal after the Enter and by nothing before it, and a look that cannot read the transcript in full says nothing', async () => {
  const { w } = await signedInRightAfter({ onEnter: () => '' })
  w.signIn('A')
  await looksUntil(w, () => w.entered() === 1, 'the Enter')
  const { lastEnterLogin, lastEnterUnsure } = w.record()
  assert.deepEqual([lastEnterLogin, lastEnterUnsure], [daemonsNameOf('A2'), daemonsNameOf('A')])
  for (let i = 0; i < 4; i++) {
    await w.look(w.now() + 75 * SEC)
    assert.equal(observeLimit(rowOf(w), w.ctx).record.lastEnterUnsure, lastEnterUnsure, 'nothing was refused since')
  }
  w.append(refusedNow('A', RESETS_AT)(w.now()))
  writtenJustNow(w)
  // Its list of refusals is gone, and the transcript is too long for one read, which is all that this look gets of it.
  const file = JSON.parse(w.fs.readFile(w.watchPath)!)
  delete file.agents['912'].refusals
  w.fs.writeFile(w.watchPath, JSON.stringify(file))
  const { readLinesFrom, size } = w.fs as any
  Object.assign(w.fs, { readLinesFrom: () => null, size: () => 9 * 1024 * 1024 })
  for (let i = 0; i < 2; i++) {
    const { record, refusals } = observeLimit(rowOf(w), w.ctx) as any
    assert.deepEqual([refusals, record.lastEnterUnsure], [null, lastEnterUnsure], 'unread')
    assert.doesNotMatch((await w.look(w.now() + 75 * SEC)).outcome, /error|failed/, 'unread')
  }
  Object.assign(w.fs, { readLinesFrom, size })
  await looks(w, 5 * MIN)
  assert.deepEqual([w.record().lastEnterLogin, w.record().lastEnterUnsure, w.restarts.length], [daemonsNameOf('A'), false, 0])
})

test('round 21: that doubt is none where the Helper read both logins itself: somebody else signed in seconds after the limit and was written down for it, and then the other organization of the refused person, which is free', async () => {
  const w = night({ platform: 'linux', logins: [[LIMIT_AT + 10 * SEC, 'D']], file: accountFile('D', LIMIT_AT + 10 * SEC), restart: true, onEnter: refusedNow('A', RESETS_AT) })
  // Its one Enter an hour is not due yet, so none goes out while D is signed in.
  w.fs.writeFile(w.watchPath, JSON.stringify({ schemaVersion: 1, agents: { 912: { lastEnterAt: iso(LIMIT_AT - 20 * MIN) } } }))
  await w.look(FIRST_READ_AT + SEC)
  w.daemonSays('D')
  await looks(w, 5 * MIN)
  assert.deepEqual([w.entered(), w.record().limitAccount.token], [0, tokenOf('A')])
  w.signIn('A2')
  await looksUntil(w, () => w.entered() === 1, 'the Enter')
  await looks(w, 20 * MIN)
  assert.equal(w.restarts.length, 1)
})

test('round 21: that doubt is none where the Enter goes out on somebody else\'s login: the restart has to wait, its owner is on the login that the daemon wrote down for a while, and nothing goes out on that one', async () => {
  const { w } = await signedInRightAfter({})
  w.signIn('D')
  leftOut(w, w.now())
  await looksUntil(w, () => w.entered() === 1, 'the Enter')
  assert.equal(w.restarts.length, 0)
  w.signIn('A2')
  await looks(w, 40 * MIN)
  assert.equal(w.restarts.length, 0)
  w.signIn('D')
  await looks(w, 20 * MIN)
  assert.equal(w.restarts.length, 1)
})

test('round 21: a limit of its own of the session that was started by hand, and a try for it failed: what was known of that session at the limit before says nothing now', async () => {
  const w = await stoppedOnThePicker(true, refusedNow('A', RESETS_AT), { restart: 'fails', screen: pointerOn('3. Upgrade') })
  const { readFile } = w.fs
  belongsTo(w, 77)
  w.signIn('D')
  await looksUntil(w, () => w.restarts.length === 1, 'the first try')
  await looks(w, 5 * MIN)
  w.fs.readFile = readFile
  belongsTo(w, 78)
  connectorStarts(w)
  w.show(IDLE)
  await looks(w, HOUR)
  assert.equal(w.record().restartedSince.claudePid, 78)
  w.append([requestLine(w.now() + SEC, 'D'), limitLine(w.now() + 2 * SEC, RESETS_AT + 26 * HOUR)].join('\n'))
  writtenJustNow(w)
  w.show(pointerOn('3. Upgrade'))
  await looks(w, 10 * MIN)
  w.signIn('C')
  await looksUntil(w, () => w.restarts.length === 2, 'the first try of that one')
  // Its connector comes back in the same session, and its daemon says nothing of it for a while.
  w.ctx.pidAlive = () => true
  connectorStarts(w)
  w.fs.readFile = readFile
  await looks(w, 3 * HOUR)
  assert.equal(w.restarts.length, 4)
})
