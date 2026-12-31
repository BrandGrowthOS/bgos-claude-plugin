/**
 * The changes collector (HOAI P7 stage 3, C-31): what this daemon runs when
 * the owner's Changes panel asks for the agent's uncommitted changes.
 *
 * The backend (backend/src/changes-panel/changes-view.ts) does every hard
 * part: it splits the patch, counts from numstat, masks secrets and caps what
 * reaches the app. This daemon is thin on purpose. It runs READ ONLY Git in
 * the agent's launch folder and sends the raw output, cut at the byte caps the
 * frame carries, plus the text of a few small untracked files. So the things
 * that can go wrong here are few and each one is pinned below:
 *
 *  - running something that writes (the index, the working tree, a lock),
 *  - reading the wrong folder (process.cwd() is the plugin cache on a
 *    marketplace install; the untracked names are relative to the ROOT),
 *  - buffering a huge diff instead of cutting the stream and killing Git,
 *  - trusting caps from the frame above the backend's own numbers,
 *  - sending an absolute path (it names the operating system user),
 *  - hanging past the budget,
 *  - running a Git older than 2.36, which reads core.fsmonitor=false as the
 *    path of a program to run (fix round w5, W4-N3),
 *  - starting a fetch from a partial clone's promisor remote (W4-N1),
 *  - reading outside the agent's folder, where a core.worktree points (W4-N4).
 *
 * Git is faked for most tests: a scripted runGit records argv, cwd and env,
 * and an in memory fs answers the untracked reads. The real Git tests at the
 * end run the node adapter against scratch repositories, and skip on a host
 * without Git.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { spawn as nodeSpawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  CHANGES_DEFAULT_CAPS,
  collectChanges,
  createFindGit,
  createNodeRunGit,
  nodeChangesFs,
  readCaps,
  type ChangesCaps,
  type ChangesFs,
  type GitRun,
  type RunGit,
  type SpawnLike,
} from '../lib/git-changes.ts'

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

/** The agent's launch folder: a SUBFOLDER of its repository. */
const WORKDIR = 'E:/agents/billing/services'
/** What `git rev-parse --show-toplevel` prints for it (forward slashes, as Git does on Windows). */
const ROOT = 'E:/agents/billing'
const NOW = Date.parse('2026-09-26T10:00:00.000Z')
const TAKEN_AT = '2026-09-26T10:00:00.000Z'

/**
 * The seven commands of spec 10.1 item 7, in order, written out whole. Each
 * starts with -c core.fsmonitor=false (fix round w4, F1): a hook the
 * repository's own config names never runs, whatever the command.
 */
const ARGV_TOPLEVEL = ['-c', 'core.fsmonitor=false', 'rev-parse', '--show-toplevel']
const ARGV_VERIFY = ['-c', 'core.fsmonitor=false', 'rev-parse', '--verify', '--quiet', 'HEAD']
const ARGV_BRANCH = ['-c', 'core.fsmonitor=false', 'symbolic-ref', '--quiet', '--short', 'HEAD']
const ARGV_SHORT = ['-c', 'core.fsmonitor=false', 'rev-parse', '--short', 'HEAD']
const ARGV_NUMSTAT = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.quotepath=false',
  '-c',
  'diff.autoRefreshIndex=false',
  'diff',
  '--numstat',
  '-z',
  '--no-ext-diff',
  '--no-textconv',
  '--find-renames',
  'HEAD',
  '--',
]
const ARGV_PATCH = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.quotepath=false',
  '-c',
  'diff.autoRefreshIndex=false',
  '--no-pager',
  'diff',
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '--submodule=short',
  '--find-renames',
  'HEAD',
  '--',
]
const ARGV_UNTRACKED = ['-c', 'core.fsmonitor=false', 'ls-files', '--others', '--exclude-standard', '-z']

const NUMSTAT = '5\t2\tservices/export.py\0-\t-\tassets/logo.png\0' + '1\t1\t\0src/old.ts\0src/new.ts\0'
const PATCH = [
  'diff --git a/services/export.py b/services/export.py',
  'index 1111111..2222222 100644',
  '--- a/services/export.py',
  '+++ b/services/export.py',
  '@@ -1,3 +1,6 @@',
  '+import os',
  ' def export():',
  '',
].join('\n')
const UNTRACKED = 'notes.md\0'

/**
 * The two refusals the owner reads, in their plain words, written out (fix
 * round w5): a Git below the 2.36 floor (W4-N3), and a top folder that is not
 * the agent's folder or a folder above it (W4-N4). Both answer read_failed.
 * Each is the very sentence the Codex daemon sends for the same refusal, so
 * the owner reads one sentence whatever the agent: the first is lane C's
 * READ_FAILED_MESSAGE, a colon, then its GIT_FLOOR_MESSAGE (round w7), the
 * second its READ_FAILED_MESSAGE alone (fix round w6).
 */
const TOO_OLD = {
  ok: false,
  code: 'read_failed',
  message: 'changes could not be read on the agent host: Git 2.36 or later is needed to read changes safely',
}
const OUTSIDE = { ok: false, code: 'read_failed', message: 'changes could not be read on the agent host' }

type Reply = Partial<GitRun>

const ok = (text: string): Reply => ({ code: 0, stdout: Buffer.from(text, 'utf8') })

const same = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i])

/** A repository with one commit and changes: every command answers. */
function repoReply(overrides: Array<[readonly string[], Reply]> = []) {
  const table: Array<[readonly string[], Reply]> = [
    ...overrides,
    [ARGV_TOPLEVEL, ok(ROOT + '\n')],
    [ARGV_VERIFY, ok('0123456789abcdef0123456789abcdef01234567\n')],
    [ARGV_BRANCH, ok('fix/export-dupes\n')],
    [ARGV_SHORT, ok('0123456\n')],
    [ARGV_NUMSTAT, ok(NUMSTAT)],
    [ARGV_PATCH, ok(PATCH)],
    [ARGV_UNTRACKED, ok(UNTRACKED)],
  ]
  return (args: readonly string[]): Reply => {
    const hit = table.find(([argv]) => same(argv, args))
    // An argv this fixture does not know answers like Git would to nonsense.
    return hit ? hit[1] : { code: 129, stderr: `unknown command ${args.join(' ')}` }
  }
}

type Call = { args: string[]; cwd: string; env: Record<string, string | undefined>; maxBytes: number }

function fakeGit(reply: (args: readonly string[], signal: AbortSignal) => Reply | Promise<Reply>) {
  const calls: Call[] = []
  const runGit: RunGit = async (args, opts) => {
    calls.push({ args: [...args], cwd: opts.cwd, env: { ...opts.env }, maxBytes: opts.maxBytes })
    const r = await reply(args, opts.signal)
    return { code: 0, stdout: Buffer.alloc(0), stderr: '', truncated: false, ...r }
  }
  return { runGit, calls }
}

/**
 * One name in the in memory fs. `open` is what an open handle finds at that
 * name if it changed after the lstat (it grew, or another file was put in its
 * place); `ino` 0 is a host that reports none.
 */
type MemEntry = {
  kind: 'file' | 'symlink' | 'dir' | 'device'
  data?: Buffer
  size?: number
  ino?: number
  open?: MemEntry
}

/**
 * `realpaths` maps a path to what the host resolves it to (a link, a junction,
 * another spelling); any other path resolves to itself.
 */
function memFs(entries: Record<string, MemEntry>, realpaths: Record<string, string> = {}) {
  const lstats: string[] = []
  /** Every read that returned bytes, with what it asked for. */
  const reads: Array<{ path: string; maxBytes: number }> = []
  /** Each handle call in order, per name (fix round w4, F7: the fstat comes before any read). */
  const events: Array<[string, string]> = []
  /** Whole file reads: the collector must never make one (review round 1, D-R3). */
  const wholeReads: string[] = []
  const names = Object.keys(entries)
  const inoOf = (p: string, e: MemEntry) => e.ino ?? names.indexOf(p) + 1
  const enoent = (p: string) => Object.assign(new Error(`ENOENT: no such file, open '${p}'`), { code: 'ENOENT' })
  const openStat = (p: string, e: MemEntry, o: MemEntry) => ({
    isFile: () => o.kind === 'file',
    size: o.size ?? o.data?.length ?? 0,
    dev: 1,
    ino: o.ino ?? inoOf(p, e),
  })
  const fs = {
    realpath: async (p: string) => realpaths[p] ?? p,
    lstat: async (p: string) => {
      lstats.push(p)
      const e = entries[p]
      if (!e) throw Object.assign(new Error(`ENOENT: no such file, lstat '${p}'`), { code: 'ENOENT' })
      return { isFile: () => e.kind === 'file', size: e.size ?? e.data?.length ?? 0, dev: 1, ino: inoOf(p, e) }
    },
    open: async (p: string) => {
      const e = entries[p]
      const o = e?.open ?? e
      if (!e || !o || (o.kind === 'file' && !o.data)) throw enoent(p)
      events.push(['open', p])
      return {
        stat: async () => {
          events.push(['fstat', p])
          return openStat(p, e, o)
        },
        read: async (maxBytes: number) => {
          events.push(['read', p])
          reads.push({ path: p, maxBytes })
          return new Uint8Array(o.kind === 'file' && o.data ? o.data.subarray(0, maxBytes) : Buffer.alloc(0))
        },
        close: async () => {
          events.push(['close', p])
        },
      }
    },
    // The earlier one call reads, kept as TRAPS: each answers as it did, and
    // each counts as a read, made before any check of what the name now is.
    readAtMost: async (p: string, maxBytes: number) => {
      reads.push({ path: p, maxBytes })
      events.push(['read', p])
      const e = entries[p]
      const o = e?.open ?? e
      if (!e || !o || (o.kind === 'file' && !o.data)) throw enoent(p)
      const stat = openStat(p, e, o)
      if (o.kind !== 'file' || !o.data) return { stat, data: new Uint8Array(0) }
      return { stat, data: new Uint8Array(o.data.subarray(0, maxBytes)) }
    },
    readFile: async (p: string) => {
      reads.push({ path: p, maxBytes: Number.POSITIVE_INFINITY })
      wholeReads.push(p)
      const o = entries[p]?.open ?? entries[p]
      if (!o?.data) throw enoent(p)
      return o.data
    },
  }
  return { fs: fs as unknown as ChangesFs, lstats, reads, events, wholeReads }
}

const BASE_ENV = { PATH: '/usr/bin', HOME: '/home/user' }

async function collect(
  opts: {
    reply?: (args: readonly string[], signal: AbortSignal) => Reply | Promise<Reply>
    fs?: ChangesFs
    caps?: ChangesCaps
    workdir?: string
    runGit?: RunGit
    env?: Record<string, string | undefined>
    platform?: string
  } = {},
) {
  const git = fakeGit(opts.reply ?? repoReply())
  const result = await collectChanges({
    workdir: opts.workdir ?? WORKDIR,
    caps: opts.caps ?? { ...CHANGES_DEFAULT_CAPS },
    runGit: opts.runGit ?? git.runGit,
    fs:
      opts.fs ??
      memFs({
        [WORKDIR]: { kind: 'dir' },
        [`${ROOT}/notes.md`]: { kind: 'file', data: Buffer.from('# Notes\n') },
      }).fs,
    now: () => NOW,
    env: opts.env ?? BASE_ENV,
    ...(opts.platform ? { platform: opts.platform } : {}),
  })
  return { result, calls: git.calls }
}

