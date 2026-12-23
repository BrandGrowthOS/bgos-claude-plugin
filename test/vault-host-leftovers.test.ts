/**
 * What a killed run leaves behind, and what a waiting key file that cannot be
 * used becomes.
 *
 * Every write of a key goes through a temporary file beside the real one. A
 * run killed in between left that file for good, private key half included.
 * Pairing and the daemon now remove it at their start: only those exact
 * names, in the plugin's own state folder, only once they are an hour old and
 * only this user's. A link is never followed and never removed.
 *
 * Made up values only. No em or en dashes in this file.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as nodeFs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import * as vault from '../lib/vault-host.mjs'
import { testSecurity } from './helpers/vault-host.mjs'
import { asideLine, main } from '../bin/bgos-pair.mjs'

const HOUR = 3_600_000
const noLinks = { skip: process.platform === 'win32' ? 'making a link needs a special right on Windows' : false }
const temp = (file = 'vault-host.json', id = randomUUID()) => `${file}.${process.pid}.${id}.tmp`

function stateRoot(t: { after: (fn: () => unknown) => void }) {
  const home = nodeFs.mkdtempSync(join(tmpdir(), 'vault-leftovers-'))
  t.after(() => nodeFs.rmSync(home, { recursive: true, force: true }))
  return { home, root: join(home, '.bgos-agent') }
}

/** A file of `ageMs`, with the folders it needs. */
function put(path: string, ageMs: number) {
  nodeFs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  nodeFs.writeFileSync(path, 'made up', { mode: 0o600 })
  const at = new Date(Date.now() - ageMs)
  nodeFs.utimesSync(path, at, at)
  return path
}

const there = (path: string) => { try { nodeFs.lstatSync(path); return true } catch { return false } }
const sweep = (root: string, fs = nodeFs, security: any = testSecurity) => vault.removeLeftoverKeyFiles(root, fs, security)

test('temporary key files older than an hour are removed, for every agent of this computer', async (t) => {
  const { root } = stateRoot(t)
  const old = [
    put(join(root, '5', 'vault', temp()), HOUR + 60_000),
    put(join(root, '5', 'vault', temp('vault-host.pending.json')), 48 * HOUR),
    put(join(root, '1175', 'vault', temp()), 2 * HOUR),
  ]
  assert.equal(await sweep(root), 3)
  assert.deepEqual(old.filter(there), [])
})

test('everything else stays: a young one, any other name, any other place', async (t) => {
  const { home, root } = stateRoot(t)
  const name = temp()
  const kept = [
    put(join(root, '5', 'vault', temp()), HOUR - 60_000),
    put(join(root, '5', 'vault', 'vault-host.json'), 48 * HOUR),
    put(join(root, '5', 'vault', 'vault-host.pending.json'), 48 * HOUR),
    put(join(root, '5', 'vault', 'vault-host.pending.json.1700000000000.aside'), 48 * HOUR),
    put(join(root, '5', 'vault', `${name}.txt`), 48 * HOUR),
    put(join(root, '5', 'vault', `my-${name}`), 48 * HOUR),
    put(join(root, '5', 'vault', 'vault-host.json.tmp'), 48 * HOUR),
    put(join(root, '5', 'vault', 'vault-host.json.12.notes.tmp'), 48 * HOUR),
    put(join(root, '5', name), 48 * HOUR),
    put(join(root, 'notes', 'vault', name), 48 * HOUR),
    put(join(root, name), 48 * HOUR),
    put(join(home, 'elsewhere', '5', 'vault', name), 48 * HOUR),
  ]
  nodeFs.mkdirSync(join(root, '6', 'vault', temp()), { recursive: true })
  assert.equal(await sweep(root), 0)
  assert.deepEqual(kept.filter((path) => !there(path)), [])
})

