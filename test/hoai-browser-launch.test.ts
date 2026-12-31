/**
 * hoai-browser-launch tests: the env mapping, the failure paths, and the real
 * resolver script.
 *
 * The launcher is what turns "this folder's HOAI agent" into the HOAI_RELAY_*
 * environment the browser shim reads, so the things worth pinning are: a
 * pairing result maps to the pairing lane and an api-key result to the legacy
 * lane, BOTH naming the assistant (the backend's relay DTO requires
 * assistantId whichever header is used, so a lane without it is answered 400);
 * an incomplete result adds NOTHING (local mode must keep working); an
 * operator's own HOAI_RELAY_* wins untouched; and the bun-side resolver prints
 * exactly one JSON line for a real credentials file. Every IO is injected
 * except that last case, which runs bun for real and is skipped with a reason
 * when bun is not installed on the machine running the suite.
 *
 * Two cases are marked "THE INVARIANT": this plugin never produces a pairing
 * env without an assistant id, checked at the pure map, at resolveRelayEnv, and
 * at the env the shim is actually spawned with. The shim will send whatever env
 * it is handed (see test/hoai-browser-mcp.relay.test.ts, which pins that
 * framework-neutral contract for an operator or another host); the guarantee
 * that the plugin's own lane is never in that shape is here.
 *
 * Run: npm test
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import {
  CREDS_TIMEOUT_MS,
  LOG_PREFIX,
  credentialsScriptPath,
  hasOperatorRelayEnv,
  main,
  parseResolverOutput,
  relayEnvFromResolution,
  relayOffMessage,
  resolveRelayEnv,
  shimPath,
} from '../bin/hoai-browser-launch.mjs'
import { resolveBunPath } from '../bin/bgos-launch.mjs'
import { scratchDir } from './helpers/scratch-dirs'

const BIN = join(process.cwd(), 'bin')

/** A resolver stub: one JSON line on stdout, exit 0, like the real script. */
const resolverPrinting = (payload: unknown, extra: Partial<{ status: number; signal: string; error: Error }> = {}) =>
  (() => ({ status: 0, signal: null, stdout: JSON.stringify(payload) + '\n', stderr: '', ...extra })) as any

const existsAll = () => true

// ── the pure mapping ─────────────────────────────────────────────────────────

test('relayEnvFromResolution: a complete pairing result becomes the pairing lane', () => {
  const { env, reason } = relayEnvFromResolution({
    backendUrl: 'https://api.brandgrowthos.ai/',
    pairingToken: 'pair-abc',
    apiKey: '',
    assistantId: '7',
    mode: 'pairing',
    complete: true,
  })
  assert.equal(reason, null)
  // The assistant id rides the pairing lane too: the backend's relay DTO
  // requires it whichever header is used, so without it every relayed frame is
  // answered 400 and the agent is told the owner's desktop app is offline.
  assert.deepEqual(env, {
    HOAI_RELAY_BACKEND_URL: 'https://api.brandgrowthos.ai',
    HOAI_RELAY_PAIRING_TOKEN: 'pair-abc',
    HOAI_RELAY_ASSISTANT_ID: '7',
  })
  assert.ok(!('HOAI_RELAY_API_KEY' in (env as any)), 'the pairing lane never carries an api key')
})

test('relayEnvFromResolution: a complete api-key result becomes the legacy lane, assistant id included', () => {
  const { env, reason } = relayEnvFromResolution({
    backendUrl: 'https://api.brandgrowthos.ai',
    pairingToken: '',
    apiKey: 'key-123',
    assistantId: '42',
    mode: 'apikey',
    complete: true,
  })
  assert.equal(reason, null)
  assert.deepEqual(env, {
    HOAI_RELAY_BACKEND_URL: 'https://api.brandgrowthos.ai',
    HOAI_RELAY_API_KEY: 'key-123',
    HOAI_RELAY_ASSISTANT_ID: '42',
  })
  assert.ok(!('HOAI_RELAY_PAIRING_TOKEN' in (env as any)))
})

