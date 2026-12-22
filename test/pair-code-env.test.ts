/**
 * The one time pair code from the environment (HOAI_CODE), so it is never on a command line.
 *
 * The one click install from the HOAI site hands the code to the plugin in HOAI_CODE in the environment
 * of the process it starts. bgos-pair and `hoai setup` (and `hoai pair`) take the code from there when no
 * code argument is given. A code argument works exactly as before, and wins when both are given, with
 * one line that says so. With neither, the message is today's. The code never reaches a log line, an
 * error message, a child's argv or a file, and HOAI_CODE is taken out of the environment of every child.
 * `hoai setup` hands the code it read on to the pairing child on that child's standard input.
 *
 * Every effect here is injected (fetch, the claude CLI, the PATH step, spawn) and every folder is a
 * scratch folder. test/pair-code-env.process.test.ts runs the real scripts as real processes.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'

import { main as pairMain, PAIR_EXIT_CODES, PLUGIN_VERSION } from '../bin/bgos-pair.mjs'
import { joinDir, main as hoaiMain, runSetup } from '../bin/hoai-core.mjs'
import { readFirstLine } from '../lib/pair-code-env.mjs'
import { scratchDir } from './helpers/scratch-dirs'

const ENV_CODE = 'BGOS-ENVC-7Q'
const ARG_CODE = 'BGOS-ARGV-3P'
const BACKEND = 'https://pair.test'
const API = 'https://pair.test/api/v1'
const SCRIPT_DIR = '/nonexistent-plugin-root/bin'
const PAIR_SCRIPT = joinDir(SCRIPT_DIR, 'bgos-pair.mjs')

// -- shared fakes ---------------------------------------------------------------------------------

/** A backend that pairs only the code it was told to expect, and records every exchanged code. */
function backend(goodCodes: string[]) {
  const exchanged: string[] = []
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (url === `${API}/integrations/pair-exchange`) {
      const body = JSON.parse(String(init?.body ?? '{}'))
      exchanged.push(body.code)
      if (!goodCodes.includes(body.code)) return Response.json({ message: 'Invalid pair code' }, { status: 400 })
      return Response.json({ pairing_token: 'fresh_token', pairing_id: 284, user_id: 'user_owner' }, { status: 201 })
    }
    if (url === `${API}/integrations/me`) {
      return Response.json({ assistants: [{ assistant_id: 1175, agent_route: 'claude', name: 'Env Test' }] })
    }
    return Response.json({})
  }
  return { fetchImpl, exchanged }
}

/** An installed hoai older than this plugin, so pairing runs `claude plugin update` (a child with an env). */
function writeOldInstall(home: string) {
  const configDir = join(home, '.claude')
  mkdirSync(join(configDir, 'plugins'), { recursive: true })
  writeFileSync(
    join(configDir, 'plugins', 'installed_plugins.json'),
    JSON.stringify({
      version: 2,
      plugins: { 'hoai@hoai': [{ scope: 'user', version: '0.31.0', installPath: join(configDir, 'plugins', 'cache', 'hoai', 'hoai', '0.31.0') }] },
    }),
  )
}

/** Every console line printed while `fn` runs. */
async function printed<T>(fn: () => Promise<T>): Promise<{ result: T, text: string }> {
  const lines: string[] = []
  const saved = { log: console.log, error: console.error, warn: console.warn, info: console.info }
  const keep = (...values: unknown[]) => { lines.push(values.map(String).join(' ')) }
  console.log = keep
  console.error = keep
  console.warn = keep
  console.info = keep
  try {
    const result = await fn()
    return { result, text: lines.join('\n') }
  } finally {
    Object.assign(console, saved)
  }
}

/** The text of every file under `dir`, so a test can say no file holds the code. */
function filesHolding(dir: string, needle: string): string[] {
  const found: string[] = []
  const walk = (path: string) => {
    for (const name of readdirSync(path)) {
      const full = join(path, name)
      const info = statSync(full)
      if (info.isDirectory()) walk(full)
      else if (readFileSync(full, 'utf8').includes(needle)) found.push(full)
    }
  }
  walk(dir)
  return found
}