function emptyAnswer(state: string, folder: string) {
  return {
    ok: true,
    payload: {
      v: 1,
      state,
      folder,
      branch: null,
      head: null,
      numstat: '',
      numstatTruncated: false,
      patch: '',
      patchTruncated: false,
      untracked: '',
      untrackedTruncated: false,
      untrackedFiles: [],
      takenAt: TAKEN_AT,
    },
  }
}

// ---------------------------------------------------------------------------
// the answers that are not a diff
// ---------------------------------------------------------------------------

test('a folder that is not a repository answers not_git with its basename', async () => {
  const { result, calls } = await collect({
    workdir: 'C:\\Users\\user\\notes',
    reply: (args) =>
      same(args, ARGV_TOPLEVEL)
        ? { code: 128, stderr: 'fatal: not a git repository (or any of the parent directories): .git\n' }
        : { code: 0 },
  })
  assert.deepEqual(result, emptyAnswer('not_git', 'notes'))
  assert.equal(calls.length, 1, 'nothing else runs outside a repository')
})

test('any other failure of the first command is a failure, never a folder that is not a repository', async () => {
  await assert.rejects(
    collect({
      reply: (args) =>
        same(args, ARGV_TOPLEVEL)
          ? { code: 128, stderr: "fatal: detected dubious ownership in repository at 'E:/agents/billing'\n" }
          : { code: 0 },
    }),
  )
})

test('Git missing answers git_missing', async () => {
  const { result, calls } = await collect({
    reply: () => ({ code: null, spawnError: 'ENOENT' }),
  })
  assert.deepEqual(result, emptyAnswer('git_missing', 'services'))
  assert.equal(calls.length, 1)
})

test('a working folder that is gone is a failure, never Git missing', async () => {
  // Node reports a spawn whose cwd does not exist as ENOENT, the same code as a
  // missing git. An agent whose folder was removed while its daemon ran must
  // not tell the owner Git is not installed.
  await assert.rejects(
    collect({
      fs: memFs({}).fs,
      reply: () => ({ code: null, spawnError: 'ENOENT' }),
    }),
    /working folder/,
  )
})

test('no first commit answers no_commits', async () => {
  const { result, calls } = await collect({
    reply: repoReply([[ARGV_VERIFY, { code: 1 }]]),
  })
  assert.deepEqual(result, emptyAnswer('no_commits', 'billing'))
  assert.deepEqual(
    calls.map((c) => c.args),
    [ARGV_TOPLEVEL, ARGV_VERIFY],
    'no diff runs without a first commit',
  )
})

// ---------------------------------------------------------------------------
// the diff
// ---------------------------------------------------------------------------

test('runs exactly the read only commands, in order, the first in the working folder and the rest in the root it printed, with GIT_OPTIONAL_LOCKS=0', async () => {
  const mem = memFs({ [`${ROOT}/notes.md`]: { kind: 'file', data: Buffer.from('# Notes\n') } })
  const { result, calls } = await collect({ fs: mem.fs })
  assert.deepEqual(
    calls.map((c) => c.args),
    [ARGV_TOPLEVEL, ARGV_VERIFY, ARGV_BRANCH, ARGV_SHORT, ARGV_NUMSTAT, ARGV_PATCH, ARGV_UNTRACKED],
  )
  assert.deepEqual(
    calls.map((c) => c.cwd),
    [WORKDIR, ROOT, ROOT, ROOT, ROOT, ROOT, ROOT],
    'the first command finds the root, every later one runs in it',
  )
  for (const c of calls) {
    assert.equal(c.env.GIT_OPTIONAL_LOCKS, '0', `${c.args.join(' ')}: no optional lock, so Git never rewrites the index`)
    assert.equal(c.env.GIT_TERMINAL_PROMPT, '0', 'Git never waits on a prompt')
    assert.equal(c.env.LC_ALL, 'C', 'stable messages')
    assert.equal(c.env.PATH, '/usr/bin', 'the rest of the environment rides along')
  }
  // Each read is cut at its own cap.
  assert.deepEqual(
    calls.slice(4).map((c) => c.maxBytes),
    [CHANGES_DEFAULT_CAPS.maxNumstatBytes, CHANGES_DEFAULT_CAPS.maxPatchBytes, CHANGES_DEFAULT_CAPS.maxUntrackedListBytes],
  )
  // The untracked names are relative to the ROOT, so the reads are too.
  assert.deepEqual(mem.lstats, [`${ROOT}/notes.md`])
  assert.deepEqual(result, {
    ok: true,
    payload: {
      v: 1,
      state: 'ok',
      folder: 'billing',
      branch: 'fix/export-dupes',
      head: '0123456',
      numstat: NUMSTAT,
      numstatTruncated: false,
      patch: PATCH,
      patchTruncated: false,
      untracked: UNTRACKED,
      untrackedTruncated: false,
      untrackedFiles: [{ path: 'notes.md', bytes: 8, text: '# Notes\n' }],
      takenAt: TAKEN_AT,
    },
  })
})

test('a detached HEAD has no branch and keeps its head', async () => {
  const { result } = await collect({ reply: repoReply([[ARGV_BRANCH, { code: 1 }]]) })
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.payload.branch, null)
  assert.equal(result.payload.head, '0123456')
})

test('a repository whose Git environment points elsewhere is still read in the folder it is given', async () => {
  // A daemon launched from inside a Git hook, or with GIT_DIR exported, would
  // otherwise read THAT repository whatever cwd says.
  const git = fakeGit(repoReply())
  await collectChanges({
    workdir: WORKDIR,
    caps: { ...CHANGES_DEFAULT_CAPS },
    runGit: git.runGit,
    fs: memFs({ [`${ROOT}/notes.md`]: { kind: 'file', data: Buffer.from('# Notes\n') } }).fs,
    now: () => NOW,
    env: { ...BASE_ENV, GIT_DIR: 'D:/other/.git', GIT_WORK_TREE: 'D:/other', GIT_INDEX_FILE: 'D:/other/.git/index' },
  })
  for (const c of git.calls) {
    assert.equal(c.env.GIT_DIR, undefined)
    assert.equal(c.env.GIT_WORK_TREE, undefined)
    assert.equal(c.env.GIT_INDEX_FILE, undefined)
  }
})

/** The eight names Git reads as "another repository or index", written out. */
const REPOSITORY_OVERRIDE_NAMES = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
]

test('on Windows, which reads names case blind, a repository override in any spelling is dropped', async () => {
  // Fix round w4 (F5). The eight were dropped by their capital spelling only,
  // but a Windows environment name is case blind: Git reads Git_Dir as
  // GIT_DIR there (measured, the real Git case below). Elsewhere names are
  // case sensitive and Git reads only the capitals, so another spelling is
  // not Git's and rides along untouched.
  const spelled = {
    Git_Dir: 'D:/other/.git',
    git_work_tree: 'D:/other',
    Git_Index_File: 'D:/other/.git/index',
    GIT_Common_Dir: 'D:/other/.git',
    git_object_directory: 'D:/other/.git/objects',
    Git_Alternate_Object_Directories: 'D:/elsewhere/objects',
    Git_NameSpace: 'theirs',
    git_Prefix: 'sub/',
  }
  const read = async (platform: string, env: Record<string, string>) => {
    const git = fakeGit(repoReply())
    const result = await collectChanges({
      workdir: WORKDIR,
      caps: { ...CHANGES_DEFAULT_CAPS },
      runGit: git.runGit,
      fs: memFs({ [`${ROOT}/notes.md`]: { kind: 'file', data: Buffer.from('# Notes\n') } }).fs,
      now: () => NOW,
      env,
      platform,
    } as Parameters<typeof collectChanges>[0])
    assert.equal(result.ok && result.payload.state, 'ok', platform)
    return git.calls
  }
  const onWindows = await read('win32', { ...BASE_ENV, ...spelled, GIT_DIR_NOT_AN_OVERRIDE: 'kept' })
  assert.equal(onWindows.length, 7)
  for (const c of onWindows) {
    assert.deepEqual(
      Object.keys(c.env).filter((k) => REPOSITORY_OVERRIDE_NAMES.includes(k.toUpperCase())),
      [],
      `${c.args.join(' ')} still carries an override in another spelling`,
    )
    assert.equal(c.env.GIT_DIR_NOT_AN_OVERRIDE, 'kept', 'a name that only starts like one rides along')
    assert.equal(c.env.PATH, '/usr/bin', 'the rest of the environment rides along')
  }
  const onLinux = await read('linux', { ...BASE_ENV, ...spelled, GIT_DIR: 'D:/other/.git' })
  for (const c of onLinux) {
    assert.equal(c.env.GIT_DIR, undefined, 'the capitals are dropped everywhere')
    assert.deepEqual(
      Object.keys(c.env).filter((k) => REPOSITORY_OVERRIDE_NAMES.includes(k.toUpperCase())),
      Object.keys(spelled),
      'elsewhere another spelling is not a Git variable and is left as it was',
    )
  }
})

test('both diffs turn off the index refresh, which GIT_OPTIONAL_LOCKS alone does not stop', async () => {
  // Found while building this collector (Git 2.55 on Windows, a scratch
  // repository): a file touched but unchanged makes `git diff HEAD` refresh
  // the stat data and REWRITE .git/index, GIT_OPTIONAL_LOCKS=0 or not. The
  // refresh is diff.autoRefreshIndex, so both diffs turn it off for the call.
  // The real Git test below proves the index is untouched.
  const { calls } = await collect()
  const diffs = calls.filter((c) => c.args.includes('diff'))
  assert.equal(diffs.length, 2)
  for (const c of diffs) {
    const at = c.args.indexOf('diff.autoRefreshIndex=false')
    assert.ok(at > 0 && c.args[at - 1] === '-c', `${c.args.join(' ')} refreshes the index`)
    assert.ok(at < c.args.indexOf('diff'), 'a -c option goes before the command')
  }
})

test("asks Git for its own a/ and b/ prefixes on the patch, whatever the host's diff config", async () => {
  // Lane B's review (P7 stage 3, B-3): a host whose Git config sets
  // diff.mnemonicPrefix, diff.noprefix, diff.srcPrefix or diff.dstPrefix
  // writes other prefixes. The backend reads c/ and w/ and any one folder
  // prefix, but under diff.noprefix a top folder named a or b reads wrong
  // unless the patch carries Git's own prefixes, so the daemon asks for them.
  const { calls } = await collect()
  const patch = calls.find((c) => c.args.includes('--no-color'))
  assert.ok(patch, 'the patch command ran')
  const head = patch.args.indexOf('HEAD')
  const src = patch.args.indexOf('--src-prefix=a/')
  const dst = patch.args.indexOf('--dst-prefix=b/')
  assert.ok(src > 0 && src < head, 'the old side is a/')
  assert.ok(dst > 0 && dst < head, 'the new side is b/')
  // numstat names paths without any prefix, so it needs none.
  const numstat = calls.find((c) => c.args.includes('--numstat'))
  assert.ok(numstat && !numstat.args.some((a) => a.startsWith('--src-prefix') || a.startsWith('--dst-prefix')))
})