test('relayEnvFromResolution: incomplete, empty and unknown results add no relay env and say why', () => {
  for (const resolution of [
    { backendUrl: 'https://api.brandgrowthos.ai', pairingToken: 'pair-abc', mode: 'pairing', complete: false },
    { backendUrl: '', pairingToken: 'pair-abc', mode: 'pairing', complete: true },
    { backendUrl: 'https://api.brandgrowthos.ai', pairingToken: '', mode: 'pairing', complete: true },
    { backendUrl: 'https://api.brandgrowthos.ai', pairingToken: 'pair-abc', assistantId: '', mode: 'pairing', complete: true },
    { backendUrl: 'https://api.brandgrowthos.ai', apiKey: 'key-123', assistantId: '', mode: 'apikey', complete: true },
    { backendUrl: 'https://api.brandgrowthos.ai', mode: 'something-else', complete: true },
    null,
  ]) {
    const { env, reason } = relayEnvFromResolution(resolution as any)
    assert.equal(env, null, `no relay env for ${JSON.stringify(resolution)}`)
    assert.ok(reason && reason.length > 10, 'a reason a human can read')
    assert.ok(!/pair-abc|key-123/.test(reason as string), 'the reason never quotes a credential')
  }
})

// THE INVARIANT this launcher exists to hold, pinned on its own rather than as
// a side effect of the happy path. The relay DTO requires assistantId on BOTH
// lanes, so a pairing env without one is answered 400 by the real backend and
// the agent is told the owner's desktop app is offline. The shim itself stays
// framework neutral and will happily send a frame with no assistant id if an
// operator (or another host, such as Codex) configures that env by hand: that
// env-only contract is pinned in test/hoai-browser-mcp.relay.test.ts. What THIS
// plugin must never do is produce such an env itself. Both doors are covered:
// the pure map, and resolveRelayEnv with the resolver stubbed. The third door,
// the env the shim is actually spawned with, is in the main section below.
test('THE INVARIANT. no pairing env is ever produced without an assistant id', () => {
  const lanes = [
    { assistantId: undefined },
    { assistantId: null },
    { assistantId: '' },
    { assistantId: '   ' },
    { assistantId: '7' },
    { assistantId: 7 },
  ]
  let produced = 0
  for (const lane of lanes) {
    const { env, reason } = relayEnvFromResolution({
      backendUrl: 'https://api.brandgrowthos.ai',
      pairingToken: 'pair-abc',
      apiKey: '',
      mode: 'pairing',
      complete: true,
      ...lane,
    } as any)
    if (env) {
      produced += 1
      assert.ok(
        String(env.HOAI_RELAY_ASSISTANT_ID ?? '').trim() !== '',
        `a pairing env was produced with no assistant id for ${JSON.stringify(lane)}`,
      )
      assert.equal(env.HOAI_RELAY_ASSISTANT_ID, '7')
    } else {
      assert.match(reason as string, /assistant/i, 'and the reason says which piece was missing')
      assert.ok(!/pair-abc/.test(reason as string), 'without quoting the token')
    }
  }
  assert.equal(produced, 2, 'only the two shapes that name an assistant get a relay env')

  // The same through the real resolution path: a resolver line that names no
  // assistant leaves the relay OFF rather than configuring a guaranteed 400.
  const r = resolveRelayEnv({
    env: { PATH: '/usr/bin' },
    home: '/home/user',
    platform: 'linux',
    exists: existsAll,
    dir: BIN,
    spawnSyncImpl: resolverPrinting({
      backendUrl: 'https://api.brandgrowthos.ai',
      pairingToken: 'pair-abc',
      apiKey: '',
      assistantId: '',
      mode: 'pairing',
      complete: true,
    }),
  })
  assert.equal(r.env, null)
  assert.equal(r.via, 'incomplete')
  assert.match(r.reason as string, /assistant/i)
})