/**
 * Everything written to process.stdout and process.stderr while `fn` runs, console lines included,
 * so a test can say a text was printed nowhere at all. Each write still goes through: the test
 * runner reports on the same stdout, and a swallowed write could be one of its own.
 */
async function written<T>(fn: () => Promise<T>): Promise<{ result: T, all: string }> {
  const chunks: string[] = []
  const saved = { out: process.stdout.write, err: process.stderr.write }
  const tee = (stream: NodeJS.WriteStream, original: typeof process.stdout.write) =>
    ((chunk: unknown, ...rest: unknown[]) => {
      chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'))
      return (original as (...args: unknown[]) => boolean).call(stream, chunk, ...rest)
    }) as typeof process.stdout.write
  process.stdout.write = tee(process.stdout, saved.out)
  process.stderr.write = tee(process.stderr, saved.err)
  try {
    const result = await fn()
    return { result, all: chunks.join('') }
  } finally {
    process.stdout.write = saved.out
    process.stderr.write = saved.err
  }
}

/** A pairing run with every child recorded: the claude CLI and the PATH step. `atHome` runs it in the home folder itself. */
async function pairRun(argv: string[], env: Record<string, string>, opts: { stdin?: Readable, goodCodes?: string[], atHome?: boolean } = {}) {
  const home = scratchDir('pair-code-env-')
  const folder = join(home, 'hoai-agents', 'env-test')
  mkdirSync(folder, { recursive: true })
  writeOldInstall(home)
  const server = backend(opts.goodCodes ?? [ENV_CODE, ARG_CODE])
  const claudeCalls: Array<{ args: string[], env: Record<string, string | undefined> }> = []
  const cliEnvs: Array<Record<string, string | undefined>> = []
  const { result: code, text } = await printed(() => pairMain(argv, {
    env,
    home,
    cwd: opts.atHome ? home : folder,
    fetchImpl: server.fetchImpl,
    isInteractive: () => true,
    bindTimeoutMs: 2_000,
    claudeRunner: async (args: string[], runOpts: { env: Record<string, string | undefined> }) => {
      claudeCalls.push({ args: [...args], env: { ...runOpts.env } })
      return { code: 1, stdout: '', stderr: 'not now' }
    },
    installCliImpl: async (cliOpts: Record<string, unknown>) => {
      cliEnvs.push({ ...(cliOpts.env as Record<string, string | undefined>) })
      return { ok: true, binDir: join(home, '.local', 'bin') }
    },
    ...(opts.stdin ? { stdin: opts.stdin } : {}),
  } as never))
  return { code, text, home, folder, exchanged: server.exchanged, claudeCalls, cliEnvs }
}

function assertNoChildHolds(code: string, run: { claudeCalls: Array<{ args: string[], env: Record<string, string | undefined> }>, cliEnvs: Array<Record<string, string | undefined>> }) {
  assert.ok(run.claudeCalls.length > 0, 'the claude CLI child ran, so its argv and env were seen')
  assert.ok(run.cliEnvs.length > 0, 'the PATH step ran, so its env was seen')
  for (const call of run.claudeCalls) {
    assert.ok(!call.args.some((arg) => arg.includes(code)), `a claude child argv holds the code: ${call.args.join(' ')}`)
    assert.ok(!('HOAI_CODE' in call.env), 'a claude child was given HOAI_CODE')
    assert.ok(!Object.values(call.env).some((value) => String(value ?? '').includes(code)), 'a claude child env holds the code')
  }
  for (const env of run.cliEnvs) {
    assert.ok(!('HOAI_CODE' in env), 'the PATH step was given HOAI_CODE')
    assert.ok(!Object.values(env).some((value) => String(value ?? '').includes(code)), 'the PATH step env holds the code')
  }
}

// -- bgos-pair ------------------------------------------------------------------------------------

test('bgos-pair: with the code only in HOAI_CODE it pairs, and no log line, child or file holds the code', async () => {
  const run = await pairRun(['--assistant-id', '1175', '--backend', BACKEND], { HOAI_CODE: ENV_CODE })
  assert.equal(run.code, PAIR_EXIT_CODES.DONE, run.text)
  assert.deepEqual(run.exchanged, [ENV_CODE])
  const credentials = JSON.parse(readFileSync(join(run.home, '.bgos-agent', 'credentials-1175.json'), 'utf8'))
  assert.equal(credentials.assistantId, 1175)
  assert.ok(!run.text.includes(ENV_CODE), 'a log line holds the code')
  assertNoChildHolds(ENV_CODE, run)
  assert.deepEqual(filesHolding(run.home, ENV_CODE), [], 'a file holds the code')
})

