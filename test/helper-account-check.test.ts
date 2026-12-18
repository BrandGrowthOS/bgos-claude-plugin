/**
 * RESTARTFIX8, the review's finding 2: lib/helper-account-launch.mjs checkAccountStart. A saved login
 * that is there is not yet one that a start can use: the launcher carries the owner's rules
 * (settings.json, CLAUDE.md), the plugin's registration and the conversation to it at every start of
 * its claude, and refuses the start when one of them cannot be carried. The Helper's Restart asks
 * first, before it ends anything, and what it asks has to be exactly what the launcher will do.
 *
 * So every case here runs on a real disk in a scratch home, twice: the check, which may change nothing,
 * and then the launcher's own step (applyHelperAccount), which has to say the same.
 *
 * Run: npx tsx --test test/helper-account-check.test.ts
 */

import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs, { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'

import { accountTranscriptPath, applyHelperAccount, checkAccountStart, onOtherDisks } from '../lib/helper-account-launch.mjs'
import { proveStartRecord } from '../lib/agent-restart.mjs'
import { buildLaunchRecipe } from '../lib/agent-inventory.mjs'
import { buildRestartNotice, parseRestartNotice, restartNoticeText } from '../lib/restart-notice.mjs'
import { buildStartRecord } from '../lib/start-record.mjs'
import { nodeFs } from '../lib/watcher-bundle.mjs'
import { sessionTranscriptPath, superviseClaude } from '../bin/hoai-core.mjs'

const POSIX = process.platform !== 'win32'
/** To root every file can be read and every folder written, whatever its rights say. */
const RIGHTS_COUNT = POSIX && process.getuid?.() !== 0
const ID = '41'

function write(file: string, content: string) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

/** Every file, folder and link below a folder, with what it holds: what a check may not change. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    const entry = lstatSync(path)
    if (entry.isSymbolicLink()) out[path] = `link ${readlinkSync(path)}`
    else if (entry.isDirectory()) Object.assign(out, { [path]: 'folder' }, snapshot(path))
    else out[path] = `${entry.ino} ${entry.mtimeMs} ${textOf(path)}`
  }
  return out
}

function textOf(path: string) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return 'cannot be read'
  }
}

type Machine = ReturnType<typeof machine>

/** A home with one saved login, chosen for agent 41, whose launcher runs on the computer's own login. */
function machine(t: TestContext, over: { chosen?: 'agent' | 'computer' | 'own'; transition?: object } = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'acct-check-')))
  const a = randomUUID()
  const login = join(home, '.bgos-agent', 'helper-accounts', a)
  t.after(() => {
    // A test may have taken the right to write there away.
    for (const dir of [login, home]) if (existsSync(dir)) chmodSync(dir, 0o700)
    rmSync(home, { recursive: true, force: true })
  })
  mkdirSync(login, { recursive: true, mode: 0o700 })
  const choice = over.chosen === 'own' ? null : a
  const targets = over.chosen === 'computer' ? { computer: { choice } } : { [ID]: { pairingId: 13, choice, ...over.transition } }
  write(join(dirname(login), 'registry.json'), JSON.stringify({ version: 1, machineId: 'machine-12345', pairingId: 23, backendUrl: 'http://127.0.0.1:1', ownerUserId: 'owner', accounts: [{ id: a, label: 'Account A' }], targets }))
  write(join(home, '.bgos-agent', 'watcher', 'credentials.json'), JSON.stringify({ machineId: 'machine-12345', pairingId: 23, backendUrl: 'http://127.0.0.1:1' }))
  write(join(home, '.bgos-agent', `credentials-${ID}.json`), JSON.stringify({ assistantId: Number(ID), userId: 'owner', pairingId: 13, backendUrl: 'http://127.0.0.1:1' }))
  const own = join(home, '.claude')
  const cwd = join(home, 'work')
  const sessionId = randomUUID()
  const plugin = join(own, 'plugins', 'cache', 'hoai', 'hoai', '0.92.38')
  write(join(own, 'settings.json'), JSON.stringify({ permissions: { deny: ['Bash(git push:*)'] }, model: 'opus' }))
  write(join(own, 'CLAUDE.md'), '# Never push to main\n')
  write(join(own, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'hoai@hoai': [{ scope: 'user', version: '0.92.38', installPath: plugin }] } }))
  write(join(plugin, 'bin', 'hoai-core.mjs'), '')
  write(sessionTranscriptPath(home, cwd, sessionId), 'first turn\n')
  mkdirSync(cwd, { recursive: true })
  const ask = { home, cwd, assistantId: ID, sessionId, sessionTranscriptPath, scriptDir: join(plugin, 'bin'), launchEnv: {} }
  return {
    home, own, login, cwd, sessionId, plugin,
    check: (extra: object = {}) => checkAccountStart({ ...ask, env: {}, ...extra } as any),
    /** What the launcher does at its next start (bin/hoai-core.mjs readSelection). */
    start: (env: Record<string, string> = {}, extra: object = {}) => applyHelperAccount({ ...ask, env, ...extra } as any),
    /** The launcher itself (bin/hoai-core.mjs superviseClaude) up to the claude it would start: the Claude folder that one got. */
    launch: async () => {
      write(join(cwd, '.bgos-agent-id'), ID)
      write(join(home, '.bgos-agent', ID, 'session-id'), sessionId)
      const ran: Array<string | null> = []
      await superviseClaude([], {
        platform: 'darwin', home, cwd, scriptDir: join(plugin, 'bin'), env: { BGOS_ASSISTANT_ID: ID }, hasExpect: false,
        probeIdentityFlag: () => null, pidAlive: () => false, pidProcess: () => null, listProcesses: () => [],
        fetchImpl: async () => {
          throw new Error('no network in this test')
        },
        print: () => {}, writeErr: () => {},
        spawnImpl: (_name: string, _args: string[], opts: any) => {
          ran.push(opts.env.CLAUDE_CONFIG_DIR ?? null)
          const child = new EventEmitter()
          setImmediate(() => child.emit('exit', 0, null))
          return child
        },
      } as any)
      assert.equal(ran.length, 1, 'one claude')
      return ran[0]!
    },
  }
}