test('a link is never followed: not the file, not a folder on the way to it', noLinks, async (t) => {
  const { home, root } = stateRoot(t)
  const target = put(join(home, 'elsewhere', 'precious.json'), 48 * HOUR)
  const link = join(root, '5', 'vault', temp())
  nodeFs.mkdirSync(dirname(link), { recursive: true })
  nodeFs.symlinkSync(target, link)
  nodeFs.lutimesSync(link, new Date(0), new Date(0))
  // The same names behind a linked agent folder, a linked vault folder and a linked state folder.
  const other = put(join(home, 'elsewhere', 'state', '7', 'vault', temp()), 48 * HOUR)
  nodeFs.symlinkSync(join(home, 'elsewhere', 'state', '7'), join(root, '7'))
  nodeFs.mkdirSync(join(root, '8'))
  nodeFs.symlinkSync(join(home, 'elsewhere', 'state', '7', 'vault'), join(root, '8', 'vault'))
  const linkedRoot = join(home, 'linked-root')
  nodeFs.symlinkSync(join(home, 'elsewhere', 'state'), linkedRoot)
  assert.equal(await sweep(root), 0)
  assert.equal(await sweep(linkedRoot), 0)
  assert.ok(there(target) && there(link) && there(other))
})

test('a file of another user stays', { skip: process.platform === 'win32' ? 'Windows has owners in access lists, tested below' : false }, async (t) => {
  const { root } = stateRoot(t)
  const file = put(join(root, '5', 'vault', temp()), 2 * HOUR)
  const disk = { ...nodeFs, lstatSync: (path: nodeFs.PathLike) => {
    const st = nodeFs.lstatSync(path)
    if (String(path) === file) st.uid += 1
    return st
  } } as unknown as typeof nodeFs
  assert.equal(await sweep(root, disk), 0)
  assert.ok(there(file))
})

test('Windows: the owner is read from the access list, for all of them in one PowerShell, and an unknown owner stays', async (t) => {
  const { root } = stateRoot(t)
  const mine = put(join(root, '5', 'vault', temp()), 2 * HOUR)
  const theirs = put(join(root, '5', 'vault', temp()), 2 * HOUR)
  let starts = 0
  const powershell = (answers: boolean) => vault.createWindowsVaultSecurity({ execFileImpl: ((_file: string, _args: string[], options: any, done: any) => {
    starts++
    if (!answers) return done(Object.assign(new Error('exit 1'), { code: 1 }), '')
    done(null, options.env.HOAI_VAULT_ACL_PATH.split('\n').map((path: string) => JSON.stringify({
      userSid: 'S-1-5-21-1', ownerSid: path === mine ? 'S-1-5-21-1' : 'S-1-5-21-2', protected: false, entries: [],
    })).join('\r\n'))
  }) as any })
  assert.equal(await sweep(root, nodeFs, powershell(false)), 0)
  assert.ok(there(mine), 'a check that could not run removes nothing')
  starts = 0
  assert.equal(await sweep(root, nodeFs, powershell(true)), 1)
  assert.equal(starts, 1)
  assert.deepEqual([there(mine), there(theirs)], [false, true])
  starts = 0
  await sweep(join(root, 'nothing'), nodeFs, powershell(true))
  assert.equal(starts, 0, 'nothing to remove starts nothing')
})

test('no state folder, or one that cannot be listed, is no error', async (t) => {
  const { root } = stateRoot(t)
  assert.equal(await sweep(root), 0)
  put(join(root, '5', 'vault', temp()), 2 * HOUR)
  const broken = { ...nodeFs, readdirSync: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }) } } as unknown as typeof nodeFs
  assert.equal(await sweep(root, broken), 0)
  const readOnly = { ...nodeFs, unlinkSync: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }) } } as unknown as typeof nodeFs
  assert.equal(await sweep(root, readOnly), 0)
})