test('bgos-pair: a code argument pairs exactly as before, and no HOAI_CODE line is printed', async () => {
  const run = await pairRun([ARG_CODE, '--assistant-id', '1175', '--backend', BACKEND], {})
  assert.equal(run.code, PAIR_EXIT_CODES.DONE, run.text)
  assert.deepEqual(run.exchanged, [ARG_CODE])
  assert.ok(!run.text.includes('HOAI_CODE'), run.text)
})

test('bgos-pair: with both, the argument wins, one line says so, and the HOAI_CODE code goes nowhere', async () => {
  const run = await pairRun([ARG_CODE, '--assistant-id', '1175', '--backend', BACKEND], { HOAI_CODE: ENV_CODE })
  assert.equal(run.code, PAIR_EXIT_CODES.DONE, run.text)
  assert.deepEqual(run.exchanged, [ARG_CODE])
  const notes = run.text.split('\n').filter((line) => line.includes('HOAI_CODE'))
  assert.equal(notes.length, 1, run.text)
  assert.match(notes[0], /argument/)
  assert.ok(!run.text.includes(ENV_CODE), 'the HOAI_CODE code was printed')
  assertNoChildHolds(ENV_CODE, run)
  assert.deepEqual(filesHolding(run.home, ENV_CODE), [])
})

test('bgos-pair: with neither, nothing is exchanged and the message is the plain missing code one', async () => {
  const run = await pairRun(['--assistant-id', '1175', '--backend', BACKEND], {})
  assert.equal(run.code, PAIR_EXIT_CODES.UNEXPECTED_ERROR)
  assert.deepEqual(run.exchanged, [])
  assert.equal(run.text, '[bgos-pair] missing pair code')
})

test('bgos-pair: HOAI_CODE that holds no pair code is refused by name, and its text is never printed', async () => {
  const junk = 'not a code JUNKWORD'
  const run = await pairRun(['--assistant-id', '1175', '--backend', BACKEND], { HOAI_CODE: junk })
  assert.equal(run.code, PAIR_EXIT_CODES.UNEXPECTED_ERROR)
  assert.deepEqual(run.exchanged, [])
  assert.match(run.text, /HOAI_CODE/)
  assert.ok(!run.text.includes('JUNKWORD'), run.text)
})

test('bgos-pair --code-stdin: the code a parent hands over on standard input pairs, and is never printed', async () => {
  const run = await pairRun(['--code-stdin', '--assistant-id', '1175', '--backend', BACKEND], {}, { stdin: Readable.from([`${ENV_CODE}\n`]) })
  assert.equal(run.code, PAIR_EXIT_CODES.DONE, run.text)
  assert.deepEqual(run.exchanged, [ENV_CODE])
  assert.ok(!run.text.includes(ENV_CODE))
  assertNoChildHolds(ENV_CODE, run)
})

test('bgos-pair --code-stdin: nothing on standard input is a plain refusal before anything is exchanged', async () => {
  const run = await pairRun(['--code-stdin', '--assistant-id', '1175', '--backend', BACKEND], {}, { stdin: Readable.from(['']) })
  assert.equal(run.code, PAIR_EXIT_CODES.UNEXPECTED_ERROR)
  assert.deepEqual(run.exchanged, [])
  assert.match(run.text, /standard input/)
})

test('bgos-pair --code-stdin: text on standard input that is not a code is refused, and none of it is printed anywhere', async () => {
  const junk = 'junk-line NOTACODEWORD'
  const { result: run, all } = await written(() => pairRun(
    ['--code-stdin', '--assistant-id', '1175', '--backend', BACKEND],
    {},
    { stdin: Readable.from([`${junk}\nSECONDLINEWORD\n`]) },
  ))
  assert.equal(run.code, PAIR_EXIT_CODES.UNEXPECTED_ERROR)
  assert.deepEqual(run.exchanged, [])
  assert.equal(run.text, '[bgos-pair] what arrived on standard input (--code-stdin) is not a pair code')
  for (const word of ['junk-line', 'NOTACODEWORD', 'SECONDLINEWORD']) {
    assert.ok(!run.text.includes(word), `a log line holds what came on stdin: ${run.text}`)
    assert.ok(!all.includes(word), 'what came on stdin was written to stdout or stderr')
  }
  assert.ok(all.includes('Usage:'), 'the usage was still printed after the refusal')
})

