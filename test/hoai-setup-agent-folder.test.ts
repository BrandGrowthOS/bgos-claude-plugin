/**
 * `hoai setup` started from the home folder makes the agent a folder of its own and pairs there.
 *
 * A trusted user pasted the app's shorter line (`npx ... hoai setup <CODE> --assistant-id <id>`) into a
 * fresh terminal, which opens in the home folder. Pairing refuses the home folder on purpose (it would
 * make the whole home folder the agent's folder), so all he got was a refusal. The served installers
 * never hit it: they make ~/hoai-agents/<name> and pair inside it. `hoai setup` now does the same, with
 * the same folder rules, so there is no step to get wrong. Any other folder, a filesystem root and
 * --allow-home behave exactly as before.
 *
 * Every path here is fake and every effect is injected (the spawn, mkdir, pin reads), so no real home
 * is touched. The one test that uses a real folder makes it under the OS temp folder.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'

import {
  EXIT_SETUP_FOLDER,
  SETUP_FOLDER_SUFFIX_LIMIT,
  joinDir,
  main,
  parseSetupArgs,
  planSetupFolder,
  resolveSetupAgentFolder,
  runSetup,
  setupFolderSlug,
} from '../bin/hoai-core.mjs'
import { scratchDir } from './helpers/scratch-dirs'

const SCRIPT_DIR = '/nonexistent-plugin-root/bin'
const PAIR_SCRIPT = joinDir(SCRIPT_DIR, 'bgos-pair.mjs')

function scriptedChild(code: number) {
  const child = new EventEmitter()
  setImmediate(() => child.emit('exit', code, null))
  return child
}

type SpawnCall = { file: string; args: string[]; options: Record<string, unknown> }

/** A fresh fake home: a folder made with mkdtemp under the OS temp folder, never a real home. */
function tempHome(): string {
  return scratchDir('hoai-setup-home-')
}

/** True when `path` is `home` itself or inside it. */
function under(home: string, path: string): boolean {
  return path === home || path.startsWith(home + sep) || path.startsWith(home + '/')
}

/** home/hoai-agents/<name>, spelled the way setup spells it (joinDir). */
const agentDir = (home: string, name: string) => joinDir(joinDir(home, 'hoai-agents'), name)

/** Pin a folder under the fake home to an agent, on disk (under the temp home only). */
function pin(home: string, name: string, text: string) {
  const dir = agentDir(home, name)
  assert.ok(under(home, dir), dir)
  mkdirSync(dir, { recursive: true })
  writeFileSync(joinDir(dir, '.bgos-agent-id'), text)
}

/**
 * runSetup with every effect injected and recorded: the pair spawn, the claude spawns, the PATH step and
 * the auto-update setting are fakes. The only real effect is mkdir, and the injected mkdir refuses any
 * path outside the temp home before it touches the disk.
 */
function harness({
  home = tempHome(),
  cwd = undefined as string | undefined,
  platform = 'linux' as NodeJS.Platform,
  mkdirFails = false,
  pairExit = 0,
  agentName = undefined as string | undefined,
} = {}) {
  const order: string[] = []
  const spawns: SpawnCall[] = []
  const mkdirs: string[] = []
  const prints: string[] = []
  const errs: string[] = []
  const run = (pairArgs: string[]) =>
    runSetup(pairArgs, {
      platform,
      env: {},
      home,
      cwd: cwd ?? home,
      agentName,
      scriptDir: SCRIPT_DIR,
      mkdirImpl: (path: string) => {
        assert.ok(under(home, path), `mkdir outside the temp home: ${path}`)
        order.push('mkdir')
        mkdirs.push(path)
        if (mkdirFails) throw new Error('EACCES: permission denied')
        return mkdirSync(path, { recursive: true })
      },
      spawnImpl: ((file: string, args: readonly string[], options: Record<string, unknown>) => {
        order.push('pair')
        spawns.push({ file, args: [...args], options: { ...options } })
        return scriptedChild(pairExit)
      }) as never,
      spawnClaudeImpl: (async (args: readonly string[]) => {
        order.push(`claude:${args[1]}`)
        return 0
      }) as never,
      ensureAutoUpdateImpl: (() => ({ changed: false })) as never,
      installCliImpl: (async () => {
        order.push('install-cli')
        return { ok: true }
      }) as never,
      print: (line: string) => {
        prints.push(line)
      },
      writeErr: (text: string) => {
        errs.push(text)
        return true
      },
    })
  return { home, run, order, spawns, mkdirs, prints, errs }
}

