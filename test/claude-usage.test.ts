import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { setImmediate as tick, setTimeout as sleep } from 'node:timers/promises'
import { requestClaudeUsage } from '../lib/claude-usage.mjs'
import { controlSample } from '../lib/subscription-usage.mjs'

const at = '2026-03-09T11:12:13.000Z'
const limits = {
  five_hour: { utilization: 0.8, resets_at: '2026-03-09T13:12:13.123456+02:00' },
  seven_day: { utilization: 0, resets_at: at },
  seven_day_opus: { utilization: 99, resets_at: null },
  seven_day_sonnet: { utilization: 105, resets_at: 123 },
  seven_day_other: { utilization: 90 },
  seven_day_breakdown: { as_of: '2026-03-09T11:12:12+00:00', private: 'discard' },
  extra_usage: { is_enabled: false, amount: 40 },
}

test('control measurements are percentages with ISO resets and the original observation time', () => {
  assert.deepEqual(controlSample(limits, at), {
    readAt: '2026-03-09T11:12:12.000Z',
    windows: [
      { kind: 'five_hour', usedPct: 0.8, resetAt: '2026-03-09T11:12:13.123Z' },
      { kind: 'week', usedPct: 0, resetAt: at },
      { kind: 'model', model: 'opus', usedPct: 99, resetAt: null },
      { kind: 'model', model: 'sonnet', usedPct: 100, resetAt: null },
    ],
    extraUsage: 'off',
  })
  assert.equal(controlSample({ five_hour: { utilization: '9' }, seven_day: { utilization: Infinity } }, at), null)
  assert.equal(controlSample({ five_hour: { utilization: 3 } }, at)?.readAt, at)
})

const success = { subtype: 'success', request_id: 'usage', response: {
  session: { private: 'discard' }, rate_limits_available: true, rate_limits: limits, behaviors: [],
} }
const response = (value: object) => JSON.stringify({ type: 'control_response', response: value }) + '\n'
const env = { CLAUDE_CONFIG_DIR: 'saved-login' }
function fixture(output: string, exit = 0) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const signals: string[] = []
  const writes: Buffer[] = []
  const launches: any[] = []
  stdin.on('data', chunk => writes.push(chunk))
  const spawnImpl = (file: string, args: string[], options: any) => {
    launches.push({ file, args, options })
    const child = Object.assign(new EventEmitter(), { stdin, stdout, kill: (signal: string) => signals.push(signal) })
    stdin.once('end', () => {
      child.emit('exit', exit)
      child.emit('close', exit)
    })
    queueMicrotask(() => {
      stdout.write(output.slice(0, 19))
      stdout.write(output.slice(19))
    })
    return child
  }
  const run = () => requestClaudeUsage({ env, cwd: 'home', platform: 'linux', spawnImpl: spawnImpl as any,
    timeoutMs: 40, now: () => Date.parse(at) })
  return { run, launches, signals, input: () => Buffer.concat(writes).toString() }
}

test('the only stdin bytes are one get_usage control request, with no prompt in the arguments', async () => {
  const cli = fixture(response({ ...success, request_id: 'elsewhere', response: {} }) +
    JSON.stringify({ type: 'system', private: 'discard' }) + '\n' + response(success))
  const result = await cli.run()
  assert.deepEqual(cli.launches, [{
    file: 'claude',
    args: ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--setting-sources', '', '--strict-mcp-config', '--no-session-persistence'],
    options: { env, cwd: 'home', shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] },
  }])
  assert.equal(cli.input(), '{"type":"control_request","request_id":"usage","request":{"subtype":"get_usage","skip_behaviors":true}}\n')
  assert.deepEqual(result, { sample: controlSample(limits, at) })
  assert.deepEqual(cli.signals, [])
})

for (const behavior of ['ignore', 'reject', 'reject both']) {
  test('an older CLI can ' + behavior + ' without an unbounded retry', async () => {
    const requests: object[] = []
    let running = 0
    const result = await requestClaudeUsage({
      env, cwd: 'home', platform: 'linux', now: () => Date.parse(at),
      spawnImpl() {
        running++
        const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() })
        child.stdin.once('data', bytes => {
          const { request } = JSON.parse(bytes.toString())
          requests.push(request)
          const rejects = behavior === 'reject both' || (behavior === 'reject' && request.skip_behaviors)
          const error = { subtype: 'error', request_id: 'usage', error: 'Unexpected field: skip_behaviors' }
          queueMicrotask(() => {
            assert.equal(running, 1)
            child.stdout.write(response(rejects ? error : success))
          })
        })
        child.stdin.once('end', () => { running--; child.emit('close', 0) })
        return child
      },
    })
    const first = { subtype: 'get_usage', skip_behaviors: true }
    assert.deepEqual(requests, behavior === 'ignore' ? [first] : [first, { subtype: 'get_usage' }])
    assert.deepEqual(result, {
      ...(behavior !== 'ignore' && { legacy: true }),
      ...(behavior === 'reject both' ? { refused: true } : { sample: controlSample(limits, at) }),
    })
  })
}