test("asks Git for its short submodule format on the patch, whatever the host's diff.submodule", async () => {
  // Lane C's review (P7 stage 3, C-R3), which applies here as written: a host
  // whose Git config sets diff.submodule=log writes a moved submodule as
  // "Submodule <path> <a>..<b>:" and its commit subjects, and =diff writes
  // the submodule's own files inline. Neither starts with a diff --git line
  // of its own, so the backend's splitter would hang them on the file before.
  // Short is Git's default, and the patch asks for it by name. The patch is
  // answered whatever its argv here, so this fails on the flag, not on a
  // fixture that no longer matches.
  const reply = (args: readonly string[]): Reply => (args.includes('--no-color') ? ok(PATCH) : repoReply()(args))
  const { calls } = await collect({ reply })
  const patch = calls.find((c) => c.args.includes('--no-color'))
  assert.ok(patch, 'the patch command ran')
  assert.deepEqual(
    patch.args.filter((a) => a.startsWith('--submodule')),
    ['--submodule=short'],
    'the patch asks for the short submodule format, once',
  )
  const at = patch.args.indexOf('--submodule=short')
  assert.ok(at > patch.args.indexOf('diff') && at < patch.args.indexOf('HEAD'), 'an option of the diff, before HEAD')
})

test('every Git command turns off an fsmonitor hook the repository names, before its subcommand', async () => {
  // Fix round w4 (F1). core.fsmonitor in the agent's own repository config
  // names a program Git runs whenever it reads the index: both diffs and
  // ls-files ran it on Git 2.55 (the four small commands did not, measured).
  // The agent writes that config, so the owner's panel would run what the
  // agent picked. A -c on the command line wins over the repository's config.
  // Every command is answered whatever its argv here, so this fails on the
  // flag, not on a fixture that no longer matches.
  const reply = (args: readonly string[]): Reply => {
    if (args.includes('--show-toplevel')) return ok(ROOT + '\n')
    if (args.includes('--verify')) return ok('0123456789abcdef0123456789abcdef01234567\n')
    if (args.includes('symbolic-ref')) return ok('main\n')
    if (args.includes('--short')) return ok('0123456\n')
    if (args.includes('--numstat')) return ok(NUMSTAT)
    if (args.includes('--no-color')) return ok(PATCH)
    if (args.includes('ls-files')) return ok('')
    return { code: 129 }
  }
  const { calls } = await collect({ reply })
  assert.equal(calls.length, 7, 'all seven commands ran')
  for (const c of calls) {
    // Git's own options come before the subcommand: the first word that is
    // neither an option nor the value of a -c.
    const sub = c.args.findIndex((a, i) => !a.startsWith('-') && c.args[i - 1] !== '-c')
    const globals = c.args.slice(0, sub)
    const at = globals.indexOf('core.fsmonitor=false')
    assert.ok(at > 0 && globals[at - 1] === '-c', `git ${c.args.join(' ')} lets the repository's fsmonitor hook run`)
  }
})

test('every Git read turns off lazy fetching, by the variable, so on a Git that knows GIT_NO_LAZY_FETCH a partial clone never starts a fetch from its promisor remote', async () => {
  // Fix round w5 (W4-N1). In a partial clone, a read that needs an object the
  // clone left out asks the promisor remote for it, and that fetch runs the
  // programs the repository's config names (remote.<name>.uploadpack, a
  // transport helper) and can wait on the network. GIT_NO_LAZY_FETCH=1 turns
  // it off; the --no-lazy-fetch flag would too, but an older Git rejects it as
  // an unknown option, so the variable it is. The daemon's own value never
  // wins over it.
  const { calls } = await collect({ env: { ...BASE_ENV, GIT_NO_LAZY_FETCH: '0' } })
  assert.equal(calls.length, 7, 'all seven commands ran')
  for (const c of calls) {
    assert.equal(c.env.GIT_NO_LAZY_FETCH, '1', `git ${c.args.join(' ')} may start a lazy fetch`)
    assert.ok(!c.args.includes('--no-lazy-fetch'), 'the variable, never the flag an older Git rejects')
    assert.equal(c.env.PATH, '/usr/bin', 'the rest of the environment rides along')
  }
})

test("a top folder that is not the working folder or above it is refused, and nothing else runs or is read (a core.worktree pointing elsewhere)", async () => {
  // Fix round w5 (W4-N4). The repository's own config can set core.worktree,
  // and then rev-parse --show-toplevel prints THAT folder, wherever it is;
  // every later command ran there and the untracked reads opened files there
  // (measured, the real Git case below). The top folder must be the working
  // folder or one of its ancestors, compared by what the host resolves each
  // to; anything else answers read_failed at once.
  const outside: Array<[string, string, string]> = [
    // [why, the working folder, the top folder Git printed]
    ['another folder', WORKDIR, 'E:/elsewhere/other'],
    ['a sibling whose name starts the same', 'E:/agents/billing/services', 'E:/agents/bill'],
    ['a folder below the working folder', 'E:/agents/billing', 'E:/agents/billing/services'],
    ['another drive', WORKDIR, 'D:/agents/billing'],
  ]
  for (const [why, workdir, top] of outside) {
    const mem = memFs({ [workdir]: { kind: 'dir' }, [`${top}/notes.md`]: { kind: 'file', data: Buffer.from('outside\n') } })
    const { result, calls } = await collect({ workdir, fs: mem.fs, reply: repoReply([[ARGV_TOPLEVEL, ok(top + '\n')]]) })
    assert.deepEqual(result, OUTSIDE, why)
    assert.deepEqual(calls.map((c) => c.args), [ARGV_TOPLEVEL], `${why}: nothing runs after the top folder`)
    assert.deepEqual(mem.lstats, [], `${why}: nothing is read`)
    assert.deepEqual(mem.events, [], `${why}: nothing is opened`)
  }
  // Read: the working folder itself, an ancestor, and on Windows the same
  // folder in another case or with other slashes (its names are case blind).
  const inside: Array<[string, string, string, string]> = [
    ['the working folder itself', 'linux', 'E:/agents/billing', 'E:/agents/billing'],
    ['an ancestor', 'linux', WORKDIR, ROOT],
    ['the drive itself', 'linux', WORKDIR, 'E:/'],
    ['another case and other slashes, on Windows', 'win32', 'E:\\agents\\billing\\services', 'e:/Agents/Billing'],
  ]
  for (const [why, platform, workdir, top] of inside) {
    const { result, calls } = await collect({ workdir, platform, reply: repoReply([[ARGV_TOPLEVEL, ok(top + '\n')]]) })
    assert.equal(result.ok && result.payload.state, 'ok', `${why}: ${JSON.stringify(result)}`)
    assert.equal(calls.length, 7, why)
  }
  // Elsewhere names are case sensitive: another case is another folder.
  const cased = await collect({ workdir: WORKDIR, platform: 'linux', reply: repoReply([[ARGV_TOPLEVEL, ok('E:/Agents/Billing\n')]]) })
  assert.deepEqual(cased.result, OUTSIDE, 'another case on a case sensitive host')
  // Compared by what the host resolves: a working folder reached through a
  // link is inside its real repository, and a top folder that resolves
  // elsewhere is outside, whatever the two paths spell.
  const viaLink = memFs({}, { 'E:/link/services': WORKDIR })
  const linked = await collect({ workdir: 'E:/link/services', fs: viaLink.fs })
  assert.equal(linked.result.ok && linked.result.payload.state, 'ok', `through a link: ${JSON.stringify(linked.result)}`)
  const junction = memFs({}, { [ROOT]: 'E:/elsewhere/billing' })
  const away = await collect({ fs: junction.fs })
  assert.deepEqual(away.result, OUTSIDE, 'a top folder that resolves elsewhere')
  assert.equal(away.calls.length, 1)
})

const WRITING_COMMANDS = [
  'add',
  'status',
  'checkout',
  'reset',
  'stash',
  'commit',
  'update-index',
  'restore',
  'switch',
  'clean',
  'gc',
  'apply',
  'merge',
  'rebase',
  'fetch',
  'pull',
  'push',
  'init',
  'rm',
  'mv',
]

test('never runs anything that writes', async () => {
  const scenarios = [
    repoReply(),
    repoReply([[ARGV_BRANCH, { code: 1 }]]),
    repoReply([[ARGV_VERIFY, { code: 1 }]]),
    repoReply([[ARGV_TOPLEVEL, { code: 128, stderr: 'fatal: not a git repository' }]]),
    repoReply([[ARGV_PATCH, { code: null, stdout: Buffer.from('diff --git a/x b/x\n'), truncated: true }]]),
  ]
  const seen: string[][] = []
  for (const reply of scenarios) {
    const { calls } = await collect({ reply })
    seen.push(...calls.map((c) => c.args))
  }
  assert.ok(seen.length >= 15, `every scenario ran (${seen.length} commands)`)
  for (const argv of seen) {
    for (const word of WRITING_COMMANDS) {
      assert.ok(!argv.includes(word), `${argv.join(' ')} runs ${word}`)
    }
  }
  // And the source spells none of them as an argument.
  const source = readFileSync(new URL('../lib/git-changes.ts', import.meta.url), 'utf8')
  for (const word of WRITING_COMMANDS) {
    assert.ok(!source.includes(`'${word}'`), `lib/git-changes.ts names '${word}'`)
    assert.ok(!source.includes(`"${word}"`), `lib/git-changes.ts names "${word}"`)
  }
})

// ---------------------------------------------------------------------------
// the stream cap, through the node adapter
// ---------------------------------------------------------------------------

class FakeChild extends EventEmitter {
  stdout = new PassThrough()
  stderr = new PassThrough()
  killed = false
  kill(): boolean {
    if (this.killed) return true
    this.killed = true
    setImmediate(() => this.emit('close', null, 'SIGTERM'))
    return true
  }
}

/**
 * A child whose kill never ends it: Git for Windows' cmd\git.exe is a
 * launcher, and the git it started can keep the pipes open after the
 * launcher is killed, so no 'close' comes (fix round w4, R-6).
 */
class StubbornChild extends FakeChild {
  override kill(): boolean {
    this.killed = true
    return true
  }
}

type SpawnPlan = { out?: string; code?: number; stream?: { chunk: Buffer; count: number }; error?: string }

/** What this host's Git prints for `git version`, the form Git for Windows writes. */
const MODERN_GIT = 'git version 2.55.0.windows.3\n'
const ARGV_VERSION = ['version']

/**
 * A scripted spawn. `git version` (fix round w5, W4-N3: the adapter reads it
 * once per Git path, before any other command) answers `version`, a modern
 * Git unless a test says otherwise; every other command answers `plan`.
 */
function fakeSpawn(
  plan: (args: readonly string[]) => SpawnPlan,
  make: () => FakeChild = () => new FakeChild(),
  version: SpawnPlan | (() => SpawnPlan) = { out: MODERN_GIT },
) {
  const children: Array<{ cmd: string; args: string[]; cwd: string; child: FakeChild }> = []
  const spawnImpl = (cmd: string, args: readonly string[], options: { cwd: string }) => {
    const child = make()
    children.push({ cmd, args: [...args], cwd: options.cwd, child })
    const p = same(args, ARGV_VERSION) ? (typeof version === 'function' ? version() : version) : plan(args)
    setImmediate(async () => {
      if (p.error) {
        child.emit('error', Object.assign(new Error(`spawn git ${p.error}`), { code: p.error }))
        return
      }
      if (p.stream) {
        for (let i = 0; i < p.stream.count && !child.killed; i += 1) {
          child.stdout.write(p.stream.chunk)
          await new Promise((resolve) => setImmediate(resolve))
        }
      } else if (p.out) {
        child.stdout.write(p.out)
      }
      if (child.killed) return
      child.stderr.end()
      child.stdout.once('end', () => child.emit('close', p.code ?? 0, null))
      child.stdout.end()
    })
    return child
  }
  return { spawnImpl, children }
}