test('EXIT_SETUP_FOLDER is pinned: a wrapper tells a folder refusal from every other hoai exit', () => {
  assert.equal(EXIT_SETUP_FOLDER, 12)
})

// -- the folder name, exactly as the served installer's folder_slug makes it ------------------------

test('setupFolderSlug: the installer folder_slug output for the names its own parity guard uses', () => {
  // Expected values were produced by running hoai-install.sh's folder_slug in bash on these names.
  const cases: Array<[string, string]> = [
    ['Agent-L', 'agent-l'],
    ['Mini B', 'mini-b'],
    ['  Agent-A  ', 'agent-a'],
    ['a__b--c', 'a-b-c'],
    ['UPPER Case.Name', 'upper-case-name'],
    ['\u00c9mile the 2nd', 'mile-the-2nd'],
    ['!!!', ''],
    ['!' + 'a'.repeat(70), 'a'.repeat(64)],
    ['-' + 'b'.repeat(63) + '-c', 'b'.repeat(63)],
    // LC_ALL=C tr lowers ASCII only. The Kelvin sign lowers to a plain k in JavaScript, not in the script.
    ['Kelvin \u212a', 'kelvin'],
  ]
  for (const [name, slug] of cases) assert.equal(setupFolderSlug(name), slug, JSON.stringify(name))
})

// -- argument handling -------------------------------------------------------------------------------

test('parseSetupArgs: --agent-name is taken for the folder and never passed on to pairing', () => {
  assert.deepEqual(parseSetupArgs(['BGOS-EKAG-AG', '--assistant-id', '1313', '--agent-name', 'Agent-L']), {
    ok: true,
    code: 'BGOS-EKAG-AG',
    pairArgs: ['BGOS-EKAG-AG', '--assistant-id', '1313'],
    agentName: 'Agent-L',
  })
  assert.deepEqual(parseSetupArgs(['BGOS-EKAG-AG', '--agent-name=Mini B', '--backend', 'http://x']), {
    ok: true,
    code: 'BGOS-EKAG-AG',
    pairArgs: ['BGOS-EKAG-AG', '--backend', 'http://x'],
    agentName: 'Mini B',
  })
})

test('parseSetupArgs: --agent-name with no name after it is refused, as the installer refuses it', () => {
  for (const argv of [
    ['BGOS-EKAG-AG', '--agent-name'],
    ['BGOS-EKAG-AG', '--agent-name', '--assistant-id', '5'],
    ['BGOS-EKAG-AG', '--agent-name='],
  ]) {
    const parsed = parseSetupArgs(argv)
    assert.equal(parsed.ok, false, JSON.stringify(argv))
    assert.match(parsed.ok ? '' : parsed.reason, /--agent-name needs/)
  }
})

// -- from the home folder ----------------------------------------------------------------------------

test('from home: makes ~/hoai-agents/agent-<id> before anything else and pairs inside it', async () => {
  const h = harness()
  const dir = agentDir(h.home, 'agent-1313')
  const code = await h.run(['BGOS-EKAG-AG', '--assistant-id', '1313'])
  assert.equal(code, 0)
  assert.deepEqual(h.mkdirs, [dir])
  assert.ok(existsSync(dir))
  assert.deepEqual(h.order, ['mkdir', 'claude:marketplace', 'claude:install', 'install-cli', 'pair'])
  assert.equal(h.spawns.length, 1)
  assert.equal(h.spawns[0]!.file, process.execPath)
  assert.deepEqual(h.spawns[0]!.args, [PAIR_SCRIPT, 'BGOS-EKAG-AG', '--assistant-id', '1313'])
  assert.equal(h.spawns[0]!.options.cwd, dir)
  assert.equal(h.spawns[0]!.options.shell, false)
  const text = h.prints.join('\n')
  assert.match(text, /home folder/)
  assert.ok(text.includes(dir))
  assert.ok(h.prints.includes('[hoai]   cd ~/hoai-agents/agent-1313 && hoai'))
  // The start line is the last thing setup says once pairing is done: the terminal is still in home.
  assert.equal(h.prints.at(-1), '[hoai]   cd ~/hoai-agents/agent-1313 && hoai')
  assert.equal(h.errs.length, 0)
})

