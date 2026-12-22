/**
 * HOAI_CODE taken out of the LIVE process environment, on every platform, Windows included.
 *
 * The other HOAI_CODE tests hand bgos-pair and hoai an env object, and the real process tests skip on
 * Windows, so none of them would notice on Windows if takePairCodeFromEnv stopped deleting HOAI_CODE
 * from process.env itself. That delete is what keeps the code from every child started with no env
 * option, since such a child inherits process.env.
 *
 * Each case runs in its own node process, started with a small known environment that holds the code
 * in HOAI_CODE (never on a command line). The case takes the code the way the product does, then
 * starts a real child with no env option and asks it which of its variables hold the code.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { scratchDir } from './helpers/scratch-dirs'

const CODE = 'BGOS-LIVE-2H'
/** What PowerShell says of a file only this account can open. */
const PRIVATE_ACL = { ownerSid: 'S-1-5-21-1', userSid: 'S-1-5-21-1', protected: true, entries: [{ sid: 'S-1-5-21-1', type: 'Allow', rights: 2032127 }] }
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const url = (...parts: string[]) => pathToFileURL(join(repoRoot, ...parts)).href

/** Only what node needs to start a child on each platform, plus HOAI_CODE and a scratch home. */
function liveEnv(home: string): Record<string, string> {
  const wanted = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'COMSPEC', 'PATHEXT'])
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (wanted.has(name.toUpperCase()) && value !== undefined) env[name] = value
  }
  return { ...env, HOME: home, USERPROFILE: home, HOAI_CODE: CODE }
}

/**
 * The probe's shared head: `childNames()` starts a real child with NO env option and returns the
 * names of its environment variables that are HOAI_CODE (in any case) or hold the code. A probe
 * prints one RESULT line of JSON; the code itself is never printed.
 */
const PROBE_HEAD = [
  "import { spawnSync } from 'node:child_process'",
  `const CODE = ${JSON.stringify(CODE)}`,
  'const GRANDCHILD = ' + JSON.stringify(
    `const names = Object.entries(process.env).filter(([k, v]) => k.toUpperCase() === 'HOAI_CODE' || String(v).includes(${JSON.stringify(CODE)})).map(([k]) => k); process.stdout.write(JSON.stringify(names))`,
  ),
  'const childNames = () => JSON.parse(spawnSync(process.execPath, ["-e", GRANDCHILD], { encoding: "utf8" }).stdout || "null")',
  "const named = (env) => Object.entries(env ?? {}).filter(([k, v]) => k.toUpperCase() === 'HOAI_CODE' || String(v).includes(CODE)).map(([k]) => k)",
  "const done = (value) => process.stdout.write('\\nRESULT ' + JSON.stringify(value) + '\\n')",
].join('\n')

function probe(body: string, home: string): { result: any, out: string } {
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', `${PROBE_HEAD}\n${body}`], {
    encoding: 'utf8',
    env: liveEnv(home),
    cwd: home,
    timeout: 60_000,
  })
  const out = `${run.stdout ?? ''}${run.stderr ?? ''}`
  const line = (run.stdout ?? '').split(/\r?\n/).find((text) => text.startsWith('RESULT '))
  assert.ok(line, `the probe printed no RESULT (exit ${run.status}): ${out}`)
  return { result: JSON.parse(line.slice('RESULT '.length)), out }
}

test('takePairCodeFromEnv(process.env) deletes HOAI_CODE from the live environment, so a child started with no env option never gets the code', () => {
  const home = scratchDir('pair-code-live-lib-')
  const { result, out } = probe([
    `const { takePairCodeFromEnv } = await import(${JSON.stringify(url('lib', 'pair-code-env.mjs'))})`,
    'const before = childNames()',
    'const taken = takePairCodeFromEnv(process.env)',
    'done({ before, read: taken.code === CODE, returnedLive: taken.env === process.env, liveHolds: named(process.env), after: childNames() })',
  ].join('\n'), home)
  assert.deepEqual(result.before, ['HOAI_CODE'], 'control: before the take, a child does inherit the code')
  assert.equal(result.read, true, 'the code was read')
  assert.equal(result.returnedLive, true, 'the live environment itself is what every child gets')
  assert.deepEqual(result.liveHolds, [], 'HOAI_CODE is still in the live environment')
  assert.deepEqual(result.after, [], 'a child started with no env option still gets the code')
  assert.ok(!out.includes(CODE), out)
})