/** The refusal, with which part it is about and its words. */
function refusal(run: () => unknown, name: string) {
  let err: any = null
  try {
    run()
  } catch (e) {
    err = e
  }
  assert.ok(err, `${name}: it was not refused`)
  return err as Error & { part?: string; words?: string }
}

const REFUSED: Array<[string, (m: Machine) => void, string, (m: Machine) => string]> = [
  ['its CLAUDE.md is a link', (m) => {
    rmSync(join(m.own, 'CLAUDE.md'))
    write(join(m.home, 'dotfiles', 'CLAUDE.md'), '# Never push to main\n')
    symlinkSync(join(m.home, 'dotfiles', 'CLAUDE.md'), join(m.own, 'CLAUDE.md'))
  }, 'login_instructions', (m) => `${join(m.own, 'CLAUDE.md')} is a link or a folder, not a plain file`],
  ['its CLAUDE.md is a folder', (m) => {
    rmSync(join(m.own, 'CLAUDE.md'))
    mkdirSync(join(m.own, 'CLAUDE.md'))
  }, 'login_instructions', (m) => `${join(m.own, 'CLAUDE.md')} is a link or a folder, not a plain file`],
  ['its CLAUDE.md is over 1 MB', (m) => write(join(m.own, 'CLAUDE.md'), 'x'.repeat(1024 * 1024 + 1)), 'login_instructions', (m) => `${join(m.own, 'CLAUDE.md')} is larger than 1 MB`],
  ['its settings.json is broken', (m) => write(join(m.own, 'settings.json'), '{ "permissions": '), 'login_settings', (m) => `${join(m.own, 'settings.json')} cannot be read as settings`],
  ['its settings.json is a list', (m) => write(join(m.own, 'settings.json'), '[]'), 'login_settings', (m) => `${join(m.own, 'settings.json')} cannot be read as settings`],
  ['its settings.json is a link', (m) => {
    rmSync(join(m.own, 'settings.json'))
    write(join(m.home, 'dotfiles', 'settings.json'), '{}')
    symlinkSync(join(m.home, 'dotfiles', 'settings.json'), join(m.own, 'settings.json'))
  }, 'login_settings', (m) => `${join(m.own, 'settings.json')} is a link or a folder, not a plain file`],
  ["the saved login's own settings.json is broken", (m) => write(join(m.login, 'settings.json'), '{ not json'), 'login_files', (m) => `${join(m.login, 'settings.json')} cannot be read`],
  ["the saved login's CLAUDE.md is a folder", (m) => mkdirSync(join(m.login, 'CLAUDE.md')), 'login_files', (m) => `${join(m.login, 'CLAUDE.md')} is a link or a folder, not a plain file`],
  ["the saved login's list of plugins is broken", (m) => write(join(m.login, 'plugins', 'installed_plugins.json'), '{ not json'), 'login_files', (m) => `${join(m.login, 'plugins', 'installed_plugins.json')} cannot be read`],
  ['another conversation sits at its place in the saved login', (m) => write(sessionTranscriptPath(m.home, m.cwd, m.sessionId, m.login), 'somebody else\n'), 'login_conversation', () => 'its conversation cannot be carried over'],
  ['its conversations are kept behind a link', (m) => {
    rmSync(join(m.own, 'projects'), { recursive: true })
    write(sessionTranscriptPath('', m.cwd, m.sessionId, join(m.home, 'elsewhere')), 'first turn\n')
    symlinkSync(join(m.home, 'elsewhere', 'projects'), join(m.own, 'projects'))
  }, 'login_conversation', () => 'its conversation cannot be carried over'],
  // RESTARTFIX9, the review's finding 1: the file Claude Code keeps its account and its projects in. The
  // launcher reads it after the rest, and quit there with the old session already ended.
  ["the saved login's .claude.json is cut short", (m) => write(join(m.login, '.claude.json'), '{ "oauthAccount": { "emailAddress": '), 'login_files', (m) => `${join(m.login, '.claude.json')} cannot be read`],
  ["the saved login's .claude.json is empty", (m) => write(join(m.login, '.claude.json'), ''), 'login_files', (m) => `${join(m.login, '.claude.json')} cannot be read`],
  ["the saved login's .claude.json is a list", (m) => write(join(m.login, '.claude.json'), '[]'), 'login_files', (m) => `${join(m.login, '.claude.json')} cannot be read`],
  ["a file sits where the saved login's list of plugins goes", (m) => {
    rmSync(join(m.login, 'plugins'), { recursive: true, force: true })
    write(join(m.login, 'plugins'), 'x')
  }, 'login_files', (m) => `${join(m.login, 'plugins')} is not a folder`],
  ...(RIGHTS_COUNT
    ? ([
        ['its CLAUDE.md cannot be read', (m) => chmodSync(join(m.own, 'CLAUDE.md'), 0), 'login_instructions', (m) => `${join(m.own, 'CLAUDE.md')} cannot be read`],
        ["the saved login's .claude.json may not be read", (m) => {
          write(join(m.login, '.claude.json'), '{}')
          chmodSync(join(m.login, '.claude.json'), 0)
        }, 'login_files', (m) => `${join(m.login, '.claude.json')} cannot be read`],
        ["the saved login's folder cannot be written", (m) => chmodSync(m.login, 0o500), 'login_files', (m) => `${m.login} cannot be written`],
      ] as Array<[string, (m: Machine) => void, string, (m: Machine) => string]>)
    : []),
]