test('from home: --agent-name names the folder and is not passed to pairing', async () => {
  const h = harness({ agentName: 'Agent-L' })
  const code = await h.run(['BGOS-EKAG-AG', '--assistant-id', '1313'])
  assert.equal(code, 0)
  assert.deepEqual(h.mkdirs, [agentDir(h.home, 'agent-l')])
  assert.equal(h.spawns[0]!.options.cwd, agentDir(h.home, 'agent-l'))
  assert.ok(!h.spawns[0]!.args.includes('--agent-name'))
  assert.ok(h.prints.includes('[hoai]   cd ~/hoai-agents/agent-l && hoai'))
})

test('from home: a name that leaves no slug falls back to agent-<id>, and no id to my-agent', async () => {
  const named = harness({ agentName: '!!!' })
  await named.run(['BGOS-EKAG-AG', '--assistant-id', '1313'])
  assert.deepEqual(named.mkdirs, [agentDir(named.home, 'agent-1313')])
  const bare = harness()
  await bare.run(['BGOS-EKAG-AG'])
  assert.deepEqual(bare.mkdirs, [agentDir(bare.home, 'my-agent')])
  assert.equal(bare.spawns[0]!.options.cwd, agentDir(bare.home, 'my-agent'))
})

test('from home: a folder pinned to another agent is left alone and the next free name is taken', async () => {
  const h = harness()
  pin(h.home, 'agent-1313', '999\n')
  // Any text in a pin counts as taken, as in the installer, not only a number.
  pin(h.home, 'agent-1313-2', 'not-a-number')
  const code = await h.run(['BGOS-EKAG-AG', '--assistant-id', '1313'])
  assert.equal(code, 0)
  assert.deepEqual(h.mkdirs, [agentDir(h.home, 'agent-1313-3')])
  assert.equal(h.spawns[0]!.options.cwd, agentDir(h.home, 'agent-1313-3'))
  assert.ok(h.prints.includes('[hoai]   cd ~/hoai-agents/agent-1313-3 && hoai'))
})

test('from home: with no id every pinned folder is stepped past', async () => {
  const h = harness()
  pin(h.home, 'my-agent', '5\n')
  await h.run(['BGOS-EKAG-AG'])
  assert.deepEqual(h.mkdirs, [agentDir(h.home, 'my-agent-2')])
})

test('from home: a folder pinned to THIS agent is reused (a re-run pairs in place)', async () => {
  const h = harness()
  pin(h.home, 'agent-1313', ' 1313 \n')
  const code = await h.run(['BGOS-EKAG-AG', '--assistant-id', '1313'])
  assert.equal(code, 0)
  assert.equal(h.spawns[0]!.options.cwd, agentDir(h.home, 'agent-1313'))
  assert.match(h.prints.join('\n'), /already there/)
})

test('from home: every name up to the limit pinned to others is refused before anything runs', async () => {
  const h = harness()
  pin(h.home, 'agent-1313', '7')
  for (let n = 2; n <= SETUP_FOLDER_SUFFIX_LIMIT; n++) pin(h.home, `agent-1313-${n}`, '7')
  const code = await h.run(['BGOS-EKAG-AG', '--assistant-id', '1313'])
  assert.equal(code, EXIT_SETUP_FOLDER)
  assert.deepEqual(h.order, [])
  const err = h.errs.join('')
  assert.match(err, new RegExp(`agent-1313 to agent-1313-${SETUP_FOLDER_SUFFIX_LIMIT}`))
  assert.match(err, /--agent-name/)
  assert.match(err, /NOT spent/)
})

test('from home: the last name, -SETUP_FOLDER_SUFFIX_LIMIT, is still taken when every name before it is pinned', async () => {
  // The review of #480: the refusal test pins every name, so a loop that
  // stops one short (n < limit) refused it too and survived. Here the last
  // name is free, so only a loop that reaches it takes it.
  const h = harness()
  pin(h.home, 'agent-1313', '7')
  for (let n = 2; n < SETUP_FOLDER_SUFFIX_LIMIT; n++) pin(h.home, `agent-1313-${n}`, '7')
  const last = `agent-1313-${SETUP_FOLDER_SUFFIX_LIMIT}`
  const code = await h.run(['BGOS-EKAG-AG', '--assistant-id', '1313'])
  assert.equal(code, 0)
  assert.deepEqual(h.mkdirs, [agentDir(h.home, last)])
  assert.equal(h.spawns[0]!.options.cwd, agentDir(h.home, last))
})