test('bgos-pair --code-stdin: a blank first line is skipped and the code on the next line pairs; blank lines only are a plain refusal', async () => {
  const run = await pairRun(['--code-stdin', '--assistant-id', '1175', '--backend', BACKEND], {}, { stdin: Readable.from(['\n', `   \n${ENV_CODE}\n`]) })
  assert.equal(run.code, PAIR_EXIT_CODES.DONE, run.text)
  assert.deepEqual(run.exchanged, [ENV_CODE])
  assert.ok(!run.text.includes(ENV_CODE), run.text)
  const blank = await pairRun(['--code-stdin', '--assistant-id', '1175', '--backend', BACKEND], {}, { stdin: Readable.from(['\n', ' \t \n']) })
  assert.equal(blank.code, PAIR_EXIT_CODES.UNEXPECTED_ERROR)
  assert.deepEqual(blank.exchanged, [])
  assert.equal(blank.text, '[bgos-pair] no pair code arrived on standard input (--code-stdin)')
})

test('readFirstLine lets go of the stream once it has its line, and not before; a stream with no unref reads the same', async () => {
  const held = () => new Readable({ read() {} }) // never ends, as a pipe whose parent keeps it open
  const stream = held() as Readable & { unref: () => void }
  let released = 0
  stream.unref = () => { released++ }
  const line = readFirstLine(stream, 20_000)
  stream.push('\n')
  await new Promise((done) => setImmediate(done))
  assert.equal(released, 0, 'let go while it was still waiting for the code')
  stream.push(`${ENV_CODE}\n`)
  assert.equal(await line, ENV_CODE)
  assert.equal(released, 1, 'the stream still holds the process open after the code was read')

  const plain = held()
  const plainLine = readFirstLine(plain, 20_000)
  plain.push(`${ENV_CODE}\n`)
  assert.equal(await plainLine, ENV_CODE)
})

test('bgos-pair in the home folder: the code from HOAI_CODE or standard input never lands in the refusal or its rerun line', async () => {
  for (const [label, argv, env, stdin] of [
    ['HOAI_CODE', ['--assistant-id', '1175', '--backend', BACKEND], { HOAI_CODE: ENV_CODE }, undefined],
    ['--code-stdin', ['--code-stdin', '--assistant-id', '1175', '--backend', BACKEND], {}, `${ENV_CODE}\n`],
  ] as const) {
    const { result: run, all } = await written(() => pairRun([...argv], { ...env }, { atHome: true, ...(stdin ? { stdin: Readable.from([stdin]) } : {}) }))
    assert.equal(run.code, PAIR_EXIT_CODES.UNSAFE_FOLDER, `${label}: ${run.text}`)
    assert.deepEqual(run.exchanged, [], `${label}: nothing is exchanged from the home folder`)
    const rerun = run.text.split('\n').filter((line) => line.includes('--assistant-id 1175'))
    assert.ok(rerun.length > 0, `${label}: the refusal hands back a rerun line: ${run.text}`)
    for (const line of rerun) assert.ok(!line.includes('--code-stdin'), `${label}: the rerun line would wait for a line: ${line}`)
    assert.ok(!run.text.includes(ENV_CODE), `${label}: the refusal holds the code: ${run.text}`)
    assert.ok(!all.includes(ENV_CODE), `${label}: the code was written to stdout or stderr`)
    assert.match(run.text, /the code is not shown in that line: set HOAI_CODE to it for the command, or add it to the line\./, `${label}: ${run.text}`)
    assert.deepEqual(filesHolding(run.home, ENV_CODE), [], `${label}: a file holds the code`)
  }
})