test('RESTARTFIX8 finding 2: what the next start of a chosen login would refuse is told before, by name, and the check changes nothing', { skip: !POSIX }, (t) => {
  for (const chosen of ['agent', 'computer'] as const) {
    for (const [name, breakIt, part, words] of REFUSED) {
      const m = machine(t, { chosen })
      breakIt(m)
      const before = snapshot(m.home)
      const said = refusal(() => m.check(), name)
      assert.deepEqual([said.part, said.words], [part, words(m)], name)
      assert.deepEqual(snapshot(m.home), before, `${name}: the check changed the disk`)
      // The launcher refuses the same start, with the codes it had.
      assert.match(refusal(() => m.start(), name).message, /^account_(profile_unavailable|session_(unavailable|conflict|invalid))$/, name)
    }
  }
})

test('RESTARTFIX9 finding 1: the launcher itself stops for exactly what the check names, and for nothing else about the login', { skip: !POSIX }, async (t) => {
  // Round 8 held the check to applyHelperAccount, and the launcher read one more file after that. So this
  // runs the launcher, up to the claude it would start.
  for (const [name, breakIt, part, words] of REFUSED) {
    const m = machine(t)
    breakIt(m)
    let said: any = null
    await m.launch().catch((err) => {
      said = err
    })
    assert.ok(said, `${name}: the launcher started its claude`)
    assert.deepEqual([said.part, said.words], [part, words(m)], name)
  }
  const fine = machine(t)
  assert.equal(fine.check(), undefined)
  assert.equal(await fine.launch(), fine.login)
  // The folder it starts in is trusted there, so nothing asks a question nobody can see.
  const config = JSON.parse(readFileSync(join(fine.login, '.claude.json'), 'utf8'))
  assert.equal(config.projects[fine.cwd].hasTrustDialogAccepted, true)
  assert.equal(JSON.parse(readFileSync(join(fine.login, 'settings.json'), 'utf8')).skipDangerousModePermissionPrompt, true)
})