test('relayOffMessage: one attributable line that says local still works and holds no secret', () => {
  const line = relayOffMessage('this agent has no complete HOAI credentials on this machine yet (pair it with hoai-pair)')
  assert.ok(line.startsWith(LOG_PREFIX))
  assert.ok(!line.includes('\n'), 'one line')
  assert.match(line, /relay off/)
  assert.match(line, /desktop app runs on this machine/)
})

test('parseResolverOutput: the last JSON object line wins and noise is ignored', () => {
  assert.deepEqual(parseResolverOutput('{"mode":"pairing"}\n'), { mode: 'pairing' })
  assert.deepEqual(parseResolverOutput('bun: installed 3 packages\n{"mode":"apikey"}\n'), { mode: 'apikey' })
  assert.equal(parseResolverOutput('not json at all\n'), null)
  assert.equal(parseResolverOutput(''), null)
})

test('hasOperatorRelayEnv: only a non-empty backend url counts', () => {
  assert.equal(hasOperatorRelayEnv({ HOAI_RELAY_BACKEND_URL: 'https://x' }), true)
  assert.equal(hasOperatorRelayEnv({ HOAI_RELAY_BACKEND_URL: '   ' }), false)
  assert.equal(hasOperatorRelayEnv({ HOAI_RELAY_PAIRING_TOKEN: 'pair-abc' }), false)
  assert.equal(hasOperatorRelayEnv({}), false)
})

// ── resolveRelayEnv, with the resolver injected ──────────────────────────────

test('resolveRelayEnv: a pre-set HOAI_RELAY_BACKEND_URL wins and the resolver never runs', () => {
  let ran = false
  const r = resolveRelayEnv({
    env: { HOAI_RELAY_BACKEND_URL: 'https://staging.example', HOAI_RELAY_PAIRING_TOKEN: 'operator-token', PATH: '/usr/bin' },
    home: '/home/user',
    platform: 'linux',
    exists: existsAll,
    dir: BIN,
    spawnSyncImpl: (() => {
      ran = true
      return { status: 0, stdout: '{}', stderr: '', signal: null }
    }) as any,
  })
  assert.equal(ran, false, 'an operator override is never second-guessed')
  assert.deepEqual(r.env, {}, 'nothing is added, so the operator values pass through untouched')
  assert.equal(r.reason, null)
  assert.equal(r.via, 'operator')
})

test('resolveRelayEnv: no bun means no relay, with a reason that names bun', () => {
  const r = resolveRelayEnv({ env: { PATH: '/usr/bin' }, home: '/home/user', platform: 'linux', exists: () => false, dir: BIN })
  assert.equal(r.env, null)
  assert.match(r.reason as string, /bun was not found/)
  assert.equal(r.via, 'no-bun')
})

test('resolveRelayEnv: a pairing credentials line becomes the pairing lane, and the resolver is run with bun and never given stdin', () => {
  const calls: any[] = []
  const r = resolveRelayEnv({
    env: { PATH: '/usr/bin' },
    home: '/home/user',
    platform: 'linux',
    exists: existsAll,
    dir: BIN,
    spawnSyncImpl: ((cmd: string, args: string[], opts: any) => {
      calls.push({ cmd, args, opts })
      return { status: 0, signal: null, stdout: JSON.stringify({ backendUrl: 'https://api.brandgrowthos.ai', pairingToken: 'pair-abc', apiKey: '', assistantId: '7', mode: 'pairing', complete: true }) + '\n', stderr: '' }
    }) as any,
  })
  assert.deepEqual(r.env, {
    HOAI_RELAY_BACKEND_URL: 'https://api.brandgrowthos.ai',
    HOAI_RELAY_PAIRING_TOKEN: 'pair-abc',
    HOAI_RELAY_ASSISTANT_ID: '7',
  })
  assert.equal(r.via, 'resolved')
  assert.equal(calls.length, 1)
  assert.match(calls[0].cmd, /bun(\.exe)?$/)
  assert.deepEqual(calls[0].args, [credentialsScriptPath(BIN)])
  assert.equal(calls[0].opts.timeout, CREDS_TIMEOUT_MS)
  assert.deepEqual(calls[0].opts.stdio, ['ignore', 'pipe', 'pipe'], 'the MCP client owns this process stdin')
})