test('bgos-pair: with the code only in HOAI_CODE, exactly one line says it came from HOAI_CODE, and that line never holds the code', async () => {
  const run = await pairRun(['--assistant-id', '1175', '--backend', BACKEND], { HOAI_CODE: ENV_CODE })
  assert.equal(run.code, PAIR_EXIT_CODES.DONE, run.text)
  const notes = run.text.split('\n').filter((line) => line.includes('HOAI_CODE'))
  assert.deepEqual(notes, ['[bgos-pair] using the pair code from HOAI_CODE.'], run.text)
  // Handed over on standard input, the code came from a parent: the parent says where it came from.
  const piped = await pairRun(['--code-stdin', '--assistant-id', '1175', '--backend', BACKEND], {}, { stdin: Readable.from([`${ENV_CODE}\n`]) })
  assert.equal(piped.code, PAIR_EXIT_CODES.DONE, piped.text)
  assert.ok(!piped.text.includes('HOAI_CODE'), piped.text)
})

// -- hoai setup and hoai pair ---------------------------------------------------------------------

/** A spawned child: records what was written to its stdin, exits with `exitCode`. */
function fakeChild(exitCode = 0) {
  const chunks: string[] = []
  const child = new EventEmitter() as EventEmitter & { stdin: Writable }
  child.stdin = new Writable({
    write(chunk, _encoding, done) {
      chunks.push(String(chunk))
      done()
    },
  })
  setImmediate(() => child.emit('exit', exitCode, null))
  return { child, input: () => chunks.join('') }
}

type Spawned = { file: string, args: string[], options: Record<string, unknown>, input: () => string }

/** `hoai <argv>` through the real main and the real runSetup, every child and print recorded. */
async function hoaiRun(argv: string[], env: Record<string, string>) {
  const home = scratchDir('hoai-code-env-home-')
  const cwd = scratchDir('hoai-code-env-cwd-')
  const spawned: Spawned[] = []
  const claudeCalls: Array<{ args: string[], env: Record<string, string | undefined> }> = []
  const cliEnvs: Array<Record<string, string | undefined>> = []
  const prints: string[] = []
  const spawnImpl = ((file: string, args: readonly string[], options: Record<string, unknown>) => {
    const { child, input } = fakeChild(0)
    spawned.push({ file, args: [...args], options: { ...options }, input })
    return child
  }) as never
  const { result: code, text } = await printed(() => hoaiMain(argv, {
    env,
    home,
    cwd,
    platform: 'linux',
    scriptDir: SCRIPT_DIR,
    spawnImpl,
    runSetupImpl: ((pairArgs: string[], setupOpts: Record<string, unknown>) => runSetup(pairArgs, {
      ...setupOpts,
      spawnClaudeImpl: (async (args: readonly string[], claudeOpts: { env: Record<string, string | undefined> }) => {
        claudeCalls.push({ args: [...args], env: { ...claudeOpts.env } })
        return 0
      }) as never,
      ensureAutoUpdateImpl: (() => ({ changed: false })) as never,
      installCliImpl: (async (cliOpts: Record<string, unknown>) => {
        cliEnvs.push({ ...(cliOpts.env as Record<string, string | undefined>) })
        return { ok: true }
      }) as never,
      print: (line: string) => { prints.push(line) },
      writeErr: (line: string) => { prints.push(line); return true },
    } as never)) as never,
  } as never))
  return { code, text: [text, ...prints].join('\n'), spawned, claudeCalls, cliEnvs }
}

/** The env a spawned child gets: its own when given, else this process's. */
const childEnv = (spawn: Spawned) => (spawn.options.env as Record<string, string | undefined> | undefined) ?? process.env

test('hoai setup: with the code only in HOAI_CODE, pairing gets it on stdin, never in an argv, env or print', async () => {
  const run = await hoaiRun(['setup', '--assistant-id', '1175'], { HOAI_CODE: ENV_CODE })
  assert.equal(run.code, 0, run.text)
  const pair = run.spawned.find((spawn) => spawn.args[0] === PAIR_SCRIPT)
  assert.ok(pair, `the pairing child was started: ${JSON.stringify(run.spawned)}`)
  assert.equal(pair.input().trim(), ENV_CODE, 'the code reached the pairing child on its stdin')
  for (const spawn of run.spawned) {
    assert.ok(!spawn.args.some((arg) => arg.includes(ENV_CODE)), `a child argv holds the code: ${spawn.args.join(' ')}`)
    assert.ok(!('HOAI_CODE' in childEnv(spawn)), 'a child was given HOAI_CODE')
  }
  assert.ok(pair.args.includes('--assistant-id') && pair.args.includes('1175'), 'the other pair flags still reach pairing')
  assertNoChildHolds(ENV_CODE, run)
  assert.ok(!run.text.includes(ENV_CODE), 'a print holds the code')
})