/** `next(n)`: the next n reads of this file show it half written, as while another program writes it. */
function torn(t: TestContext, path: string) {
  const real = fs.readFileSync
  const put = (readFileSync: typeof fs.readFileSync) => {
    Object.assign(fs, { readFileSync })
    syncBuiltinESMExports()
  }
  let left = 0
  put(((file: any, opts: any) => {
    const body = real(file, opts) as any
    if (String(file) !== path || left <= 0) return body
    left -= 1
    return body.slice(0, Math.floor(body.length / 2))
  }) as typeof fs.readFileSync)
  t.after(() => put(real))
  return { next: (times: number) => { left = times }, left: () => left }
}

test('RESTARTFIX9 finding 1: a .claude.json read while it was being written is read again, by the check and by the launcher', { skip: !POSIX }, async (t) => {
  // Every claude on that login writes this file all the time. One half read of it must neither refuse a
  // Restart nor, with the old session ended, stop the launcher.
  const m = machine(t)
  const path = join(m.login, '.claude.json')
  write(path, JSON.stringify({ oauthAccount: { accountUuid: 'x' }, projects: { '/elsewhere': { allowedTools: ['Bash'] } } }))
  const half = torn(t, path)
  half.next(2)
  assert.equal(m.check(), undefined)
  assert.equal(half.left(), 0, 'the case: the check met both half reads')
  half.next(2)
  assert.equal(await m.launch(), m.login)
  assert.equal(half.left(), 0, 'the case: the launcher met both half reads')
  const config = JSON.parse(readFileSync(path, 'utf8'))
  assert.deepEqual([config.oauthAccount, config.projects['/elsewhere']], [{ accountUuid: 'x' }, { allowedTools: ['Bash'] }], 'and nothing in it was lost')
})