/** Where Git for Windows puts the git on PATH: what a PATH lookup hands the adapter. */
const GIT_EXE = 'C:\\Program Files\\Git\\cmd\\git.exe'
const findGitExe = async () => GIT_EXE

/**
 * The node adapter over a scripted spawn, with a version cache of its own, so
 * no test sees another's version read (the default cache is the module's).
 */
function nodeRunGit(spawnImpl: unknown, findGit: (env: Record<string, string | undefined>) => Promise<string | null> = findGitExe) {
  return createNodeRunGit(spawnImpl as SpawnLike, findGit, new Map())
}

/** A repository with one commit and changes, answered through the node adapter. */
const readPlan = (args: readonly string[]): SpawnPlan => {
  if (same(args, ARGV_TOPLEVEL)) return { out: ROOT + '\n' }
  if (same(args, ARGV_VERIFY)) return { out: 'abc\n' }
  if (same(args, ARGV_BRANCH)) return { out: 'main\n' }
  if (same(args, ARGV_SHORT)) return { out: 'abc1234\n' }
  if (same(args, ARGV_NUMSTAT)) return { out: NUMSTAT }
  if (same(args, ARGV_PATCH)) return { out: PATCH }
  return { out: '' }
}
const SEVEN = [ARGV_TOPLEVEL, ARGV_VERIFY, ARGV_BRANCH, ARGV_SHORT, ARGV_NUMSTAT, ARGV_PATCH, ARGV_UNTRACKED]

test('stops reading at the byte cap, says it was cut, and kills the child', async () => {
  const MB = 1024 * 1024
  const chunk = Buffer.alloc(64 * 1024, 'x')
  const spawn = fakeSpawn((args) => {
    if (same(args, ARGV_TOPLEVEL)) return { out: ROOT + '\n' }
    if (same(args, ARGV_VERIFY)) return { out: 'abc\n' }
    if (same(args, ARGV_BRANCH)) return { out: 'main\n' }
    if (same(args, ARGV_SHORT)) return { out: 'abc1234\n' }
    if (same(args, ARGV_NUMSTAT)) return { out: NUMSTAT }
    if (same(args, ARGV_UNTRACKED)) return { out: '' }
    // The patch: three megabytes, far past the one megabyte cap.
    return { stream: { chunk, count: 48 } }
  })
  const { result } = await collect({ runGit: nodeRunGit(spawn.spawnImpl) })
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.ok(Buffer.byteLength(result.payload.patch, 'utf8') <= CHANGES_DEFAULT_CAPS.maxPatchBytes)
  assert.equal(result.payload.patch.length, MB, 'everything up to the cap is kept')
  assert.equal(result.payload.patchTruncated, true)
  assert.equal(result.payload.numstatTruncated, false)
  const patchChild = spawn.children.find((c) => c.args.includes('--no-color'))
  assert.ok(patchChild, 'the patch command ran')
  assert.equal(patchChild.child.killed, true, 'Git is killed at the cap, not left writing into a closed reader')
  assert.equal(spawn.children.filter((c) => c.child.killed).length, 1, 'only the child past its cap is killed')
  // The adapter runs `git` with the working folder it is given.
  assert.equal(spawn.children[0].cwd, WORKDIR)
})

test('at the byte cap the node adapter answers at once, even when the killed Git never closes its pipes', { timeout: 10_000 }, async () => {
  // Fix round w4 (R-6), as lane C does. The adapter killed the child at the
  // cap and then waited for 'close'. A kill ends Git for Windows' launcher,
  // but the git it started can hold the pipes for as long as it lives, so
  // that wait could last. At the cap the read already has all it will send:
  // it answers then, and closes its own end of stdout, so a grandchild still
  // writing fails its next write and ends.
  const MB = 1024 * 1024
  const chunk = Buffer.alloc(64 * 1024, 'x')
  const spawn = fakeSpawn(() => ({ stream: { chunk, count: 48 } }), () => new StubbornChild())
  const runGit = nodeRunGit(spawn.spawnImpl)
  const read = runGit(ARGV_PATCH, { cwd: ROOT, env: { ...BASE_ENV }, maxBytes: MB, signal: new AbortController().signal })
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<'still waiting'>((resolve) => {
    timer = setTimeout(() => resolve('still waiting'), 2000)
  })
  const run = await Promise.race([read, late])
  clearTimeout(timer)
  assert.notEqual(run, 'still waiting', 'the read answers at the cap, never waiting on a close that does not come')
  if (run === 'still waiting') return
  assert.equal(run.truncated, true)
  assert.equal(run.stdout.length, MB, 'everything up to the cap is kept')
  assert.equal(run.code, null, 'a read cut at the cap has no exit code')
  assert.deepEqual(spawn.children.map((c) => c.args), [ARGV_VERSION, ARGV_PATCH], 'the version read, then the patch')
  const patchChild = spawn.children[1]
  assert.equal(patchChild.child.killed, true, 'Git is still told to stop')
  assert.equal(patchChild.child.stdout.destroyed, true, 'our end of stdout is closed')
})

test('the node adapter reads a spawn ENOENT as Git missing, the version read\'s too', async () => {
  const spawn = fakeSpawn(() => ({ error: 'ENOENT' }))
  const { result } = await collect({ runGit: nodeRunGit(spawn.spawnImpl) })
  assert.deepEqual(result, emptyAnswer('git_missing', 'services'))
  // Fix round w5: the version read is the first spawn now, and its ENOENT is Git missing just the same.
  const first = fakeSpawn(() => ({ out: ROOT + '\n' }), undefined, { error: 'ENOENT' })
  const missing = await collect({ runGit: nodeRunGit(first.spawnImpl) })
  assert.deepEqual(missing.result, emptyAnswer('git_missing', 'services'))
  assert.deepEqual(first.children.map((c) => c.args), [ARGV_VERSION], 'nothing runs after a version read that could not start')
})

// Review round 1 (D-R2). spawn('git', ..., { cwd }) on Windows looks in cwd
// FIRST: libuv's search_path tries the current directory (git, git.com, then
// git.exe) before any PATH entry, and uv_spawn hands it the child's cwd.
// Measured on this machine (node 24.16.0 and bun 1.3.9, whose async spawn the
// daemon uses): a copy of the runtime saved as git.exe in the folder answered
// `git --version` with the runtime's own version. The agent writes that folder;
// the owner's panel must never run what it put there. So the adapter runs the
// Git that PATH names, by its absolute path.

test('the node adapter runs the Git that PATH names by its absolute path, never a bare git a folder could answer', async () => {
  const asked: Array<Record<string, string | undefined>> = []
  const spawn = fakeSpawn(readPlan)
  const { result } = await collect({
    runGit: nodeRunGit(spawn.spawnImpl, async (env) => {
      asked.push(env)
      return GIT_EXE
    }),
  })
  assert.equal(result.ok && result.payload.state, 'ok')
  assert.deepEqual(spawn.children.map((c) => c.args), [ARGV_VERSION, ...SEVEN], 'the version read, then the seven')
  assert.deepEqual(
    spawn.children.map((c) => c.cmd),
    Array(8).fill(GIT_EXE),
    'every command runs the absolute path, never a bare name the working folder could answer',
  )
  assert.equal(asked.length, 1, 'PATH is looked up once per read')
  assert.equal(asked[0].PATH, '/usr/bin', 'with the environment Git gets')
})

test('finds Git on the absolute PATH entries only, in order; an empty or relative entry, which names the folder Git runs in, is never looked at', async () => {
  // Worst case: EVERY candidate a lookup could build exists and runs, the
  // planted ones included. Only an absolute entry may answer.
  const probe = (absent: string[]) => {
    const probed: string[] = []
    const isRunnable = async (path: string) => {
      probed.push(path)
      return !absent.includes(path)
    }
    return { probed, isRunnable }
  }
  // Windows: the variable is spelled Path, entries may be quoted, and a drive
  // relative entry (C:tools) or a rooted one without a drive (\tools) is relative too.
  const w = probe(['D:\\empty\\git.exe'])
  const onWindows = createFindGit({ platform: 'win32', isRunnable: w.isRunnable })
  const winPath = ['.', '', 'bin', 'C:tools', '\\tools', 'D:\\empty\\', ' "C:\\Program Files\\Git\\cmd" ', 'E:\\later'].join(';')
  assert.equal(await onWindows({ Path: winPath }), 'C:\\Program Files\\Git\\cmd\\git.exe')
  assert.deepEqual(w.probed, ['D:\\empty\\git.exe', 'C:\\Program Files\\Git\\cmd\\git.exe'])
  // A UNC entry is absolute.
  const u = probe([])
  assert.equal(
    await createFindGit({ platform: 'win32', isRunnable: u.isRunnable })({ PATH: '.;\\\\server\\share\\git\\cmd' }),
    '\\\\server\\share\\git\\cmd\\git.exe',
  )
  // POSIX: an empty entry and . both mean the current folder.
  const p = probe(['/usr/local/bin/git'])
  const onPosix = createFindGit({ platform: 'linux', isRunnable: p.isRunnable })
  assert.equal(await onPosix({ PATH: ':.:bin:./tools:/usr/local/bin/:/usr/bin:/bin' }), '/usr/bin/git')
  assert.deepEqual(p.probed, ['/usr/local/bin/git', '/usr/bin/git'])
  // Only relative entries, or no PATH at all: no Git, and nothing looked at.
  const none = probe([])
  assert.equal(await createFindGit({ platform: 'win32', isRunnable: none.isRunnable })({ Path: '.;bin;;C:rel' }), null)
  assert.equal(await createFindGit({ platform: 'linux', isRunnable: none.isRunnable })({ PATH: ':.:bin' }), null)
  assert.equal(await createFindGit({ platform: 'linux', isRunnable: none.isRunnable })({}), null)
  assert.deepEqual(none.probed, [])
})

test('a PATH with no Git answers git_missing and starts nothing', async () => {
  const spawn = fakeSpawn(() => ({ out: ROOT + '\n' }))
  const { result } = await collect({ runGit: createNodeRunGit(spawn.spawnImpl as never, async () => null) })
  assert.deepEqual(result, emptyAnswer('git_missing', 'services'))
  assert.equal(spawn.children.length, 0, 'nothing is started when no PATH entry holds Git')
})

// ---------------------------------------------------------------------------
// the Git floor (fix round w5, W4-N3)
// ---------------------------------------------------------------------------

// Before Git 2.36, core.fsmonitor was a hook path only, so the -c
// core.fsmonitor=false every command carries (fix round w4, F1) names a
// program called "false" for Git to run. So the adapter reads `git version`
// first, and a Git below 2.36, or a version it cannot read, is refused in
// plain words with nothing else run. Only an accepted Git is kept, once per
// Git path; a refusal is read again at the next read (fix round w6, as lane C
// does), so an owner who updates Git needs no daemon restart.