test('pairing removes them at its start, before the code is sent, and says so', async (t) => {
  const { home, root } = stateRoot(t)
  const left = put(join(root, '5', 'vault', temp()), 2 * HOUR)
  const output: string[] = []
  const { log, error } = console
  console.log = console.error = (...values: unknown[]) => { output.push(values.join(' ')) }
  let goneWhenSent: boolean | undefined
  try {
    await main(['BGOS-6MPJ-8S', '--backend', 'https://rig.test', '--no-plugin-update'], {
      env: {}, home, cwd: join(root, '5'), isInteractive: () => false,
      fetchImpl: async () => { goneWhenSent = !there(left); return Response.json({ message: 'no' }, { status: 400 }) },
    })
  } finally {
    console.log = log
    console.error = error
  }
  assert.equal(goneWhenSent, true)
  assert.match(output.join('\n'), /removed 1 old temporary key file/)
  assert.ok(!output.join('\n').includes('made up'), 'nothing of its content is printed')
})

// A waiting key file that cannot be used is moved aside (the whole step is tested in apps-identity-from-pairing.test.ts).

/** An agent's vault folder with a waiting file of `content`, which is no list of keys. */
function waitingFile(t: { after: (fn: () => unknown) => void }, content: string, mode = 0o600) {
  const dir = join(stateRoot(t).root, '5', 'vault')
  nodeFs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const write = (text: string) => { nodeFs.writeFileSync(join(dir, vault.VAULT_PENDING_FILE_NAME), text, { mode }); return dir }
  write(content)
  return { dir, write }
}

test('two files moved aside at the same clock time are both kept', async (t) => {
  const { dir, write } = waitingFile(t, 'first')
  t.mock.method(Date, 'now', () => 1_700_000_000_000)
  const moved: string[] = []
  for (const content of ['first', 'second', 'third']) {
    write(content)
    const { aside } = await vault.takePendingIdentities(dir, 5, nodeFs, testSecurity)
    assert.ok(aside && /\.\d+\.aside$/.test(aside.to), aside?.to)
    moved.push(aside.to)
  }
  assert.deepEqual(moved.map((path) => nodeFs.readFileSync(path, 'utf8')), ['first', 'second', 'third'])
})

const OPEN = /could not make the moved file private, so other users may still read it/

test('a moved file that could not be made private is told as such, and one that could is not', async (t) => {
  const openAcl = { userSid: 'S-1-5-21-1', ownerSid: 'S-1-5-21-1', protected: false, entries: [{ sid: 'S-1-1-0', type: 'Allow', rights: 1 }] }
  const fails = { platform: 'win32', readWindowsAcl: async () => openAcl, restrictWindowsAcl: async () => { throw new Error('made up') } }
  for (const [security, open] of [[fails, true], [testSecurity, false]] as const) {
    const { dir } = waitingFile(t, 'damaged')
    const { aside } = await vault.takePendingIdentities(dir, 5, nodeFs, security as any)
    assert.ok(aside)
    const line = asideLine(aside, '5')
    if (open) assert.match(line, OPEN)
    else assert.doesNotMatch(line, OPEN)
    assert.ok(line.includes(aside.to) && there(aside.to))
  }
})

test('the same on this system\'s own mode bits: only a file others can read is told', {
  skip: process.platform === 'win32' ? 'Windows has access lists, not mode bits' : false,
}, async (t) => {
  const noChmod = { ...nodeFs, chmodSync: () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }) } } as unknown as typeof nodeFs
  for (const [mode, open] of [[0o644, true], [0o600, false]] as const) {
    const { dir } = waitingFile(t, 'damaged', mode)
    const { aside } = await vault.takePendingIdentities(dir, 5, noChmod, testSecurity)
    assert.equal(OPEN.test(asideLine(aside!, '5')), open, `mode ${mode.toString(8)}`)
  }
})

test('wiring: the daemon removes them at its start, for the same folder', () => {
  const source = nodeFs.readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
  assert.match(source, /^void removeLeftoverKeyFiles\(pathJoin\(homedir\(\), '\.bgos-agent'\)\)/m)
})