test('RESTARTFIX9 finding 1: an agent that goes back to its own login is asked the same, and one that stays there is not', { skip: !POSIX }, (t) => {
  // The launcher reads the .claude.json of the folder it moves to: for the computer's own login that is
  // the one in the home folder. One that does not move reads none.
  // Its settings.json too: nothing is carried to its own login, so nothing mends that one on the way.
  for (const file of ['.claude.json', '.claude/settings.json']) {
    const m = machine(t, { chosen: 'own' })
    write(join(m.home, file), '{ "projects": ')
    const before = snapshot(m.home)
    for (const run of [() => m.check({ previousConfigDir: m.login }), () => m.start({ CLAUDE_CONFIG_DIR: m.login }, { previousConfigDir: m.login })]) {
      const said = refusal(run, `back to its own login, ${file}`)
      assert.deepEqual([said.part, said.words], ['login_files', `${join(m.home, file)} cannot be read`])
    }
    assert.deepEqual(snapshot(m.home), before, 'the damaged file is left as it is')
    assert.equal(m.check({ previousConfigDir: null }), undefined)
    assert.equal(m.start({}, { previousConfigDir: null }), true)
  }
  // The same for one whose saved login is not assigned to it any more: no choice is left to read.
  const unassigned = machine(t)
  write(join(dirname(unassigned.login), 'registry.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(dirname(unassigned.login), 'registry.json'), 'utf8')), targets: {} }))
  write(join(unassigned.home, '.claude.json'), '{ "projects": ')
  for (const run of [() => unassigned.check({ previousConfigDir: unassigned.login }), () => unassigned.start({ CLAUDE_CONFIG_DIR: unassigned.login }, { previousConfigDir: unassigned.login })]) {
    assert.equal(refusal(run, 'not assigned any more').words, `${join(unassigned.home, '.claude.json')} cannot be read`)
  }
  assert.equal(unassigned.check(), undefined)
})

test('RESTARTFIX10 finding 2: back on its own login, a Claude folder that cannot be written is refused, by the check as by the launcher', { skip: !RIGHTS_COUNT }, (t) => {
  // There its .claude.json sits in the home folder, which can be written: only the Claude folder itself
  // cannot, where the launcher marks the agent's folder as trusted (settings.json).
  const m = machine(t, { chosen: 'own' })
  chmodSync(m.own, 0o500)
  try {
    const before = snapshot(m.home)
    for (const [who, run] of [
      ['the check', () => m.check({ previousConfigDir: m.login })],
      ['the launcher', () => m.start({ CLAUDE_CONFIG_DIR: m.login }, { previousConfigDir: m.login })],
    ] as Array<[string, () => unknown]>) {
      const said = refusal(run, who)
      assert.deepEqual([said.part, said.words], ['login_files', `${m.own} cannot be written`], who)
    }
    assert.deepEqual(snapshot(m.home), before, 'nothing was changed')
    // One that stays on its own login moves nowhere, and is asked nothing about it.
    assert.equal(m.check({ previousConfigDir: null }), undefined)
  } finally {
    // The scratch home is removed afterwards, which needs the right to write here back.
    chmodSync(m.own, 0o700)
  }
})

test('RESTARTFIX9 finding 1: that the login is there at all is part of the same one question', { skip: !POSIX }, async (t) => {
  for (const [name, breakIt] of [
    ['its folder is gone', (m) => rmSync(m.login, { recursive: true })],
    ['its settings.json is a link', (m) => symlinkSync(join(m.own, 'settings.json'), join(m.login, 'settings.json'))],
  ] as Array<[string, (m: Machine) => void]>) {
    const m = machine(t)
    breakIt(m)
    const said = refusal(() => m.check(), name)
    assert.deepEqual([said.message, said.part], ['account_profile_unavailable', 'login'], name)
    assert.equal(refusal(() => m.start(), name).part, 'login', name)
    const proof = await prove(m)
    assert.deepEqual(proof.ok ? 'ok' : [proof.failed, proof.base], ['login', false], name)
  }
})

test('finding 2: a login that a start can use passes the check, which changes nothing, and then the start goes through', { skip: !POSIX }, (t) => {
  const cases: Array<[string, (m: Machine) => void]> = [
    ['plain files', () => {}],
    ['a .claude.json that is whole', (m) => write(join(m.login, '.claude.json'), JSON.stringify({ oauthAccount: {}, projects: {} }))],
    ["a list in the login's own settings.json, which the owner's rules replace", (m) => write(join(m.login, 'settings.json'), '[]')],
    ...(RIGHTS_COUNT
      ? ([["a CLAUDE.md in the saved login that may not be read: it is the owner's copy, and is made again", (m) => {
          write(join(m.login, 'CLAUDE.md'), 'old\n')
          chmodSync(join(m.login, 'CLAUDE.md'), 0)
        }]] as Array<[string, (m: Machine) => void]>)
      : []),
    ['no CLAUDE.md and no settings.json', (m) => { rmSync(join(m.own, 'CLAUDE.md')); rmSync(join(m.own, 'settings.json')) }],
    ['a CLAUDE.md of exactly 1 MB', (m) => write(join(m.own, 'CLAUDE.md'), 'x'.repeat(1024 * 1024))],
    ['a usage line that goes along', (m) => {
      write(join(m.own, 'scripts', 'capkeeper-usage-tap.sh'), '#!/bin/sh\n')
      write(join(m.own, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'bash "$HOME/.claude/scripts/capkeeper-usage-tap.sh"' } }))
    }],
    ['no conversation yet', (m) => rmSync(join(m.own, 'projects'), { recursive: true })],
    ['the files were carried before', (m) => void m.start()],
    ['a CLAUDE.md in the saved login alone', (m) => { rmSync(join(m.own, 'CLAUDE.md')); write(join(m.login, 'CLAUDE.md'), 'old\n') }],
  ]
  for (const [name, prepare] of cases) {
    const m = machine(t)
    prepare(m)
    const before = snapshot(m.home)
    assert.equal(m.check(), undefined, name)
    assert.deepEqual(snapshot(m.home), before, `${name}: the check changed the disk`)
    const env: Record<string, string> = {}
    assert.equal(m.start(env), true, name)
    assert.equal(env.CLAUDE_CONFIG_DIR, m.login, name)
  }
  // Control: the start does write, so a check that said nothing of it would be seen above.
  const m = machine(t)
  m.start()
  assert.equal(readFileSync(join(m.login, 'CLAUDE.md'), 'utf8'), '# Never push to main\n')
  assert.equal(existsSync(sessionTranscriptPath(m.home, m.cwd, m.sessionId, m.login)), true)
})