test('resolveRelayEnv: a timeout, a non-zero exit, a spawn error and unparseable output each turn the relay off with a reason', () => {
  const base = { env: { PATH: '/usr/bin' }, home: '/home/user', platform: 'linux', exists: existsAll, dir: BIN }
  const timedOut = resolveRelayEnv({ ...base, spawnSyncImpl: (() => ({ status: null, signal: 'SIGTERM', stdout: '', stderr: '' })) as any })
  assert.equal(timedOut.env, null)
  assert.equal(timedOut.via, 'timeout')
  assert.match(timedOut.reason as string, /10 seconds/)

  const failed = resolveRelayEnv({ ...base, spawnSyncImpl: (() => ({ status: 1, signal: null, stdout: '', stderr: 'boom' })) as any })
  assert.equal(failed.env, null)
  assert.equal(failed.via, 'resolver-failed')

  const errored = resolveRelayEnv({ ...base, spawnSyncImpl: (() => ({ error: new Error('ENOENT'), status: null, signal: null, stdout: '', stderr: '' })) as any })
  assert.equal(errored.env, null)
  assert.equal(errored.via, 'spawn-failed')

  const threw = resolveRelayEnv({
    ...base,
    spawnSyncImpl: (() => {
      throw new Error('EACCES')
    }) as any,
  })
  assert.equal(threw.env, null)
  assert.equal(threw.via, 'spawn-failed')

  const garbage = resolveRelayEnv({ ...base, spawnSyncImpl: (() => ({ status: 0, signal: null, stdout: 'hello\n', stderr: '' })) as any })
  assert.equal(garbage.env, null)
  assert.equal(garbage.via, 'unparseable')
  assert.match(garbage.reason as string, /no JSON line/)
})

// ── main: what the shim is actually spawned with ─────────────────────────────

/** A spawn stub that records the call and lets the test end the child. */
function spawnRecorder() {
  const calls: any[] = []
  const impl = ((cmd: string, args: string[], opts: any) => {
    const child: any = new EventEmitter()
    child.kill = (signal: string) => calls[calls.length - 1].signals.push(signal)
    calls.push({ cmd, args, opts, child, signals: [] as string[] })
    return child
  }) as any
  return { calls, impl }
}

test('main: the shim is spawned with node, the relay env, inherited stdio, and the child exit code is forwarded', async () => {
  const { calls, impl } = spawnRecorder()
  const errs: string[] = []
  const pending = main([], {
    env: { PATH: '/usr/bin', EXISTING: 'keep-me' },
    home: '/home/user',
    platform: 'linux',
    exists: existsAll,
    dir: BIN,
    nodePath: '/usr/bin/node',
    spawnImpl: impl,
    writeErr: (t: string) => errs.push(t),
    onSignal: () => {},
    spawnSyncImpl: resolverPrinting({ backendUrl: 'https://api.brandgrowthos.ai', pairingToken: 'pair-abc', apiKey: '', assistantId: '7', mode: 'pairing', complete: true }),
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].cmd, '/usr/bin/node')
  assert.deepEqual(calls[0].args, [shimPath(BIN)])
  assert.equal(calls[0].opts.stdio, 'inherit')
  assert.equal(calls[0].opts.env.HOAI_RELAY_BACKEND_URL, 'https://api.brandgrowthos.ai')
  assert.equal(calls[0].opts.env.HOAI_RELAY_PAIRING_TOKEN, 'pair-abc')
  assert.equal(calls[0].opts.env.HOAI_RELAY_ASSISTANT_ID, '7', 'the relay DTO requires it on the pairing lane too')
  assert.equal(calls[0].opts.env.EXISTING, 'keep-me', 'the inherited env survives')
  assert.deepEqual(errs, [], 'a working relay says nothing at all')
  calls[0].child.emit('exit', 3, null)
  assert.equal(await pending, 3)
})