test('hoai setup: a code argument reaches pairing exactly as before, argv and options unchanged', async () => {
  const run = await hoaiRun(['setup', ARG_CODE, '--assistant-id', '1175'], {})
  assert.equal(run.code, 0, run.text)
  const pair = run.spawned.find((spawn) => spawn.args[0] === PAIR_SCRIPT)
  assert.ok(pair)
  assert.deepEqual(pair.args, [PAIR_SCRIPT, ARG_CODE, '--assistant-id', '1175'])
  assert.deepEqual(pair.options, { stdio: 'inherit', shell: false })
  assert.equal(pair.input(), '')
  assert.ok(!run.text.includes('HOAI_CODE'), run.text)
})

test('hoai setup: with both, the argument wins, one line says so, and the HOAI_CODE code goes nowhere', async () => {
  const run = await hoaiRun(['setup', ARG_CODE, '--assistant-id', '1175'], { HOAI_CODE: ENV_CODE })
  assert.equal(run.code, 0, run.text)
  const pair = run.spawned.find((spawn) => spawn.args[0] === PAIR_SCRIPT)
  assert.ok(pair)
  assert.deepEqual(pair.args, [PAIR_SCRIPT, ARG_CODE, '--assistant-id', '1175'])
  assert.ok(!pair.input().includes(ENV_CODE))
  for (const spawn of run.spawned) assert.ok(!('HOAI_CODE' in childEnv(spawn)))
  const notes = run.text.split('\n').filter((line) => line.includes('HOAI_CODE'))
  assert.equal(notes.length, 1, run.text)
  assert.match(notes[0], /argument/)
  assert.ok(!run.text.includes(ENV_CODE))
  assertNoChildHolds(ENV_CODE, run)
})

test('hoai setup: a code typed after the other flags wins over HOAI_CODE, and the line says what was really sent', async () => {
  for (const [label, argv, passedOn] of [
    ['after --assistant-id', ['--assistant-id', '1175', ARG_CODE], ['--assistant-id', '1175', ARG_CODE]],
    ['between flags', ['--assistant-id', '1175', ARG_CODE, '--agent-name', 'Zeus'], ['--assistant-id', '1175', ARG_CODE]],
  ] as const) {
    // A HOAI_CODE that holds no code changes nothing: it is not the one used.
    for (const envCode of [ENV_CODE, 'junk-line JUNKWORD']) {
      const run = await hoaiRun(['setup', ...argv], { HOAI_CODE: envCode })
      assert.equal(run.code, 0, `${label}: ${run.text}`)
      const pair = run.spawned.find((spawn) => spawn.args[0] === PAIR_SCRIPT)
      assert.ok(pair, `${label}: the pairing child was started`)
      assert.deepEqual(pair.args, [PAIR_SCRIPT, ...passedOn], label)
      assert.equal(pair.input(), '', `${label}: the code in HOAI_CODE was handed over although it is not used`)
      const notes = run.text.split('\n').filter((line) => line.includes('HOAI_CODE'))
      assert.deepEqual(notes, ['[hoai] a pair code was given as an argument and in HOAI_CODE; using the argument.'], `${label}: ${run.text}`)
      assert.ok(!run.text.includes(envCode), `${label}: ${run.text}`)
      // What the line says is what pairing sends: the same argv and input, given to the real pairing.
      const paired = await pairRun([...pair.args.slice(1), '--backend', BACKEND], {}, { stdin: Readable.from([pair.input()]) })
      assert.deepEqual(paired.exchanged, [ARG_CODE], `${label}: ${paired.text}`)
    }
  }
})