test('no limits, a refusal and an unknown request are distinct, with no error details retained', async () => {
  assert.deepEqual(await fixture(response({ ...success, response: { rate_limits_available: false } })).run(), { noLimits: true })
  for (const [error, expected] of [
    ['Unknown control request subtype: get_usage', { unsupported: true }],
    ['Unknown request type', { unsupported: true }],
    ['Control request subtype not implemented', { unsupported: true }],
    ['get_usage is not supported', { unsupported: true }],
    ['Unknown error while sending the request', { refused: true }],
    ['Unsupported region for this request', { refused: true }],
    ['Unsupported request', { refused: true }],
    ['Unknown subtype', { refused: true }],
    ['No limits available for private@example.invalid', { noLimits: true }],
    ['Request refused', { refused: true }],
  ] as const) {
    const cli = fixture(response({ subtype: 'error', request_id: 'usage', error }))
    assert.deepEqual(await cli.run(), expected)
  }
})

test('wrong replies, malformed or oversized output and silence never hang the reader', async () => {
  for (const output of ['', 'malformed\n', 'x'.repeat(262145), response({ ...success, request_id: 'other' })]) {
    const cli = fixture(output)
    assert.deepEqual(await cli.run(), {})
    assert.deepEqual(cli.signals, ['SIGKILL'])
  }
  assert.deepEqual(await fixture(response(success), 1).run(), { sample: controlSample(limits, at) })
})

function waitingCli(platform = 'linux') {
  const events: string[] = []
  const logs: string[] = []
  const child = () => Object.assign(new EventEmitter(), {
    pid: 42, stdin: new PassThrough(), stdout: new PassThrough(),
    kill: (signal: string) => events.push(signal),
  })
  const cli = child()
  const run = () => requestClaudeUsage({
    env, cwd: 'home', platform, now: () => Date.parse(at), log: (line: string) => logs.push(line),
    spawnImpl(file: string) {
      if (platform !== 'win32' || file === 'cmd.exe') return cli
      const missing = child()
      queueMicrotask(() => missing.emit('error', Object.assign(new Error(), { code: 'ENOENT' })))
      return missing
    },
    killTree: async (pid: number, state: { alive: () => boolean }) => {
      events.push(`tree ${pid} ${state.alive()}`)
    },
  } as any)
  return { cli, run, logs, events }
}

test('an option retry has only the time left from the first command', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const first = waitingCli()
  const second = waitingCli()
  const children = [first.cli, second.cli]
  const result = requestClaudeUsage({ env, cwd: 'home', platform: 'linux', spawnImpl: () => children.shift()! })
  t.mock.timers.tick(120_000)
  first.cli.stdout.write(response({ subtype: 'error', request_id: 'usage', error: 'Unknown option skip_behaviors' }))
  first.cli.emit('close', 1)
  await tick()
  assert.equal(children.length, 0)
  t.mock.timers.tick(59_999)
  assert.deepEqual(second.events, [])
  t.mock.timers.tick(1)
  assert.deepEqual(second.events, ['SIGKILL'])
  assert.deepEqual(await result, { legacy: true })
})

test('the answer counts before close, even just before the three minute deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const { cli, run, events, logs } = waitingCli()
  let answer: unknown
  const done = run().then(value => { answer = value })
  t.mock.timers.tick(179_999)
  cli.stdout.write(response(success))
  await tick()
  assert.deepEqual(events, [])
  assert.deepEqual(answer, { sample: controlSample(limits, at) })
  assert.ok(cli.stdin.writableEnded)
  t.mock.timers.tick(1)
  assert.deepEqual(events, ['SIGKILL'], 'a slow close cannot extend the deadline')
  cli.emit('close', 1)
  await done
  assert.deepEqual(logs, [])
})

for (const platform of ['linux', 'win32']) test('a silent probe has exactly three minutes and one safe timeout line on ' + platform, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const { run, events, logs } = waitingCli(platform)
  const result = run()
  await tick()
  t.mock.timers.tick(179_999)
  assert.deepEqual(events, [])
  assert.deepEqual(logs, [])
  t.mock.timers.tick(1)
  await tick()
  assert.deepEqual(events, platform === 'win32' ? ['tree 42 true', 'SIGKILL'] : ['SIGKILL'])
  assert.deepEqual(await result, {})
  t.mock.timers.tick(180_000)
  assert.deepEqual(logs, ['Claude Code get_usage timed out.'])
})