test('a Git older than 2.36, or a version that cannot be read, is refused in plain words and nothing else runs; 2.36 and later read', async () => {
  const answers: Array<[SpawnPlan, 'refused' | 'read']> = [
    [{ out: 'git version 2.35.1\n' }, 'refused'],
    [{ out: 'git version 2.35.9.windows.2\n' }, 'refused'],
    // 4 is below 36: the parts compare as numbers, never as text.
    [{ out: 'git version 2.4.0\n' }, 'refused'],
    [{ out: 'git version 1.99.0\n' }, 'refused'],
    [{ out: 'git version 2.36.0\n' }, 'read'],
    [{ out: MODERN_GIT }, 'read'],
    [{ out: 'git version 2.39.3 (Apple Git-145)\n' }, 'read'],
    [{ out: 'git version 3.0.0\n' }, 'read'],
    // Not a version Git prints: refused.
    [{ out: 'git version\n' }, 'refused'],
    [{ out: 'git version 2.x\n' }, 'refused'],
    [{ out: 'hello\n' }, 'refused'],
    [{ out: '' }, 'refused'],
    // A version read that fails is refused too, whatever it printed.
    [{ out: MODERN_GIT, code: 1 }, 'refused'],
  ]
  for (const [version, want] of answers) {
    const label = JSON.stringify(version)
    const spawn = fakeSpawn(readPlan, undefined, version)
    const { result } = await collect({ runGit: nodeRunGit(spawn.spawnImpl) })
    if (want === 'refused') {
      assert.deepEqual(result, TOO_OLD, label)
      assert.deepEqual(spawn.children.map((c) => c.args), [ARGV_VERSION], `${label}: no other command runs`)
    } else {
      assert.equal(result.ok && result.payload.state, 'ok', `${label}: ${JSON.stringify(result)}`)
      assert.deepEqual(spawn.children.map((c) => c.args), [ARGV_VERSION, ...SEVEN], label)
    }
    // The version read runs in the working folder, by the same absolute path.
    assert.equal(spawn.children[0].cwd, WORKDIR, label)
    assert.equal(spawn.children[0].cmd, GIT_EXE, label)
  }
})

test('the Git version is read once per Git path while it is accepted; a refusal and a version read that could not start are not kept', async () => {
  // server.ts makes one adapter per read; the version is kept across them.
  const versions = new Map()
  const spawn = fakeSpawn(readPlan)
  // Two reads at once share one version read.
  const both = await Promise.all([0, 1].map(() => collect({ runGit: createNodeRunGit(spawn.spawnImpl as never, findGitExe, versions) })))
  for (const { result } of both) assert.equal(result.ok && result.payload.state, 'ok')
  // And two more, one after the other, read none.
  for (let i = 0; i < 2; i += 1) {
    const { result } = await collect({ runGit: createNodeRunGit(spawn.spawnImpl as never, findGitExe, versions) })
    assert.equal(result.ok && result.payload.state, 'ok')
  }
  const OTHER_GIT = 'D:\\PortableGit\\cmd\\git.exe'
  await collect({ runGit: createNodeRunGit(spawn.spawnImpl as never, async () => OTHER_GIT, versions) })
  assert.deepEqual(
    spawn.children.filter((c) => same(c.args, ARGV_VERSION)).map((c) => c.cmd),
    [GIT_EXE, OTHER_GIT],
    'one version read per Git path, across reads',
  )
  assert.equal(spawn.children.length, 2 + 5 * 7)
  assert.equal(versions.size, 2, 'each accepted Git path is kept')

  // A Git below the floor is refused and nothing else ever runs. Two reads at
  // once share the one version read they both wait on, but the refusal is
  // not kept: the next read asks again (fix round w6).
  const old = fakeSpawn(readPlan, undefined, { out: 'git version 2.35.1\n' })
  const oldVersions = new Map()
  const together = await Promise.all([0, 1].map(() => collect({ runGit: createNodeRunGit(old.spawnImpl as never, findGitExe, oldVersions) })))
  for (const { result } of together) assert.deepEqual(result, TOO_OLD)
  assert.deepEqual(old.children.map((c) => c.args), [ARGV_VERSION], 'two reads at once share one version read')
  const later = await collect({ runGit: createNodeRunGit(old.spawnImpl as never, findGitExe, oldVersions) })
  assert.deepEqual(later.result, TOO_OLD)
  assert.deepEqual(
    old.children.map((c) => c.args),
    [ARGV_VERSION, ARGV_VERSION],
    'a refusal is not kept: the next read asks again, and nothing else runs',
  )
  assert.equal(oldVersions.size, 0, 'no refusal stays in the cache')

  // A version read that could not start says nothing about the Git: the next read asks again.
  let starts = 0
  const flaky = fakeSpawn(readPlan, undefined, () => (starts++ === 0 ? { error: 'EAGAIN' } : { out: MODERN_GIT }))
  const flakyVersions = new Map()
  await assert.rejects(collect({ runGit: createNodeRunGit(flaky.spawnImpl as never, findGitExe, flakyVersions) }), /EAGAIN/)
  const again = await collect({ runGit: createNodeRunGit(flaky.spawnImpl as never, findGitExe, flakyVersions) })
  assert.equal(again.result.ok && again.result.payload.state, 'ok')
  assert.deepEqual(flaky.children.map((c) => c.args), [ARGV_VERSION, ARGV_VERSION, ...SEVEN])
})

test('a Git refused at one read is asked again at the next, so an owner who updates Git reads without a restart', async () => {
  // Fix round w6, parity with lane C: only an accepted Git is kept. The owner
  // reads the refusal, updates Git in place (the same path on PATH) and opens
  // the panel again; the daemon, still running, must see the new Git.
  let version: SpawnPlan = { out: 'git version 2.35.1\n' }
  const spawn = fakeSpawn(readPlan, undefined, () => version)
  const versions = new Map()
  const first = await collect({ runGit: createNodeRunGit(spawn.spawnImpl as never, findGitExe, versions) })
  assert.deepEqual(first.result, TOO_OLD, 'the old Git is refused')
  assert.deepEqual(spawn.children.map((c) => c.args), [ARGV_VERSION], 'nothing else ran')

  version = { out: MODERN_GIT }
  const second = await collect({ runGit: createNodeRunGit(spawn.spawnImpl as never, findGitExe, versions) })
  assert.equal(second.result.ok && second.result.payload.state, 'ok', `the updated Git reads: ${JSON.stringify(second.result)}`)
  assert.deepEqual(spawn.children.map((c) => c.args), [ARGV_VERSION, ARGV_VERSION, ...SEVEN], 'its version read again, then the seven')

  // The acceptance is kept: a third read asks no version.
  const third = await collect({ runGit: createNodeRunGit(spawn.spawnImpl as never, findGitExe, versions) })
  assert.equal(third.result.ok && third.result.payload.state, 'ok')
  assert.deepEqual(spawn.children.map((c) => c.args), [ARGV_VERSION, ARGV_VERSION, ...SEVEN, ...SEVEN], 'an accepted Git is kept')
  assert.ok(spawn.children.every((c) => c.cmd === GIT_EXE), 'every command by the same absolute path')
})

// ---------------------------------------------------------------------------
// untracked files
// ---------------------------------------------------------------------------

test('reads the first 20 untracked regular files: text, binary by a NUL, too large by size, a symlink as binary', async () => {
  const withNul = Buffer.from('PNG\0\0header')
  const lateNul = Buffer.concat([Buffer.alloc(8000, 'a'), Buffer.from('\0tail')])
  const edge = Buffer.alloc(CHANGES_DEFAULT_CAPS.maxUntrackedTextBytes, 'e')
  const names = ['notes.md', 'blob.bin', 'big.log', 'link', 'late.txt', 'edge.txt', 'gone.txt', 'dir']
  for (let i = 1; names.length < 23; i += 1) names.push(`more/f${String(i).padStart(2, '0')}.txt`)
  const entries: Record<string, MemEntry> = {
    [`${ROOT}/notes.md`]: { kind: 'file', data: Buffer.from('# Notes\nsecond line\n') },
    [`${ROOT}/blob.bin`]: { kind: 'file', data: withNul },
    [`${ROOT}/big.log`]: { kind: 'file', size: 70_000 },
    [`${ROOT}/link`]: { kind: 'symlink', size: 11 },
    [`${ROOT}/late.txt`]: { kind: 'file', data: lateNul },
    [`${ROOT}/edge.txt`]: { kind: 'file', data: edge },
    [`${ROOT}/dir`]: { kind: 'dir', size: 0 },
  }
  for (const n of names.slice(8)) entries[`${ROOT}/${n}`] = { kind: 'file', data: Buffer.from(`${n}\n`) }
  const mem = memFs(entries)
  const list = names.join('\0') + '\0'
  const { result } = await collect({ fs: mem.fs, reply: repoReply([[ARGV_UNTRACKED, ok(list)]]) })
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.payload.untracked, list, 'the raw list is sent whole')
  const expected = [
    { path: 'notes.md', bytes: 20, text: '# Notes\nsecond line\n' },
    { path: 'blob.bin', bytes: withNul.length, binary: true },
    { path: 'big.log', bytes: 70_000 },
    { path: 'link', bytes: 11, binary: true },
    { path: 'late.txt', bytes: lateNul.length, text: lateNul.toString('utf8') },
    { path: 'edge.txt', bytes: edge.length, text: edge.toString('utf8') },
    { path: 'gone.txt', bytes: 0 },
    { path: 'dir', bytes: 0, binary: true },
    ...names.slice(8, 20).map((n) => ({ path: n, bytes: n.length + 1, text: `${n}\n` })),
  ]
  assert.deepEqual(result.payload.untrackedFiles, expected)
  assert.equal(result.payload.untrackedFiles.length, 20)
  // Names 21 to 23 are never touched: the backend lists them as not read.
  assert.equal(mem.lstats.length, 20)
  for (const n of names.slice(20)) assert.ok(!mem.lstats.includes(`${ROOT}/${n}`))
  // A file too large, a symlink and a folder are never opened.
  for (const n of ['big.log', 'link', 'dir']) {
    assert.ok(!mem.events.some(([, p]) => p === `${ROOT}/${n}`), `${n} was opened`)
    assert.ok(!mem.reads.some((r) => r.path === `${ROOT}/${n}`), `${n} was read`)
  }
})