test('hoai setup: a value of another flag is never taken for a typed code', async () => {
  const run = await hoaiRun(['setup', '--backend', BACKEND, '--assistant-id', '1175'], { HOAI_CODE: ENV_CODE })
  assert.equal(run.code, 0, run.text)
  const pair = run.spawned.find((spawn) => spawn.args[0] === PAIR_SCRIPT)
  assert.ok(pair)
  assert.equal(pair.input().trim(), ENV_CODE)
  assert.ok(run.text.includes('[hoai] using the pair code from HOAI_CODE.'), run.text)
})

test('hoai setup: with neither, the plain message and exit 2, and nothing runs', async () => {
  const run = await hoaiRun(['setup', '--assistant-id', '1175'], {})
  assert.equal(run.code, 2)
  assert.equal(run.spawned.length, 0)
  assert.equal(run.text, '[hoai] hoai setup needs the one time pair code from the app, e.g. hoai setup BGOS-7F3A-2K')
})

/** Nothing of setup ran: no child, no claude step, no PATH step. */
function assertNothingRan(run: { spawned: Spawned[], claudeCalls: unknown[], cliEnvs: unknown[] }, label: string) {
  assert.deepEqual(run.spawned.map((spawn) => spawn.args), [], `${label}: a child was started`)
  assert.equal(run.claudeCalls.length, 0, `${label}: a claude install step ran`)
  assert.equal(run.cliEnvs.length, 0, `${label}: the PATH step ran`)
}

test('hoai setup: a HOAI_CODE of only spaces counts as none, and nothing is installed', async () => {
  const run = await hoaiRun(['setup', '--assistant-id', '1175'], { HOAI_CODE: '  \t ' })
  assert.equal(run.code, 2)
  assertNothingRan(run, 'spaces')
  assert.equal(run.text, '[hoai] hoai setup needs the one time pair code from the app, e.g. hoai setup BGOS-7F3A-2K')
})

test('hoai setup and hoai pair: a HOAI_CODE that holds no pair code is refused by name before any step runs, and never shown', async () => {
  for (const [argv, exit] of [[['setup', '--assistant-id', '1175'], 2], [['pair', '--assistant-id', '1175'], 1]] as const) {
    const run = await hoaiRun([...argv], { HOAI_CODE: 'junk-line JUNKWORD' })
    assert.equal(run.code, exit, `${argv[0]}: ${run.text}`)
    assertNothingRan(run, argv[0])
    assert.equal(run.text, '[hoai] HOAI_CODE does not hold a pair code', `${argv[0]}: ${run.text}`)
    assert.ok(!run.text.includes('JUNKWORD') && !run.text.includes('junk-line'), run.text)
  }
})

test('hoai setup --help with HOAI_CODE set prints the help and installs nothing', async () => {
  for (const argv of [['setup', '--help'], ['setup', '-h'], ['setup', '--assistant-id', '1175', '--help']]) {
    const { result: run, all } = await written(() => hoaiRun(argv, { HOAI_CODE: ENV_CODE }))
    assert.equal(run.code, 0, `${argv.join(' ')}: ${run.text}`)
    assertNothingRan(run, argv.join(' '))
    assert.match(all, /Usage:/, `${argv.join(' ')}: the help was not printed`)
    assert.ok(!all.includes(ENV_CODE) && !run.text.includes(ENV_CODE), 'the code was printed')
  }
})

test('hoai pair: with the code only in HOAI_CODE, the pairing child gets it on stdin and in no argv or env', async () => {
  const run = await hoaiRun(['pair', '--assistant-id', '1175'], { HOAI_CODE: ENV_CODE })
  assert.equal(run.code, 0, run.text)
  assert.equal(run.spawned.length, 1)
  const [pair] = run.spawned
  assert.equal(pair.args[0], PAIR_SCRIPT)
  assert.equal(pair.input().trim(), ENV_CODE)
  assert.ok(!pair.args.some((arg) => arg.includes(ENV_CODE)))
  assert.ok(!('HOAI_CODE' in childEnv(pair)))
  assert.ok(!run.text.includes(ENV_CODE))
})