test('from home: a folder that cannot be made stops setup with nothing installed or paired', async () => {
  const h = harness({ mkdirFails: true })
  const code = await h.run(['BGOS-EKAG-AG', '--assistant-id', '1313'])
  assert.equal(code, EXIT_SETUP_FOLDER)
  assert.deepEqual(h.order, ['mkdir'])
  assert.equal(h.spawns.length, 0)
  assert.ok(!existsSync(joinDir(h.home, 'hoai-agents')), 'nothing was written')
  const err = h.errs.join('')
  assert.ok(err.includes(agentDir(h.home, 'agent-1313')))
  assert.match(err, /EACCES/)
  assert.match(err, /NOT spent/)
})

test('from home: an --assistant-id that is not a number never becomes a folder name', async () => {
  for (const id of ['../../etc', 'a b', '13x']) {
    const h = harness()
    const code = await h.run(['BGOS-EKAG-AG', '--assistant-id', id])
    assert.equal(code, EXIT_SETUP_FOLDER, id)
    assert.deepEqual(h.order, [], id)
    assert.match(h.errs.join(''), /--assistant-id must be a number/)
    assert.ok(!existsSync(joinDir(h.home, 'hoai-agents')), id)
  }
})

test('from home: the home test is pairing own classifyPairCwd (a trailing slash is still home)', async () => {
  const h = harness()
  const h2 = harness({ home: h.home, cwd: h.home + '/' })
  await h2.run(['BGOS-EKAG-AG', '--assistant-id', '1313'])
  assert.deepEqual(h2.mkdirs, [agentDir(h.home, 'agent-1313')])
})

test('from home on Windows: two start lines for PowerShell, never &&', async () => {
  const h = harness({ platform: 'win32' })
  const code = await h.run(['BGOS-EKAG-AG', '--assistant-id', '1313'])
  assert.equal(code, 0)
  assert.deepEqual(h.mkdirs, [agentDir(h.home, 'agent-1313')])
  assert.equal(h.spawns[0]!.options.cwd, agentDir(h.home, 'agent-1313'))
  const start = h.prints.indexOf('[hoai]   cd ~\\hoai-agents\\agent-1313')
  assert.notEqual(start, -1)
  assert.equal(h.prints[start + 1], '[hoai]   hoai.cmd')
  assert.match(h.prints.join('\n'), /PowerShell/)
  assert.deepEqual(h.prints.slice(-2), ['[hoai]   cd ~\\hoai-agents\\agent-1313', '[hoai]   hoai.cmd'])
  assert.ok(!h.prints.join('\n').includes('&&'))
})

test('Windows paths: a case-folded home is home, and the folder is joined with backslashes', async () => {
  // Pure: no disk is touched (the pin reader is a stub and nothing is made), so a Windows path string is safe here.
  const plan = await planSetupFolder({
    pairArgs: ['BGOS-EKAG-AG', '--assistant-id', '1313'],
    cwd: 'c:\\users\\USER\\',
    home: 'C:\\Users\\user',
    platform: 'win32',
    readFile: () => null,
  })
  assert.deepEqual(plan, { kind: 'agent-folder', dir: 'C:\\Users\\user\\hoai-agents\\agent-1313', name: 'agent-1313' })
  const taken = resolveSetupAgentFolder({
    home: 'C:\\Users\\user',
    assistantId: '1313',
    readFile: (path: string) => (path === 'C:\\Users\\user\\hoai-agents\\agent-1313\\.bgos-agent-id' ? '8\r\n' : null),
  })
  assert.deepEqual(taken, { ok: true, dir: 'C:\\Users\\user\\hoai-agents\\agent-1313-2', name: 'agent-1313-2', base: 'agent-1313' })
})

test('from home: a pairing that fails does not repeat the start line after it', async () => {
  const h = harness({ pairExit: 2 })
  const code = await h.run(['BGOS-EKAG-AG', '--assistant-id', '1313'])
  assert.equal(code, 2)
  assert.notEqual(h.prints.at(-1), '[hoai]   cd ~/hoai-agents/agent-1313 && hoai')
})