test('bgos-pair main with no env option: the live environment holds no HOAI_CODE when its first child starts', () => {
  const home = scratchDir('pair-code-live-pair-')
  const folder = join(home, 'hoai-agents', 'live-test')
  mkdirSync(join(home, '.claude', 'plugins'), { recursive: true })
  mkdirSync(folder, { recursive: true })
  // An older hoai installed, so pairing runs `claude plugin update`, a child started with the env.
  writeFileSync(
    join(home, '.claude', 'plugins', 'installed_plugins.json'),
    JSON.stringify({
      version: 2,
      plugins: { 'hoai@hoai': [{ scope: 'user', version: '0.31.0', installPath: join(home, '.claude', 'plugins', 'cache', 'hoai', 'hoai', '0.31.0') }] },
    }),
  )
  const { result, out } = probe([
    `const { main } = await import(${JSON.stringify(url('bin', 'bgos-pair.mjs'))})`,
    'const exchanged = []',
    'const seen = []',
    'const fetchImpl = async (input, init) => {',
    '  const where = String(input)',
    "  if (where.endsWith('/integrations/pair-exchange')) {",
    "    exchanged.push(JSON.parse(String(init?.body ?? '{}')).code === CODE)",
    "    return Response.json({ pairing_token: 'fresh_token', pairing_id: 284, user_id: 'user_owner' }, { status: 201 })",
    '  }',
    "  if (where.endsWith('/integrations/me')) return Response.json({ assistants: [{ assistant_id: 1175, agent_route: 'claude', name: 'Live Test' }] })",
    '  return Response.json({})',
    '}',
    // The access list checks of the agent's key file. On Windows each one is a real PowerShell, which
    // takes seconds to start, and they are the first children of a pairing. Here a fake answers at
    // once, on every platform, and looks at what that PowerShell would have been given.
    `const { createWindowsVaultSecurity } = await import(${JSON.stringify(url('lib', 'vault-host.mjs'))})`,
    `const PRIVATE_ACL = ${JSON.stringify(JSON.stringify(PRIVATE_ACL))}`,
    'const execFileImpl = (file, _args, options, answer) => {',
    "  const first = !seen.some((step) => step.step === 'access list')",
    "  seen.push({ step: 'access list', file, given: named(options.env), live: first ? childNames() : named(process.env) })",
    "  setImmediate(() => answer(null, String(options.env.HOAI_VAULT_ACL_PATH).split('\\n').map(() => PRIVATE_ACL).join('\\r\\n')))",
    '}',
    `const exit = await main(['--assistant-id', '1175', '--backend', 'https://pair.test'], {`,
    '  vaultSecurity: (leftMs) => createWindowsVaultSecurity({ execFileImpl, timeoutMs: leftMs }),',
    `  home: ${JSON.stringify(home)},`,
    `  cwd: ${JSON.stringify(folder)},`,
    '  fetchImpl,',
    '  isInteractive: () => true,',
    '  bindTimeoutMs: 2_000,',
    "  claudeRunner: async (args, opts) => { seen.push({ step: 'claude', given: named(opts.env), live: childNames() }); return { code: 1, stdout: '', stderr: 'not now' } },",
    `  installCliImpl: async (opts) => { seen.push({ step: 'path', given: named(opts.env), live: childNames() }); return { ok: true, binDir: ${JSON.stringify(join(home, '.local', 'bin'))} } },`,
    '})',
    'done({ exit, exchanged, seen, liveHolds: named(process.env) })',
  ].join('\n'), home)
  assert.equal(result.exit, 0, out)
  assert.deepEqual(result.exchanged, [true], 'the code from HOAI_CODE was the one exchanged')
  assert.equal(result.seen[0]?.step, 'access list', `the first child is the access list check, answered by the fake: ${out}`)
  assert.equal(result.seen[0].file, 'powershell.exe', 'the fake stands where PowerShell would start')
  assert.ok(result.seen.some((step: { step: string }) => step.step === 'claude'), `the claude child step ran: ${out}`)
  assert.ok(result.seen.some((step: { step: string }) => step.step === 'path'), `the PATH step ran: ${out}`)
  for (const step of result.seen) {
    assert.deepEqual(step.given, [], `${step.step}: the env handed to the child holds the code`)
    assert.deepEqual(step.live, [], `${step.step}: a child started with no env option gets the code`)
  }
  assert.deepEqual(result.liveHolds, [])
  assert.ok(!out.includes(CODE), out)
})

test('hoai main with no env option: pair and setup start every child with no HOAI_CODE in the live environment', () => {
  const home = scratchDir('pair-code-live-hoai-')
  const { result, out } = probe([
    "import { EventEmitter } from 'node:events'",
    "import { Writable } from 'node:stream'",
    `const { main } = await import(${JSON.stringify(url('bin', 'hoai-core.mjs'))})`,
    'const seen = []',
    'const spawnImpl = (file, args, options) => {',
    "  let input = ''",
    "  seen.push({ step: 'spawn', given: named(options?.env ?? process.env), live: childNames(), stdinFlag: args.includes('--code-stdin') })",
    '  const child = new EventEmitter()',
    '  child.stdin = new Writable({ write(chunk, _encoding, next) { input += String(chunk); next() } })',
    "  child.stdin.on('finish', () => { seen.at(-1).stdinIsCode = input.trim() === CODE })",
    "  setImmediate(() => child.emit('exit', 0, null))",
    '  return child',
    '}',
    `const common = { home: ${JSON.stringify(home)}, cwd: ${JSON.stringify(home)}, scriptDir: '/nonexistent-plugin-root/bin', spawnImpl }`,
    "const pairExit = await main(['pair', '--assistant-id', '1175'], common)",
    // HOAI_CODE is gone after the first main: put it back for setup, as a fresh process would have it.
    'process.env.HOAI_CODE = CODE',
    "const setupExit = await main(['setup', '--assistant-id', '1175'], { ...common, runSetupImpl: (pairArgs, opts) => { seen.push({ step: 'setup', given: named(opts.env), live: childNames(), stdinFlag: pairArgs.includes('--code-stdin'), stdinIsCode: opts.codeInput === CODE }); return 0 } })",
    'done({ pairExit, setupExit, seen, liveHolds: named(process.env) })',
  ].join('\n'), home)
  assert.equal(result.pairExit, 0, out)
  assert.equal(result.setupExit, 0, out)
  assert.deepEqual(result.seen.map((step: { step: string }) => step.step), ['spawn', 'setup'], out)
  for (const step of result.seen) {
    assert.deepEqual(step.given, [], `${step.step}: the env handed on holds the code`)
    assert.deepEqual(step.live, [], `${step.step}: a child started with no env option gets the code`)
    assert.equal(step.stdinFlag, true, `${step.step}: pairing is told to read the code from its stdin`)
    assert.equal(step.stdinIsCode, true, `${step.step}: the code is handed over on stdin`)
  }
  assert.deepEqual(result.liveHolds, [])
  assert.ok(!out.includes(CODE), out)
})