test('finding 2: an agent that runs on its own login carries nothing, so nothing of it is checked', { skip: !POSIX }, (t) => {
  const m = machine(t, { chosen: 'own' })
  write(join(m.own, 'settings.json'), '{ not json')
  assert.equal(m.check(), undefined)
  assert.equal(m.start(), true)
  // The check never touches the environment it is given.
  const env = { CLAUDE_CONFIG_DIR: '/somewhere', HOAI_HELPER_ACCOUNT_RESTART: 'x' }
  machine(t).check({ env })
  assert.deepEqual(env, { CLAUDE_CONFIG_DIR: '/somewhere', HOAI_HELPER_ACCOUNT_RESTART: 'x' })
})

test('finding 2: a saved login is on another disk only when both disk numbers are known and differ', () => {
  // A link cannot reach another disk, so the launcher would stop. A drive that gives no number (0 on
  // some of Windows') says nothing, and then nothing is refused for it.
  assert.equal(onOtherDisks({ dev: 16777230n }, { dev: 16777231n }), true)
  assert.equal(onOtherDisks({ dev: 16777230n }, { dev: 16777230n }), false)
  assert.equal(onOtherDisks({ dev: 9007199254740992n }, { dev: 9007199254740993n }), true, 'numbers a plain number would round')
  for (const unknown of [0n, 0, undefined, null, 16777231]) {
    assert.equal(onOtherDisks({ dev: unknown } as any, { dev: 16777230n }), false, String(unknown))
    assert.equal(onOtherDisks({ dev: 16777230n }, { dev: unknown } as any), false, String(unknown))
  }
})