test('main: managed paired launches always enable fresh profile discovery while legacy API credentials cannot select it',async()=>{
  for(const mode of ['pairing','apikey']){
    const {calls,impl}=spawnRecorder()
    const pending=main([],{env:{HOAI_RELAY_MANAGED:'1',HOAI_RELAY_PROFILE_SYNC:'0'},home:'/home/user',platform:'linux',exists:existsAll,dir:BIN,nodePath:'/usr/bin/node',spawnImpl:impl,writeErr:()=>{},onSignal:()=>{},spawnSyncImpl:resolverPrinting({backendUrl:'https://api.brandgrowthos.ai',pairingToken:mode==='pairing'?'synthetic-pair':'',apiKey:mode==='apikey'?'synthetic-api':'',assistantId:'42',ownerUserId:'user_owner',contextFile:'/synthetic/private-context.json',mode,complete:true})})
    assert.equal(calls[0].opts.env.HOAI_RELAY_PROFILE_SYNC,mode==='pairing'?'1':'0')
    assert.equal(calls[0].opts.env.HOAI_RELAY_CONTEXT_FILE,'/synthetic/private-context.json')
    calls[0].child.emit('exit',0,null);assert.equal(await pending,0)
  }
})

// The Agent Browser's Node floor (0.72.0): the launcher says so plainly on an older Node, and the shim still starts
// (its relay to the desktop app needs nothing newer).
test('main: on a Node older than 22.12.0 the launcher says so in one plain line and still spawns the shim', async () => {
  for (const [nodeVersion, expectLine] of [['18.20.8', true], ['22.11.9', true], ['22.12.0', false], ['24.16.0', false]] as const) {
    const { calls, impl } = spawnRecorder()
    const errs: string[] = []
    const pending = main([], { env: { PATH: '/usr/bin' }, home: '/home/user', platform: 'linux', exists: existsAll, dir: BIN, nodePath: '/usr/bin/node', spawnImpl: impl, writeErr: (t: string) => errs.push(t), onSignal: () => {}, nodeVersion,
      spawnSyncImpl: resolverPrinting({ backendUrl: 'https://api.brandgrowthos.ai', pairingToken: 'pair-abc', apiKey: '', assistantId: '7', mode: 'pairing', complete: true }) })
    assert.equal(calls.length, 1, `${nodeVersion}: the shim starts either way`)
    if (expectLine) assert.deepEqual(errs, [`[hoai-browser] This machine runs Node.js ${nodeVersion}, and the HOAI Agent Browser needs Node.js 22.12.0 or newer: install a current Node.js 22 or 24 LTS release from https://nodejs.org, then restart this agent.\n`])
    else assert.deepEqual(errs, [], nodeVersion)
    calls[0].child.emit('exit', 0, null)
    assert.equal(await pending, 0)
  }
})

test('main: an incomplete agent still gets the shim, with no relay env and one stderr line', async () => {
  const { calls, impl } = spawnRecorder()
  const errs: string[] = []
  const pending = main([], {
    env: { PATH: '/usr/bin' },
    home: '/home/user',
    platform: 'linux',
    exists: existsAll,
    dir: BIN,
    nodePath: '/usr/bin/node',
    spawnImpl: impl,
    writeErr: (t: string) => errs.push(t),
    onSignal: () => {},
    spawnSyncImpl: resolverPrinting({ backendUrl: '', pairingToken: '', apiKey: '', assistantId: '', mode: 'apikey', complete: false }),
  })
  assert.equal(calls.length, 1, 'local mode must still work, so the shim runs anyway')
  for (const key of ['HOAI_RELAY_BACKEND_URL', 'HOAI_RELAY_PAIRING_TOKEN', 'HOAI_RELAY_API_KEY', 'HOAI_RELAY_ASSISTANT_ID']) {
    assert.ok(!(key in calls[0].opts.env), `${key} is absent`)
  }
  assert.equal(errs.length, 1)
  assert.match(errs[0], /browser relay off/)
  calls[0].child.emit('exit', 0, null)
  assert.equal(await pending, 0)
})