test('from a home reached through a link: still home, and the folder is made through it', async () => {
  const root = tempHome()
  const realHome = join(root, 'real-home')
  mkdirSync(realHome)
  const linkedHome = join(root, 'linked-home')
  symlinkSync(realHome, linkedHome, process.platform === 'win32' ? 'junction' : 'dir')
  pin(linkedHome, 'agent-1313', '42\n')
  // The terminal reports the real path, the home setting the linked one: pairing's guard treats both as home.
  const h = harness({ home: linkedHome, cwd: realpathSync(realHome), platform: process.platform })
  const code = await h.run(['BGOS-EKAG-AG', '--assistant-id', '1313'])
  assert.equal(code, 0)
  assert.equal(h.spawns[0]!.options.cwd, agentDir(linkedHome, 'agent-1313-2'))
  assert.ok(existsSync(join(realHome, 'hoai-agents', 'agent-1313-2')))
})

// -- every other folder is exactly as before ---------------------------------------------------------

for (const [label, inHome] of [
  ['an agent folder', ['hoai-agents', 'agent-a']],
  ['a project folder', ['work']],
] as const) {
  test(`from ${label}: nothing is made and pairing runs where it was started`, async () => {
    const home = tempHome()
    const h = harness({ home, cwd: join(home, ...inHome), agentName: 'Agent-L' })
    const code = await h.run(['BGOS-EKAG-AG', '--assistant-id', '1313'])
    assert.equal(code, 0)
    assert.deepEqual(h.mkdirs, [])
    assert.deepEqual(h.order, ['claude:marketplace', 'claude:install', 'install-cli', 'pair'])
    assert.deepEqual(h.spawns[0]!.args, [PAIR_SCRIPT, 'BGOS-EKAG-AG', '--assistant-id', '1313'])
    assert.ok(!('cwd' in h.spawns[0]!.options), 'no cwd: the child inherits the terminal folder')
    assert.ok(!h.prints.join('\n').includes('hoai-agents'))
  })
}

test('from a filesystem root: nothing is made, pairing runs there and refuses it itself as before', async () => {
  const h = harness({ cwd: '/' })
  const code = await h.run(['BGOS-EKAG-AG', '--assistant-id', '1313'])
  assert.equal(code, 0)
  assert.deepEqual(h.mkdirs, [])
  assert.ok(!('cwd' in h.spawns[0]!.options))
})

test('from home with --allow-home: the old behaviour, pairing runs in home', async () => {
  const h = harness({ agentName: 'Agent-L' })
  const code = await h.run(['BGOS-EKAG-AG', '--assistant-id', '1313', '--allow-home'])
  assert.equal(code, 0)
  assert.deepEqual(h.mkdirs, [])
  assert.deepEqual(h.spawns[0]!.args, [PAIR_SCRIPT, 'BGOS-EKAG-AG', '--assistant-id', '1313', '--allow-home'])
  assert.ok(!('cwd' in h.spawns[0]!.options))
})

test('from home with a flag pairing does not know: no folder is made, pairing reports the flag', async () => {
  const h = harness()
  await h.run(['BGOS-EKAG-AG', '--assistant-id', '1313', '--bogus'])
  assert.deepEqual(h.mkdirs, [])
  assert.ok(!('cwd' in h.spawns[0]!.options))
})

// -- main hands setup the terminal folder and the name ----------------------------------------------

test('main: setup gets the terminal folder, the agent name, and the pair argv without --agent-name', async () => {
  const home = tempHome()
  const calls: Array<{ pairArgs: string[]; opts: Record<string, unknown> }> = []
  const code = await main(['setup', 'BGOS-EKAG-AG', '--assistant-id', '1313', '--agent-name', 'Agent-L'], {
    cwd: home,
    home,
    platform: 'linux',
    env: {},
    scriptDir: SCRIPT_DIR,
    // A spawn that refuses to run anything: setup itself is the stub below.
    spawnImpl: (() => {
      throw new Error('main must not spawn in this test')
    }) as never,
    runSetupImpl: (async (pairArgs: string[], opts: Record<string, unknown>) => {
      calls.push({ pairArgs, opts })
      return 0
    }) as never,
  } as never)
  assert.equal(code, 0)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0]!.pairArgs, ['BGOS-EKAG-AG', '--assistant-id', '1313'])
  assert.equal(calls[0]!.opts.cwd, home)
  assert.equal(calls[0]!.opts.agentName, 'Agent-L')
  assert.equal(calls[0]!.opts.home, home)
})