test('hoai setup and hoai pair: with the code only in HOAI_CODE, exactly one line says it came from HOAI_CODE, never with the code', async () => {
  for (const argv of [['setup', '--assistant-id', '1175'], ['pair', '--assistant-id', '1175']]) {
    const run = await hoaiRun(argv, { HOAI_CODE: ENV_CODE })
    assert.equal(run.code, 0, run.text)
    const notes = run.text.split('\n').filter((line) => line.includes('HOAI_CODE'))
    assert.deepEqual(notes, ['[hoai] using the pair code from HOAI_CODE.'], `${argv[0]}: ${run.text}`)
    assert.ok(!run.text.includes(ENV_CODE), `${argv[0]}: ${run.text}`)
  }
  // A typed code: no such line, as before.
  for (const argv of [['setup', ARG_CODE, '--assistant-id', '1175'], ['pair', ARG_CODE, '--assistant-id', '1175']]) {
    const run = await hoaiRun(argv, {})
    assert.ok(!run.text.includes('HOAI_CODE'), `${argv[0]}: ${run.text}`)
  }
})

// -- what package.json tells the installers -------------------------------------------------------

/**
 * The HOAI installers ask npm for `pairCodeFromEnv` of the plugin they are about to run. Only when npm
 * prints exactly `true` do they hand the code over in HOAI_CODE and leave it off the command line. So
 * the field and the reading belong together: the field without the reading is a setup with no code.
 */
const PACKAGE = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  bin: Record<string, string>
  pairCodeFromEnv?: unknown
}

test('package.json declares pairCodeFromEnv as the boolean true, never as text', () => {
  assert.equal(typeof PACKAGE.pairCodeFromEnv, 'boolean', `pairCodeFromEnv is ${JSON.stringify(PACKAGE.pairCodeFromEnv)}: the installers take only a real true`)
  assert.equal(PACKAGE.pairCodeFromEnv, true)
})

test('what pairCodeFromEnv says is true of hoai-pair: it pairs with the code only in HOAI_CODE and no code argument', async () => {
  assert.equal(PACKAGE.bin['hoai-pair'], './bin/bgos-pair.mjs', 'hoai-pair is the script this test runs')
  const run = await pairRun(['--assistant-id', '1175', '--backend', BACKEND], { HOAI_CODE: ENV_CODE })
  assert.deepEqual(run.exchanged, [ENV_CODE], `pairCodeFromEnv is declared, but hoai-pair did not use the code in HOAI_CODE: ${run.text}`)
  assert.equal(run.code, PAIR_EXIT_CODES.DONE, run.text)
})

test('what pairCodeFromEnv says is true of hoai setup: it pairs with the code only in HOAI_CODE and no code argument', async () => {
  assert.equal(PACKAGE.bin.hoai, './bin/hoai-core.mjs', 'hoai is the script this test runs')
  const run = await hoaiRun(['setup', '--assistant-id', '1175'], { HOAI_CODE: ENV_CODE })
  assert.equal(run.code, 0, `pairCodeFromEnv is declared, but hoai setup did not take the code in HOAI_CODE: ${run.text}`)
  const pair = run.spawned.find((spawn) => spawn.args[0] === PAIR_SCRIPT)
  assert.ok(pair, `the pairing child was started: ${JSON.stringify(run.spawned)}`)
  // What setup handed its pairing child, given to the real pairing: the code gets all the way through.
  const paired = await pairRun([...pair.args.slice(1), '--backend', BACKEND], {}, { stdin: Readable.from([pair.input()]) })
  assert.deepEqual(paired.exchanged, [ENV_CODE], `pairCodeFromEnv is declared, but the code in HOAI_CODE did not reach pairing: ${paired.text}`)
  assert.equal(paired.code, PAIR_EXIT_CODES.DONE, paired.text)
})

test('hoai pair: a code argument is passed on exactly as before', async () => {
  const run = await hoaiRun(['pair', ARG_CODE, '--assistant-id', '1175'], {})
  assert.equal(run.code, 0, run.text)
  assert.deepEqual(run.spawned.map((spawn) => spawn.args), [[PAIR_SCRIPT, ARG_CODE, '--assistant-id', '1175']])
  assert.deepEqual(run.spawned[0].options, { stdio: 'inherit', shell: false })
})

test('the installed plugin version in these fixtures is older than this plugin', () => {
  // writeOldInstall relies on it: an install that is already current runs no claude child to spy on.
  assert.notEqual(PLUGIN_VERSION, '0.31.0')
})