// The third door of the invariant above, and the one that decides what the
// backend actually receives: a pairing daemon whose credentials name no
// assistant must reach the shim with NO relay env at all, not with a half
// configured pairing lane that relays into a 400.
test('THE INVARIANT. a pairing agent with no assistant id spawns the shim with no relay env at all', async () => {
  const { calls, impl } = spawnRecorder()
  const errs: string[] = []
  const pending = main([], {
    env: { PATH: '/usr/bin' },
    home: '/home/user',
    platform: 'linux',
    exists: existsAll,
    dir: BIN,
    nodePath: '/usr/bin/node',
    spawnImpl: impl,
    writeErr: (t: string) => errs.push(t),
    onSignal: () => {},
    spawnSyncImpl: resolverPrinting({
      backendUrl: 'https://api.brandgrowthos.ai',
      pairingToken: 'pair-abc',
      apiKey: '',
      assistantId: '',
      mode: 'pairing',
      complete: true,
    }),
  })
  assert.equal(calls.length, 1, 'local mode must still work')
  const childEnv = calls[0].opts.env
  assert.ok(!('HOAI_RELAY_BACKEND_URL' in childEnv), 'no relay lane is configured at all')
  assert.ok(!('HOAI_RELAY_PAIRING_TOKEN' in childEnv), 'and the token is not handed over on its own')
  assert.ok(!('HOAI_RELAY_ASSISTANT_ID' in childEnv))
  assert.equal(errs.length, 1)
  assert.match(errs[0], /relay off/)
  assert.match(errs[0], /assistant/i)
  assert.ok(!/pair-abc/.test(errs[0]), 'the line never quotes the token')
  calls[0].child.emit('exit', 0, null)
  assert.equal(await pending, 0)
})

test('main: an operator HOAI_RELAY_* env reaches the shim exactly as it was set', async () => {
  const { calls, impl } = spawnRecorder()
  const errs: string[] = []
  const pending = main([], {
    env: { PATH: '/usr/bin', HOAI_RELAY_BACKEND_URL: 'https://staging.example/', HOAI_RELAY_PAIRING_TOKEN: 'operator-token' },
    home: '/home/user',
    platform: 'linux',
    exists: existsAll,
    dir: BIN,
    nodePath: '/usr/bin/node',
    spawnImpl: impl,
    writeErr: (t: string) => errs.push(t),
    onSignal: () => {},
    spawnSyncImpl: resolverPrinting({ backendUrl: 'https://api.brandgrowthos.ai', pairingToken: 'pair-abc', apiKey: '', assistantId: '7', mode: 'pairing', complete: true }),
  })
  assert.equal(calls[0].opts.env.HOAI_RELAY_BACKEND_URL, 'https://staging.example/', 'not trimmed, not replaced')
  assert.equal(calls[0].opts.env.HOAI_RELAY_PAIRING_TOKEN, 'operator-token')
  assert.deepEqual(errs, [])
  calls[0].child.emit('exit', 0, null)
  assert.equal(await pending, 0)
})