test('an untracked file is checked through its own handle before any byte is read, and read only while it is the file the lstat saw, within the cap', async () => {
  // Review round 1 (D-R3), then fix round w4 (F7). D-R3 put the read on one
  // handle, but the handle read the text cap and one byte BEFORE anything
  // checked that it was still the file the lstat saw: a name swapped for a
  // link to a big file, or for a device, was read, though not sent. Now the
  // open handle is fstat'd first, and nothing is read from one that is another
  // file, not a regular file, or already past the cap. What is read is at most
  // the cap and one byte, and every handle is closed.
  const max = CHANGES_DEFAULT_CAPS.maxUntrackedTextBytes
  const mem = memFs({
    // 40 KB at the lstat, 500 KB by the fstat: its size, nothing read.
    [`${ROOT}/grows.log`]: { kind: 'file', size: 40_000, ino: 11, open: { kind: 'file', data: Buffer.alloc(500_000, 'g'), ino: 11 } },
    // 40 KB at the lstat and the fstat, 500 KB by the read: one bounded read, its size only.
    [`${ROOT}/grows-late.log`]: {
      kind: 'file',
      size: 40_000,
      ino: 15,
      open: { kind: 'file', size: 40_000, data: Buffer.alloc(500_000, 'h'), ino: 15 },
    },
    // Another file put in its place (a symlink followed, on a host with no O_NOFOLLOW): a different file id.
    [`${ROOT}/swapped.txt`]: {
      kind: 'file',
      size: 40,
      ino: 12,
      open: { kind: 'file', data: Buffer.from('the target of a link put in its place\n'), ino: 99 },
    },
    // Swapped for a device on a host that reports no file id: only the kind tells.
    [`${ROOT}/fifo`]: { kind: 'file', size: 40, ino: 13, open: { kind: 'device', data: Buffer.alloc(200_000), ino: 0 } },
    [`${ROOT}/steady.md`]: { kind: 'file', data: Buffer.from('# Steady\n'), ino: 14 },
  })
  const names = ['grows.log', 'grows-late.log', 'swapped.txt', 'fifo', 'steady.md']
  const { result } = await collect({ fs: mem.fs, reply: repoReply([[ARGV_UNTRACKED, ok(names.join('\0') + '\0')]]) })
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.deepEqual(result.payload.untrackedFiles, [
    { path: 'grows.log', bytes: 500_000 },
    { path: 'grows-late.log', bytes: max + 1 },
    { path: 'swapped.txt', bytes: 40 },
    { path: 'fifo', bytes: 40 },
    { path: 'steady.md', bytes: 9, text: '# Steady\n' },
  ])
  // The point of F7: no byte of a swapped name, a device, or a file already
  // past the cap is read at all, not only kept out of the answer.
  assert.deepEqual(
    mem.reads,
    [
      { path: `${ROOT}/grows-late.log`, maxBytes: max + 1 },
      { path: `${ROOT}/steady.md`, maxBytes: max + 1 },
    ],
    'a read happens only on the same regular file within the cap, and asks for the cap and one byte',
  )
  const steps = (name: string) => mem.events.filter(([, p]) => p === `${ROOT}/${name}`).map(([step]) => step)
  assert.deepEqual(
    names.map((n) => [n, steps(n)]),
    [
      ['grows.log', ['open', 'fstat', 'close']],
      ['grows-late.log', ['open', 'fstat', 'read', 'close']],
      ['swapped.txt', ['open', 'fstat', 'close']],
      ['fifo', ['open', 'fstat', 'close']],
      ['steady.md', ['open', 'fstat', 'read', 'close']],
    ],
    'each handle is fstat\'d before its read, and closed',
  )
  assert.deepEqual(mem.wholeReads, [], 'no untracked file is ever read whole')
})

test('a name the cut list did not finish is not read', async () => {
  const mem = memFs({ [`${ROOT}/a.txt`]: { kind: 'file', data: Buffer.from('a\n') } })
  const { result } = await collect({
    fs: mem.fs,
    reply: repoReply([[ARGV_UNTRACKED, { code: null, stdout: Buffer.from('a.txt\0b-half-na'), truncated: true }]]),
  })
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.payload.untrackedTruncated, true)
  assert.deepEqual(result.payload.untrackedFiles, [{ path: 'a.txt', bytes: 2, text: 'a\n' }])
  assert.deepEqual(mem.lstats, [`${ROOT}/a.txt`])
})

// ---------------------------------------------------------------------------
// caps and budget
// ---------------------------------------------------------------------------

test('takes caps from the frame, never above the defaults', async () => {
  // The backend's CHANGES_FRAME_PAYLOAD numbers, written out.
  assert.deepEqual(
    { ...CHANGES_DEFAULT_CAPS },
    {
      maxPatchBytes: 1_048_576,
      maxNumstatBytes: 262_144,
      maxUntrackedListBytes: 65_536,
      maxUntrackedTextFiles: 20,
      maxUntrackedTextBytes: 65_536,
      budgetMs: 10_000,
    },
  )
  assert.ok(Object.isFrozen(CHANGES_DEFAULT_CAPS))
  assert.deepEqual(readCaps({ maxPatchBytes: 999_999_999 }), { ...CHANGES_DEFAULT_CAPS })
  assert.deepEqual(readCaps(undefined), { ...CHANGES_DEFAULT_CAPS })
  assert.deepEqual(readCaps(null), { ...CHANGES_DEFAULT_CAPS })
  assert.deepEqual(readCaps([]), { ...CHANGES_DEFAULT_CAPS })
  for (const bad of [0, -5, 2.5, '1000', null, true, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(readCaps({ maxPatchBytes: bad }).maxPatchBytes, 1_048_576, `${String(bad)} is not a cap`)
  }
  assert.deepEqual(
    readCaps({
      scope: 'uncommitted',
      maxPatchBytes: 1000,
      maxNumstatBytes: 2000,
      maxUntrackedListBytes: 3000,
      maxUntrackedTextFiles: 4,
      maxUntrackedTextBytes: 5000,
      budgetMs: 6000,
      extra: 1,
    }),
    {
      maxPatchBytes: 1000,
      maxNumstatBytes: 2000,
      maxUntrackedListBytes: 3000,
      maxUntrackedTextFiles: 4,
      maxUntrackedTextBytes: 5000,
      budgetMs: 6000,
    },
  )
  assert.equal(readCaps({ maxUntrackedTextFiles: 21 }).maxUntrackedTextFiles, 20)
  assert.equal(readCaps({ budgetMs: 60_000 }).budgetMs, 10_000)
  // And the collector uses what it is given.
  const { calls } = await collect({ caps: readCaps({ maxNumstatBytes: 10, maxPatchBytes: 20, maxUntrackedListBytes: 30 }) })
  assert.deepEqual(calls.slice(4).map((c) => c.maxBytes), [10, 20, 30])
})

test('past the budget it answers too_slow', { timeout: 5000 }, async () => {
  let aborted = false
  const started = Date.now()
  const { result, calls } = await collect({
    caps: readCaps({ budgetMs: 50 }),
    reply: async (args, signal) => {
      if (!same(args, ARGV_PATCH)) return repoReply()(args)
      // Git hangs on the patch until the collector gives up on it.
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      aborted = true
      return { code: null, aborted: true }
    },
  })
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.code, 'too_slow')
  assert.ok(result.message.length > 0 && result.message.length <= 300)
  assert.ok(aborted, 'the running Git child was told to stop')
  assert.ok(Date.now() - started < 3000, 'the answer came at the budget, not after it')
  assert.ok(!calls.some((c) => same(c.args, ARGV_UNTRACKED)), 'nothing more runs past the budget')
})

// ---------------------------------------------------------------------------
// the folder
// ---------------------------------------------------------------------------

test('sends the basename, never the absolute path', async () => {
  const { result } = await collect()
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.payload.folder, 'billing')
  const wire = JSON.stringify(result.payload)
  assert.ok(!wire.includes('E:/agents'), 'the root never rides the answer')
  assert.ok(!wire.includes(WORKDIR))
  // A root at the top of a drive, a trailing slash, and a Windows working folder.
  // Each working folder sits inside the root Git prints (fix round w5, W4-N4: any other root is refused).
  const drive = await collect({ workdir: 'D:/billing-export/api', reply: repoReply([[ARGV_TOPLEVEL, ok('D:/billing-export/\n')]]) })
  assert.equal(drive.result.ok && drive.result.payload.folder, 'billing-export')
  const notGit = await collect({
    workdir: 'C:\\Users\\user\\agents\\nova\\',
    reply: () => ({ code: 128, stderr: 'fatal: not a git repository' }),
  })
  assert.equal(notGit.result.ok && notGit.result.payload.folder, 'nova')
  // At most 120 characters.
  const long = 'r'.repeat(200)
  const longRoot = await collect({ workdir: `E:/${long}/sub`, reply: repoReply([[ARGV_TOPLEVEL, ok(`E:/${long}\n`)]]) })
  assert.equal(longRoot.result.ok && longRoot.result.payload.folder, 'r'.repeat(120))
})

test('never uses process.cwd(): the folder is the one it is given', async () => {
  const source = readFileSync(new URL('../lib/git-changes.ts', import.meta.url), 'utf8')
  assert.ok(!source.includes('process.cwd'), 'process.cwd() is the plugin cache on a marketplace install')
  const { calls } = await collect({ workdir: 'Z:/elsewhere/agent' })
  assert.equal(calls[0].cwd, 'Z:/elsewhere/agent')
})

// ---------------------------------------------------------------------------
// real Git, one scratch repository per test (skipped on a host without Git)
// ---------------------------------------------------------------------------

const HAS_GIT = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0

/**
 * A scratch repository isolated from the host's Git config: no system config,
 * and a global config of its own that trusts the scratch folder (a Windows
 * temp folder can read as another owner's while an antivirus scan holds it,
 * and Git then refuses it as "dubious ownership").
 */