test('RESTARTFIX8 finding 2: a saved login on another disk is refused before, as the link the launcher makes would fail', { skip: !POSIX }, (t) => {
  // No second disk is needed: for this test the file system says the saved login is on one, and a link
  // to it fails as the system's own would. Everything else is the real disk.
  const m = machine(t)
  const real = { statSync: fs.statSync, linkSync: fs.linkSync }
  const there = (path: unknown) => String(path).startsWith(m.login)
  t.after(() => {
    Object.assign(fs, real)
    syncBuiltinESMExports()
  })
  Object.assign(fs, {
    statSync: (path: string, opts?: any) => {
      const stat: any = real.statSync(path, opts)
      if (stat && there(path)) stat.dev = typeof stat.dev === 'bigint' ? stat.dev + 1n : stat.dev + 1
      return stat
    },
    linkSync: (from: string, to: string) => {
      if (there(to) !== there(from)) throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' })
      return real.linkSync(from, to)
    },
  })
  syncBuiltinESMExports()
  const before = snapshot(m.home)
  const said = refusal(() => m.check(), 'another disk')
  assert.deepEqual([said.part, said.words], ['login_conversation', 'its conversation cannot be carried over'])
  assert.deepEqual(snapshot(m.home), before, 'the check changed the disk')
  assert.equal(refusal(() => m.start(), 'the start itself').part, 'login_conversation')
  // With no conversation to link, another disk is in nobody's way.
  rmSync(join(m.own, 'projects'), { recursive: true })
  assert.equal(m.check(), undefined)
  assert.equal(m.start(), true)
})

test("the Helper names a conversation's file as the launcher does", () => {
  const [home, cwd, sid] = ['/home/kc', '/home/kc/hoai agents/ava.1', randomUUID()]
  assert.equal(accountTranscriptPath(home, cwd, sid, '/accounts/own'), sessionTranscriptPath(home, cwd, sid, '/accounts/own').replaceAll('/', sep))
  assert.equal(accountTranscriptPath(home, cwd, sid, null), sessionTranscriptPath(home, cwd, sid).replaceAll('/', sep))
})

// -- the proof, with the real check on a real disk ---------------------------------------------------------

/** `ranOn`: the Claude folder its last start ran in, as the launcher's note has it; `noteOf`, `pin`: whose note, which conversation. */
async function prove(m: Machine, { ranOn = null, noteOf = ID, pin = m.sessionId }: { ranOn?: string | null; noteOf?: string; pin?: string } = {}) {
  const path = process.env.PATH ?? ''
  const stateDir = join(m.home, '.bgos-agent', ID)
  const base = { PATH: path, HOME: m.home }
  write(join(m.cwd, '.bgos-agent-id'), `${ID}\n`)
  write(join(stateDir, 'session-id'), `${pin}\n`)
  write(join(stateDir, 'launch.json'), JSON.stringify(buildLaunchRecipe({ assistantId: noteOf, cwd: m.cwd, argv: [], installMethod: 'marketplace', pluginRoot: m.plugin, node: process.execPath, startedAt: new Date().toISOString(), pid: 4242, ...(ranOn ? { claudeConfigDir: ranOn } : {}) })))
  const record = buildStartRecord({
    assistantId: ID, pid: 4242, writtenAt: new Date().toISOString(), argv: [process.execPath, join(m.plugin, 'bin', 'hoai-core.mjs')], again: [], cwd: m.cwd,
    node: process.execPath, claude: '/fake/claude', path, home: m.home, supervised: false, startedBy: 'person', ownEnv: base, sessionEnv: base, logins: { off: false, pairingPath: null },
  })
  return proveStartRecord({ assistantId: ID, stateDir, home: m.home, cwd: m.cwd }, record, {
    platform: 'darwin', home: m.home, env: base, pluginRoot: m.plugin, hasTmux: true, hasScript: true, fs: nodeFs(),
    exec: (async (file: string) => ({ code: 0, stdout: file === '/fake/claude' ? '2.1.330 (Claude Code)\n' : 'v22.12.0\n', stderr: '', error: null, timedOut: false })) as any,
  })
}