test('main: a signal death maps to 128 + n, and SIGTERM is forwarded to the shim', async () => {
  const { calls, impl } = spawnRecorder()
  const handlers: Record<string, () => void> = {}
  const pending = main([], {
    env: { PATH: '/usr/bin' },
    home: '/home/user',
    platform: 'linux',
    exists: () => false,
    dir: BIN,
    nodePath: '/usr/bin/node',
    spawnImpl: impl,
    writeErr: () => {},
    onSignal: (signal: string, handler: () => void) => {
      handlers[signal] = handler
    },
  })
  handlers.SIGTERM()
  assert.deepEqual(calls[0].signals, ['SIGTERM'])
  calls[0].child.emit('exit', null, 'SIGTERM')
  assert.equal(await pending, 143)
})

test('main: a shim that cannot be spawned reports 1 with a plain line, not a stack', async () => {
  const { calls, impl } = spawnRecorder()
  const errs: string[] = []
  const pending = main([], {
    env: { PATH: '/usr/bin' },
    home: '/home/user',
    platform: 'linux',
    exists: () => false,
    dir: BIN,
    nodePath: '/usr/bin/node',
    spawnImpl: impl,
    writeErr: (t: string) => errs.push(t),
    onSignal: () => {},
  })
  calls[0].child.emit('error', new Error('EACCES'))
  assert.equal(await pending, 1)
  assert.ok(errs.some((e) => e.includes('could not start the browser shim')))
})

// ── the real resolver script, under bun ──────────────────────────────────────

const bun = resolveBunPath({ env: process.env as any, home: homedir() })

test(
  'hoai-browser-creds prints exactly one JSON line for a pairing credentials file',
  { skip: bun ? false : 'bun is not installed on this machine, so the bun-only resolver script cannot be run here' },
  () => {
    const dir = scratchDir('hoai-creds-')
    const agentDir = join(dir, '.bgos-agent')
    mkdirSync(agentDir, { recursive: true })
    const credentialsPath = join(agentDir, 'credentials.json')
    writeFileSync(
      credentialsPath,
      JSON.stringify({
        backendUrl: 'https://api.brandgrowthos.ai',
        pairingToken: 'pair-from-file',
        pairingId: 11,
        userId: 'user_abc',
        assistantId: 77,
      }),
    )
    const result = spawnSync((bun as any).path, [credentialsScriptPath(BIN)], {
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...process.env,
        BGOS_CREDENTIALS_PATH: credentialsPath,
        BGOS_LAUNCH_CWD: dir,
        BGOS_PAIRING_TOKEN: '',
        BGOS_API_KEY: '',
        BGOS_ASSISTANT_ID: '',
        BGOS_BACKEND_URL: '',
        BGOS_USER_ID: '',
      },
    })
    assert.equal(result.status, 0, `resolver exited ${result.status}: ${result.stderr}`)
    const lines = String(result.stdout).split('\n').filter((l) => l.trim())
    assert.equal(lines.length, 1, `exactly one line, got: ${result.stdout}`)
    const parsed = JSON.parse(lines[0])
    assert.deepEqual(parsed, {
      backendUrl: 'https://api.brandgrowthos.ai',
      pairingToken: 'pair-from-file',
      apiKey: '',
      assistantId: '77',
      ownerUserId: 'user_abc',
      contextFile: join(process.env.BGOS_PLUGIN_STATE_DIR || join(homedir(), '.bgos-plugin-state'), '77', 'browser-turn.json'),
      mode: 'pairing',
      complete: true,
    })
    // And the launcher turns that exact line into the pairing lane.
    assert.deepEqual(relayEnvFromResolution(parsed).env, {
      HOAI_RELAY_BACKEND_URL: 'https://api.brandgrowthos.ai',
      HOAI_RELAY_PAIRING_TOKEN: 'pair-from-file',
      HOAI_RELAY_ASSISTANT_ID: '77',
      HOAI_RELAY_CONTEXT_FILE: parsed.contextFile,
      HOAI_RELAY_OWNER_USER_ID: 'user_abc',
      HOAI_RELAY_CLIENT_PID: String(process.ppid),
    })
  },
)