function scratchRepo() {
  const base = mkdtempSync(join(tmpdir(), 'hoai-changes-'))
  const repo = join(base, 'repo')
  mkdirSync(join(repo, 'dir'), { recursive: true })
  const globalConfig = join(base, 'gitconfig')
  writeFileSync(globalConfig, '[safe]\n\tdirectory = *\n')
  const env: Record<string, string | undefined> = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig }
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[k]
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: repo, env: env as NodeJS.ProcessEnv, encoding: 'utf8' })
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`)
    return r.stdout
  }
  const commitAll = () => {
    git('add', '-A')
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '-m', 'init')
  }
  // Windows can hold a just closed file for a moment (an antivirus scan): retry, and never fail a test on its cleanup.
  const remove = (t: { diagnostic: (msg: string) => void }) => {
    try {
      rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
    } catch (err) {
      t.diagnostic(`scratch folder left behind: ${base} (${(err as Error).message})`)
    }
  }
  // A real read on a busy machine: the budget is the test timeout's, not the frame's.
  const read = (workdir: string) =>
    collectChanges({
      workdir,
      caps: { ...CHANGES_DEFAULT_CAPS, budgetMs: 60_000 },
      runGit: createNodeRunGit(),
      fs: nodeChangesFs,
      now: () => NOW,
      env,
    })
  return { base, repo, env, git, commitAll, remove, read }
}

const indexHash = (repo: string) => createHash('sha256').update(readFileSync(join(repo, '.git', 'index'))).digest('hex')

test('reads a real repository with real Git from a subfolder, and leaves its index as it was', { skip: !HAS_GIT, timeout: 120_000 }, async (t) => {
  const s = scratchRepo()
  try {
    s.git('init', '-q', '-b', 'main')
    writeFileSync(join(s.repo, 'a.txt'), 'one\ntwo\n')
    writeFileSync(join(s.repo, 'b.txt'), 'gone soon\n')
    writeFileSync(join(s.repo, 'dir', 'c.txt'), 'same\n')
    s.commitAll()
    writeFileSync(join(s.repo, 'a.txt'), 'one\n2\n')
    rmSync(join(s.repo, 'b.txt'))
    writeFileSync(join(s.repo, 'new.md'), 'hello\n')
    // Same content, a new time: the stat refresh a diff does by default would
    // rewrite the index here.
    writeFileSync(join(s.repo, 'dir', 'c.txt'), 'same\n')
    const later = new Date(Date.now() + 60_000)
    utimesSync(join(s.repo, 'dir', 'c.txt'), later, later)
    const before = indexHash(s.repo)
    const result = await s.read(join(s.repo, 'dir'))
    assert.equal(indexHash(s.repo), before, 'the index is byte for byte what it was')
    assert.equal(result.ok, true)
    if (!result.ok) return
    const p = result.payload
    assert.equal(p.state, 'ok')
    assert.equal(p.folder, 'repo')
    assert.equal(p.branch, 'main')
    assert.match(p.head ?? '', /^[0-9a-f]{7,40}$/)
    assert.equal(p.numstat, '1\t1\ta.txt\x000\t1\tb.txt\x00')
    assert.ok(p.patch.includes('diff --git a/a.txt b/a.txt\n'), p.patch)
    assert.ok(p.patch.includes('+++ /dev/null\n') || p.patch.includes('deleted file mode'), 'the delete is in the patch')
    assert.equal(p.untracked, 'new.md\x00', 'root relative, from the subfolder too')
    assert.deepEqual(p.untrackedFiles, [{ path: 'new.md', bytes: 6, text: 'hello\n' }])
  } finally {
    s.remove(t)
  }
})

test("real Git writes a/ and b/ on a host that sets other prefixes, a top folder named b included", { skip: !HAS_GIT, timeout: 120_000 }, async (t) => {
  const s = scratchRepo()
  try {
    s.git('init', '-q', '-b', 'main')
    mkdirSync(join(s.repo, 'b'), { recursive: true })
    writeFileSync(join(s.repo, 'a.txt'), 'one\n')
    writeFileSync(join(s.repo, 'b', 'z.txt'), 'zed\n')
    s.commitAll()
    writeFileSync(join(s.repo, 'a.txt'), 'two\n')
    writeFileSync(join(s.repo, 'b', 'z.txt'), 'zee\n')
    // One host config at a time, in the repository's own config.
    const hosts: Array<[string, string[][]]> = [
      ['diff.mnemonicPrefix', [['config', 'diff.mnemonicPrefix', 'true']]],
      ['diff.noprefix', [['config', '--unset', 'diff.mnemonicPrefix'], ['config', 'diff.noprefix', 'true']]],
      [
        'diff.srcPrefix and diff.dstPrefix',
        [['config', '--unset', 'diff.noprefix'], ['config', 'diff.srcPrefix', 'old/'], ['config', 'diff.dstPrefix', 'new/']],
      ],
    ]
    for (const [name, settings] of hosts) {
      for (const setting of settings) s.git(...setting)
      const result = await s.read(s.repo)
      assert.equal(result.ok, true, name)
      if (!result.ok) continue
      const headers = result.payload.patch.split('\n').filter((l) => /^(diff --git |--- |\+\+\+ )/.test(l))
      assert.deepEqual(
        headers,
        [
          'diff --git a/a.txt b/a.txt',
          '--- a/a.txt',
          '+++ b/a.txt',
          'diff --git a/b/z.txt b/b/z.txt',
          '--- a/b/z.txt',
          '+++ b/b/z.txt',
        ],
        `${name}: ${headers.join(' | ')}`,
      )
    }
  } finally {
    s.remove(t)
  }
})

// Lane C's review (P7 stage 3, C-R3), on this daemon: a moved submodule under a
// host's diff.submodule=log or =diff. The repository's one change is
// vendor/lib, an embedded repository recorded at its first commit and then
// moved on to a second one. The setting goes in the scratch global config,
// where a host's own would be.
for (const setting of ['log', 'diff']) {
  test(`real Git: a host with diff.submodule=${setting} set still writes a moved submodule as its own a/ b/ section`, { skip: !HAS_GIT, timeout: 120_000 }, async (t) => {
    const s = scratchRepo()
    try {
      s.git('init', '-q', '-b', 'main')
      writeFileSync(join(s.repo, 'a.txt'), 'one\n')
      s.git('init', '-q', '-b', 'main', 'vendor/lib')
      const inner = (...args: string[]) => s.git('-C', 'vendor/lib', ...args)
      const innerCommit = (message: string) =>
        inner('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '-a', '-m', message)
      writeFileSync(join(s.repo, 'vendor', 'lib', 'lib.txt'), 'v1\n')
      inner('add', 'lib.txt')
      innerCommit('lib one')
      const first = inner('rev-parse', 'HEAD').trim()
      s.commitAll()
      writeFileSync(join(s.repo, 'vendor', 'lib', 'lib.txt'), 'v2\n')
      innerCommit('lib two')
      const second = inner('rev-parse', 'HEAD').trim()
      writeFileSync(join(s.base, 'gitconfig'), `[safe]\n\tdirectory = *\n[diff]\n\tsubmodule = ${setting}\n`)

      // The control, so this case can fail: the same patch WITHOUT the short
      // format, under the same setting and the collector's own variables,
      // writes Git's "Submodule vendor/lib ..." line, which starts no section.
      const control = spawnSync('git', ARGV_PATCH.filter((a) => a !== '--submodule=short'), {
        cwd: s.repo,
        env: { ...s.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' } as NodeJS.ProcessEnv,
        encoding: 'utf8',
      })
      assert.equal(control.status, 0, control.stderr)
      assert.ok(
        control.stdout.split(/\r?\n/).some((l) => l.startsWith('Submodule vendor/lib ')),
        `the host setting is in force: ${JSON.stringify(control.stdout)}`,
      )

      const result = await s.read(s.repo)
      assert.equal(result.ok, true)
      if (!result.ok) return
      const p = result.payload
      assert.equal(p.state, 'ok')
      const lines = p.patch.replace(/\r\n/g, '\n').split('\n')
      // One section, named by its own diff --git line, and nothing the
      // backend's splitter would hang on another file.
      assert.deepEqual(lines.filter((l) => l.startsWith('diff --git ')), ['diff --git a/vendor/lib b/vendor/lib'], p.patch)
      assert.deepEqual(lines.filter((l) => l.startsWith('Submodule ')), [], p.patch)
      assert.deepEqual(
        lines.filter((l) => /^(--- |\+\+\+ |[-+]Subproject commit )/.test(l)),
        ['--- a/vendor/lib', '+++ b/vendor/lib', `-Subproject commit ${first}`, `+Subproject commit ${second}`],
        p.patch,
      )
      assert.equal(p.numstat, '1\t1\tvendor/lib\x00')
      assert.equal(p.untracked, '')
    } finally {
      s.remove(t)
    }
  })
}

test("real Git: an fsmonitor hook the repository's own config names never runs", { skip: !HAS_GIT, timeout: 120_000 }, async (t) => {
  // Fix round w4 (F1), against real Git. The hook writes a marker file
  // outside the repository; if it ran, the marker is there.
  const s = scratchRepo()
  try {
    s.git('init', '-q', '-b', 'main')
    writeFileSync(join(s.repo, 'a.txt'), 'one\n')
    s.commitAll()
    writeFileSync(join(s.repo, 'a.txt'), 'two\n')
    writeFileSync(join(s.repo, 'new.md'), 'hello\n')
    const fwd = (p: string) => p.replace(/\\/g, '/')
    const marker = join(s.base, 'fsmonitor-ran.txt')
    const hook = join(s.base, 'fsmonitor-hook.sh')
    writeFileSync(hook, `#!/bin/sh\necho ran >> '${fwd(marker)}'\nexit 1\n`)
    chmodSync(hook, 0o755)
    s.git('config', 'core.fsmonitor', fwd(hook))
    // The control, so this case can fail: each command that reads the index,
    // WITHOUT the flag, under the collector's own variables, runs the hook.
    const withoutFlag = (argv: readonly string[]) => {
      const at = argv.indexOf('core.fsmonitor=false')
      return [...argv.slice(0, at - 1), ...argv.slice(at + 1)]
    }
    for (const argv of [ARGV_NUMSTAT, ARGV_PATCH, ARGV_UNTRACKED]) {
      rmSync(marker, { force: true })
      const control = spawnSync('git', withoutFlag(argv), {
        cwd: s.repo,
        env: { ...s.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' } as NodeJS.ProcessEnv,
        encoding: 'utf8',
      })
      assert.equal(control.status, 0, control.stderr)
      assert.ok(existsSync(marker), `the control ran the hook: git ${withoutFlag(argv).join(' ')}`)
    }
    rmSync(marker, { force: true })
    const result = await s.read(s.repo)
    assert.equal(existsSync(marker), false, `the hook ran during the read: ${existsSync(marker) ? readFileSync(marker, 'utf8') : ''}`)
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.payload.state, 'ok')
    assert.equal(result.payload.numstat, '1\t1\ta.txt\x00')
    assert.equal(result.payload.untracked, 'new.md\x00')
  } finally {
    s.remove(t)
  }
})

test('real Git on Windows: an override spelled another way never points Git at another repository', { skip: !HAS_GIT || process.platform !== 'win32', timeout: 120_000 }, async (t) => {
  // Fix round w4 (F5), against real Git on a Windows host (skipped elsewhere,
  // where Git reads only the capitals and the control below could not pass).
  const s = scratchRepo()
  try {
    s.git('init', '-q', '-b', 'agent-branch')
    writeFileSync(join(s.repo, 'a.txt'), 'one\n')
    s.commitAll()
    writeFileSync(join(s.repo, 'a.txt'), 'two\n')
    // Another repository, on a branch of its own, outside the agent's.
    const other = join(s.base, 'other')
    s.git('init', '-q', '-b', 'other-branch', other)
    writeFileSync(join(other, 'z.txt'), 'zed\n')
    s.git('-C', other, 'add', '-A')
    s.git('-C', other, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '-m', 'other')
    const env = { ...s.env, Git_Dir: join(other, '.git') }
    // The control, so this case can fail: Windows hands Git_Dir to Git as GIT_DIR.
    const control = spawnSync('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
      cwd: s.repo,
      env: env as NodeJS.ProcessEnv,
      encoding: 'utf8',
    })
    assert.equal(control.stdout.trim(), 'other-branch', `the control read the other repository: ${control.stderr}`)
    const result = await collectChanges({
      workdir: s.repo,
      caps: { ...CHANGES_DEFAULT_CAPS, budgetMs: 60_000 },
      runGit: createNodeRunGit(),
      fs: nodeChangesFs,
      now: () => NOW,
      env,
    })
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.payload.state, 'ok')
    assert.equal(result.payload.branch, 'agent-branch', 'the agent repository, never the one Git_Dir names')
    assert.equal(result.payload.folder, 'repo')
    assert.equal(result.payload.numstat, '1\t1\ta.txt\x00')
  } finally {
    s.remove(t)
  }
})

test('real Git: a git planted in the folder Git runs in is never the one that runs', { skip: !HAS_GIT, timeout: 120_000 }, async (t) => {
  // Review round 1 (D-R2), against the real node adapter and its real PATH
  // lookup. The planted binary is harmless (whoami on Windows, a script that
  // exits 3 elsewhere); if it ran, the first command would fail.
  const s = scratchRepo()
  try {
    s.git('init', '-q', '-b', 'main')
    writeFileSync(join(s.repo, 'a.txt'), 'one\n')
    s.commitAll()
    writeFileSync(join(s.repo, 'a.txt'), 'two\n')
    const win = process.platform === 'win32'
    // In the working folder (the first command) and at the root (every later one).
    for (const dir of [join(s.repo, 'dir'), s.repo]) {
      const planted = join(dir, win ? 'git.exe' : 'git')
      if (win) {
        copyFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe'), planted)
      } else {
        writeFileSync(planted, '#!/bin/sh\nexit 3\n')
        chmodSync(planted, 0o755)
      }
    }
    // Windows looks in the folder with no PATH entry asking it to; POSIX only
    // through a relative entry, so this host's PATH gains one.
    const env = win ? s.env : { ...s.env, PATH: `.:${s.env.PATH ?? ''}` }
    const result = await collectChanges({
      workdir: join(s.repo, 'dir'),
      caps: { ...CHANGES_DEFAULT_CAPS, budgetMs: 60_000 },
      runGit: createNodeRunGit(),
      fs: nodeChangesFs,
      now: () => NOW,
      env,
    })
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.payload.state, 'ok')
    assert.equal(result.payload.folder, 'repo')
    assert.equal(result.payload.branch, 'main')
    assert.equal(result.payload.numstat, '1\t1\ta.txt\x00')
  } finally {
    s.remove(t)
  }
})