test('RESTARTFIX8 finding 2: the proof says no to a login whose files cannot be carried, names the file, and lets nobody be asked', { skip: !POSIX }, async (t) => {
  for (const [name, breakIt, part, words] of REFUSED) {
    // The owner just chose that login, and the agent already runs on it: the same files are carried again.
    for (const ranOn of [null, 'login'] as const) {
      // A conversation that is in the login already is not carried again.
      if (ranOn && part === 'login_conversation') continue
      const m = machine(t)
      if (ranOn) m.start()
      if (ranOn && name.startsWith("the saved login's CLAUDE.md")) rmSync(join(m.login, 'CLAUDE.md'))
      breakIt(m)
      // The plugin is registered in the login when it is first chosen, not again.
      if (ranOn && name.includes('list of plugins')) continue
      const before = { ...snapshot(m.own), ...snapshot(m.login) }
      const proof = await prove(m, { ranOn: ranOn ? m.login : null })
      const all = `${name}, ${ranOn ?? 'newly chosen'}: ${JSON.stringify(proof)}`
      assert.equal(proof.ok, false, all)
      if (proof.ok) continue
      assert.deepEqual([proof.failed, proof.base, proof.names], [part, false, []], all)
      assert.equal(proof.why, `${words(m)}, so every new start of it on the Claude login chosen for it would stop; mend that, or choose another login for it in the app, then press Restart again`, all)
      assert.deepEqual({ ...snapshot(m.own), ...snapshot(m.login) }, before, `${name}: the proof changed the disk`)
    }
  }
  const fine = await prove(machine(t))
  assert.equal(fine.ok, true, JSON.stringify(fine))
})

test('finding 2: the proof asks about the conversation as the launcher will, and never holds a Restart for more', { skip: !POSIX }, async (t) => {
  /** Another file sits at the conversation's place in the saved login. */
  const conflict = () => {
    const m = machine(t)
    write(sessionTranscriptPath(m.home, m.cwd, m.sessionId, m.login), 'another one\n')
    return m
  }
  const asks = async (m: Machine, over: Parameters<typeof prove>[1]) => {
    const proof = await prove(m, over)
    return proof.ok ? 'ok' : proof.failed
  }
  const m = conflict()
  assert.equal(await asks(m, {}), 'login_conversation')
  // It ran on that login last: nothing is carried there again, so nothing is in the way.
  assert.equal(await asks(m, { ranOn: m.login }), 'ok')
  assert.doesNotThrow(() => m.start({}, { previousConfigDir: m.login }))
  // A note that is another agent's says nothing of where this one ran.
  assert.equal(await asks(m, { ranOn: m.login, noteOf: '77' }), 'login_conversation')
  // No launcher takes a pin that is no conversation's id, so there is nothing to carry.
  assert.equal(await asks(conflict(), { pin: 'not-an-id' }), 'ok')
  assert.equal(await asks(conflict(), { pin: '' }), 'ok')
})

test('finding 2: the owner reads which file it is, in words, with no path and no name from the file', () => {
  const text = (what: string) => restartNoticeText(parseRestartNotice(JSON.stringify(buildRestartNotice({ key: 'k', at: Date.now(), reason: 'not_started', what: [what] })))!)
  for (const [what, says] of [
    ['login_settings', /settings\.json in my Claude folder/],
    ['login_instructions', /CLAUDE\.md in my Claude folder is a link, not a plain file, or larger than 1 MB/],
    ['login_files', /a file in the Claude login chosen for me/i],
    ['login_conversation', /my conversation cannot be carried to the Claude login chosen for me/i],
  ] as Array<[string, RegExp]>) {
    assert.match(text(what), says)
    assert.match(text(what), /^Restart from the app did not restart me\. .*then press Restart again\. Nothing of me was ended\.$/, what)
    assert.doesNotMatch(text(what), /[\u2013\u2014]/, what)
  }
})