test('the watcher gets the measured reply while the closing CLI still occupies a probe slot',
  { skip: process.platform === 'win32', timeout: 10_000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'usage-reply-'))
    const heartbeat = setInterval(() => {}, 100)
    t.after(() => {
      clearInterval(heartbeat)
      rmSync(dir, { recursive: true, force: true })
    })
    writeFileSync(join(dir, 'claude'), `#!${process.execPath}
      import('node:fs').then(fs => {
        process.stdin.once('data', () => process.stdout.write(${JSON.stringify(response(success))}))
        setInterval(() => { if (fs.existsSync('release')) process.exit(1) }, 10)
      })
    `, { mode: 0o700 })
    let closed = false
    let closing: Promise<void> | undefined
    const result = await requestClaudeUsage({
      cwd: dir, env: { HOME: dir, PATH: dir, TMPDIR: dir },
      holdSlot: (pending: Promise<void>) => { closing = pending.then(() => { closed = true }) },
    })
    assert.deepEqual(result, { sample: controlSample(limits, at) })
    assert.ok(closing)
    assert.equal(closed, false)
    writeFileSync(join(dir, 'release'), '')
    await closing
    assert.ok(closed)
  })

for (const missing of ['Node', 'folder', 'valid folder name']) {
  test('a check that cannot start for lack of a ' + missing + ' gives its place back and logs one line', { timeout: 10_000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'usage-start-'))
    const node = process.execPath
    t.after(() => {
      process.execPath = node
      rmSync(dir, { recursive: true, force: true })
    })
    if (missing === 'Node') process.execPath = join(dir, 'missing')
    const logs: string[] = []
    let closing: Promise<unknown> | undefined
    const result = await requestClaudeUsage({
      cwd: missing === 'Node' ? dir : missing === 'folder' ? join(dir, 'missing') : 'bad\0name', env: { PATH: dir },
      holdSlot: (pending: Promise<unknown>) => { closing = pending }, log: (line: string) => logs.push(line),
    })
    assert.deepEqual(result, {})
    assert.deepEqual(logs, ['The Claude Code usage check could not start.'])
    const held = sleep(1000, 'held', { ref: true })
    assert.notEqual(await Promise.race([closing, held]), 'held')
  })
}

test('the supervisor passes the remembered option choice to an older command',
  { skip: process.platform === 'win32', timeout: 10_000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'usage-option-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    writeFileSync(join(dir, 'claude'), `#!${process.execPath}
      process.stdin.once('data', async bytes => {
        const fs = await import('node:fs')
        const { request } = JSON.parse(bytes.toString())
        fs.appendFileSync('requests', JSON.stringify(request) + '\\n')
        process.stdout.write(request.skip_behaviors
          ? ${JSON.stringify(response({ subtype: 'error', request_id: 'usage', error: 'Unknown option skip_behaviors' }))}
          : ${JSON.stringify(response(success))})
      })
    `, { mode: 0o700 })
    const options = { cwd: dir, env: { HOME: dir, PATH: dir, TMPDIR: dir } }
    const first = await requestClaudeUsage(options)
    assert.deepEqual(first, { sample: controlSample(limits, at), legacy: true })
    const next = await requestClaudeUsage({ ...options, skipBehaviors: false })
    assert.deepEqual(next, { sample: controlSample(limits, at) })
    const requests = readFileSync(join(dir, 'requests'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(requests, [
      { subtype: 'get_usage', skip_behaviors: true }, { subtype: 'get_usage' }, { subtype: 'get_usage' },
    ])
  })

for (const signal of ['SIGTERM', 'SIGKILL'] as const) test('a running probe ends when its watcher receives ' + signal,
  { skip: process.platform === 'win32', timeout: 12_000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'usage-exit-'))
    const marker = join(dir, 'started')
    writeFileSync(join(dir, 'claude'), `#!${process.execPath}
      import('node:fs').then(fs => {
        fs.writeFileSync('started', '')
        setTimeout(() => fs.writeFileSync('started', String(process.pid)), 80)
      })
      setTimeout(() => process.exit(), 10_000)
    `, { mode: 0o700 })
    const module = new URL('../lib/claude-usage.mjs', import.meta.url).href
    const parent = spawn(process.execPath, ['--input-type=module', '-e', `
      import { requestClaudeUsage } from ${JSON.stringify(module)}
      setInterval(() => {}, 10_000)
      await requestClaudeUsage({ cwd: process.cwd(), env: process.env })
    `], { cwd: dir, env: { HOME: dir, PATH: dir, TMPDIR: dir }, stdio: ['ignore', 'ignore', 'inherit'] })
    let pid: number | undefined
    const alive = () => {
      try { return !!pid && process.kill(pid, 0) } catch { return false }
    }
    t.after(() => {
      parent.kill()
      if (pid && alive()) process.kill(pid, 'SIGKILL')
      rmSync(dir, { recursive: true, force: true })
    })
    for (let i = 0; i < 250 && !pid; i++) {
      if (existsSync(marker)) pid = Number(readFileSync(marker, 'utf8'))
      if (!pid) await sleep(20)
    }
    assert.ok(alive(), 'the marker names a running probe')
    const exit = once(parent, 'exit')
    parent.kill(signal)
    await exit
    for (let i = 0; i < 100 && alive(); i++) await sleep(20)
    assert.equal(alive(), false)
  })