/** A spawn that records each argv and then runs the real one. */
function recordingSpawn() {
  const argvs: string[][] = []
  const spawnImpl = ((cmd: string, args: readonly string[], options: Parameters<SpawnLike>[2]) => {
    argvs.push([...args])
    return nodeSpawn(cmd, args, options)
  }) as unknown as SpawnLike
  return { argvs, spawnImpl }
}

test('real Git: on a Git that knows GIT_NO_LAZY_FETCH, a partial clone never starts a fetch from its promisor remote during a read', { skip: !HAS_GIT, timeout: 120_000 }, async (t) => {
  // Fix round w5 (W4-N1), against real Git: a clone of a file:// source made
  // with --filter=blob:none and no checkout, so the object behind a.txt at
  // HEAD is not in it, and the index read from HEAD. The repository's own
  // config names the upload-pack program a fetch runs, a script that leaves a
  // marker outside the clone; if a fetch started, the marker is there.
  const s = scratchRepo()
  try {
    const run = (cwd: string, args: string[], extra: Record<string, string> = {}) => {
      const r = spawnSync('git', args, { cwd, env: { ...s.env, ...extra } as NodeJS.ProcessEnv, encoding: 'utf8' })
      assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`)
      return r.stdout
    }
    // Setup never fetches, so the object is still missing when the read starts.
    const setup = { GIT_NO_LAZY_FETCH: '1' }
    s.git('init', '-q', '-b', 'main')
    writeFileSync(join(s.repo, 'a.txt'), 'one\ntwo\n')
    s.commitAll()
    s.git('config', 'uploadpack.allowFilter', 'true')
    s.git('config', 'uploadpack.allowAnySHA1InWant', 'true')
    const blob = s.git('rev-parse', 'HEAD:a.txt').trim()
    const clone = join(s.base, 'clone')
    run(s.base, ['clone', '-q', '--no-checkout', '--filter=blob:none', pathToFileURL(s.repo).href, clone], setup)
    run(clone, ['read-tree', 'HEAD'], setup)
    const fwd = (p: string) => p.replace(/\\/g, '/')
    const marker = join(s.base, 'upload-pack-ran.txt')
    const wrapper = join(s.base, 'upload-pack.sh')
    writeFileSync(wrapper, `#!/bin/sh\necho ran >> '${fwd(marker)}'\nexec git upload-pack "$@"\n`)
    run(clone, ['config', 'remote.origin.uploadpack', `sh '${fwd(wrapper)}'`])
    writeFileSync(join(clone, 'a.txt'), 'one\n2\n')
    const present = () =>
      spawnSync('git', ['cat-file', '-e', blob], { cwd: clone, env: { ...s.env, ...setup } as NodeJS.ProcessEnv }).status === 0
    assert.equal(run(clone, ['config', 'remote.origin.promisor']).trim(), 'true', 'a partial clone')
    assert.equal(present(), false, 'the object behind a.txt at HEAD is not in the clone')

    let outcome: unknown
    try {
      outcome = await s.read(clone)
    } catch (err) {
      outcome = err
    }
    assert.equal(existsSync(marker), false, `the read started a fetch from the promisor remote: ${JSON.stringify(outcome)}`)
    assert.equal(present(), false, 'the missing object is still missing')
    assert.ok(
      outcome instanceof Error && /exited 128/.test(outcome.message),
      `a read that needs a missing object fails, it never fetches it: ${outcome instanceof Error ? outcome.message : JSON.stringify(outcome)}`,
    )

    // The control, so this case can fail: the collector's numstat under its
    // other variables, without GIT_NO_LAZY_FETCH, fetches the object and runs
    // the program the repository's config names.
    const env = { ...s.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' } as Record<string, string | undefined>
    delete env.GIT_NO_LAZY_FETCH
    const control = spawnSync('git', ARGV_NUMSTAT, { cwd: clone, env: env as NodeJS.ProcessEnv, encoding: 'utf8' })
    assert.equal(control.status, 0, control.stderr)
    assert.equal(control.stdout, '1\t1\ta.txt\x00')
    assert.ok(existsSync(marker), 'the control ran the upload-pack program the repository names')
    assert.equal(present(), true, 'the control fetched the object')
  } finally {
    s.remove(t)
  }
})

test("real Git: this host's Git passes the 2.36 floor, and its version is read once per Git path", { skip: !HAS_GIT, timeout: 120_000 }, async (t) => {
  // Fix round w5 (W4-N3), against this host's Git through the real PATH lookup.
  const hostVersion = spawnSync('git', ['version'], { encoding: 'utf8' }).stdout.trim()
  const s = scratchRepo()
  try {
    s.git('init', '-q', '-b', 'main')
    writeFileSync(join(s.repo, 'a.txt'), 'one\n')
    s.commitAll()
    writeFileSync(join(s.repo, 'a.txt'), 'two\n')
    const rec = recordingSpawn()
    const versions = new Map()
    for (let i = 0; i < 2; i += 1) {
      // One adapter per read, as server.ts makes them, over one version cache.
      const result = await collectChanges({
        workdir: s.repo,
        caps: { ...CHANGES_DEFAULT_CAPS, budgetMs: 60_000 },
        runGit: createNodeRunGit(rec.spawnImpl, undefined, versions),
        fs: nodeChangesFs,
        now: () => NOW,
        env: s.env,
      })
      assert.equal(result.ok && result.payload.state, 'ok', `this host's Git (${hostVersion}) reads: ${JSON.stringify(result)}`)
      if (result.ok) assert.equal(result.payload.numstat, '1\t1\ta.txt\x00')
    }
    assert.deepEqual(rec.argvs, [ARGV_VERSION, ...SEVEN, ...SEVEN], `one version read for this host's Git (${hostVersion})`)
  } finally {
    s.remove(t)
  }
})

test("real Git: a repository whose core.worktree names a folder outside the agent's is refused, and nothing there is read", { skip: !HAS_GIT, timeout: 120_000 }, async (t) => {
  // Fix round w5 (W4-N4), against real Git. The agent's repository sets
  // core.worktree to the owner's other project, a repository of its own
  // beside it with a change and a new file.
  const s = scratchRepo()
  try {
    s.git('init', '-q', '-b', 'main')
    writeFileSync(join(s.repo, 'a.txt'), 'one\n')
    s.commitAll()
    writeFileSync(join(s.repo, 'a.txt'), 'two\n')
    const other = join(s.base, 'other')
    s.git('init', '-q', '-b', 'other-branch', other)
    writeFileSync(join(other, 'z.txt'), 'zed\n')
    s.git('-C', other, 'add', '-A')
    s.git('-C', other, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '-m', 'other')
    writeFileSync(join(other, 'z.txt'), 'zee\n')
    writeFileSync(join(other, 'secret.txt'), "the owner's other project\n")

    // The control: without core.worktree the agent's repository reads normally.
    const control = await s.read(s.repo)
    assert.equal(control.ok && control.payload.state, 'ok', JSON.stringify(control))
    if (control.ok) {
      assert.equal(control.payload.folder, 'repo')
      assert.equal(control.payload.branch, 'main')
      assert.equal(control.payload.numstat, '1\t1\ta.txt\x00')
      assert.equal(control.payload.untracked, '')
    }

    s.git('config', 'core.worktree', other.replace(/\\/g, '/'))
    // So the case can fail: Git now names the other folder as the top folder. Compared through the
    // OS's own realpath: node's JS realpathSync keeps an 8.3 short name (C:\Users\RUNNER~1\..., the
    // temp folder on GitHub's Windows runners) while Git prints the long one.
    assert.equal(realpathSync.native(s.git('rev-parse', '--show-toplevel').trim()), realpathSync.native(other))
    const rec = recordingSpawn()
    const touched: string[] = []
    const fs: ChangesFs = {
      ...nodeChangesFs,
      lstat: (p) => {
        touched.push(p)
        return nodeChangesFs.lstat(p)
      },
      open: (p) => {
        touched.push(p)
        return nodeChangesFs.open(p)
      },
    }
    const result = await collectChanges({
      workdir: s.repo,
      caps: { ...CHANGES_DEFAULT_CAPS, budgetMs: 60_000 },
      runGit: createNodeRunGit(rec.spawnImpl, undefined, new Map()),
      fs,
      now: () => NOW,
      env: s.env,
    })
    assert.deepEqual(result, OUTSIDE, JSON.stringify(result))
    assert.deepEqual(rec.argvs, [ARGV_VERSION, ARGV_TOPLEVEL], 'nothing runs after the top folder')
    assert.deepEqual(touched, [], 'no file there is read')
  } finally {
    s.remove(t)
  }
})

test('the node handle is fstat\'d as the file lstat saw, and reads at most what it is asked for', { timeout: 60_000 }, async () => {
  // Review round 1 (D-R3) and fix round w4 (F7), on this host's real file
  // system: the open reads nothing, the fstat is the open file's, the read
  // is bounded.
  const base = mkdtempSync(join(tmpdir(), 'hoai-changes-'))
  try {
    const big = join(base, 'big.log')
    writeFileSync(big, Buffer.alloc(200_000, 'b'))
    const handle = await nodeChangesFs.open(big)
    try {
      const stat = await handle.stat()
      assert.equal(stat.isFile(), true)
      assert.equal(stat.size, 200_000)
      // The identity check must not misfire on this host: the handle is the file lstat saw.
      const seen = await nodeChangesFs.lstat(big)
      assert.equal(stat.ino, seen.ino)
      assert.equal(stat.dev, seen.dev)
      assert.equal((await handle.read(1000)).length, 1000, 'at most what was asked for')
    } finally {
      await handle.close()
    }
    const small = join(base, 'small.txt')
    writeFileSync(small, 'hi\n')
    const h2 = await nodeChangesFs.open(small)
    try {
      assert.equal(Buffer.from(await h2.read(1000)).toString('utf8'), 'hi\n')
    } finally {
      await h2.close()
    }
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
})

test('the node read refuses a symlink, where the host has O_NOFOLLOW', { skip: process.platform === 'win32', timeout: 60_000 }, async () => {
  // Windows has no O_NOFOLLOW (fs.constants.O_NOFOLLOW is undefined on node
  // 24.16 and bun 1.3.9 there); the collector's file id check covers it, see
  // the in memory case above.
  const base = mkdtempSync(join(tmpdir(), 'hoai-changes-'))
  try {
    const target = join(base, 'target.txt')
    writeFileSync(target, 'outside\n')
    const link = join(base, 'link.txt')
    symlinkSync(target, link)
    await assert.rejects(nodeChangesFs.open(link))
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
})

test('real Git: a working folder that is gone is a failure, never Git missing', { timeout: 60_000 }, async () => {
  // No skip: with or without Git on this host, a folder that is not there
  // must never read as "Git missing".
  const base = mkdtempSync(join(tmpdir(), 'hoai-changes-'))
  try {
    await assert.rejects(
      collectChanges({
        workdir: join(base, 'gone'),
        caps: { ...CHANGES_DEFAULT_CAPS, budgetMs: 30_000 },
        runGit: createNodeRunGit(),
        fs: nodeChangesFs,
        now: () => NOW,
      }),
    )
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
})
